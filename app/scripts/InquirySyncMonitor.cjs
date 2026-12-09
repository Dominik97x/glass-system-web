// Read-only monitoring. No CRM client, mail sender, mutation or automatic recovery.
const { InquirySyncQueue, validateInquiryQueuePolicy } = require('../src/inquiries/sync/InquirySyncQueue.ts');

function count(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('MONITOR_INVALID_COUNT');
  return value;
}
function classifyAlerts(snapshot) {
  const alerts = [];
  const add = (code, value) => { if (count(value) > 0) alerts.push({code, count:value}); };
  for (const source of ['calculator','contact']) {
    const c = snapshot.sources[source].counts;
    for (const key of ['manual_review','attempt_limit_reached','processing_needs_review']) {
      add(`${source.toUpperCase()}_${key.toUpperCase()}`, c[key] ?? 0);
    }
    add(`${source.toUpperCase()}_OVERDUE_READY`, snapshot.overdueReady[source]);
    add(`${source.toUpperCase()}_RECENT_NOT_CONFIGURED`, snapshot.recentNotConfigured[source]);
  }
  add('IDENTITY_REVIEW', snapshot.identity.review);
  add('IDENTITY_STALE_RESERVATIONS', snapshot.identity.staleReserved);
  for (const channel of ['internal','customer']) {
    const email = snapshot.emails[channel];
    for (const key of ['failed','manualReview','oldPending','oldSending']) {
      add(`EMAIL_${channel.toUpperCase()}_${key.replace(/([a-z])([A-Z])/g,'$1_$2').toUpperCase()}`, email[key]);
    }
  }
  const notification=snapshot.calculatorNotifications;
  add('CALCULATOR_EMAIL_CUSTOMER_NOT_CONFIRMED', notification.customerNotConfirmed);
  add('CALCULATOR_EMAIL_INTERNAL_NOT_CONFIRMED', notification.internalNotConfirmed);
  add('CALCULATOR_EMAIL_BOTH_NOT_CONFIRMED', notification.bothNotConfirmed);
  add('CALCULATOR_EMAIL_OTHER_FAILURE', notification.otherFailure);
  add('CALCULATOR_EMAIL_OLD_PENDING', notification.oldPending);
  return alerts;
}

async function inspectInquiryHealth(client, input) {
  const policy = validateInquiryQueuePolicy(input);
  const queue = new InquirySyncQueue(operation => operation(client));
  const snapshot = {sources:{}, overdueReady:{}, recentNotConfigured:{}, identity:null, emails:{}};
  for (const source of ['calculator','contact']) {
    const {counts} = await queue.inspect(source, policy);
    snapshot.sources[source] = {counts}; // Do not export ready IDs.
    const table = source === 'calculator' ? 'calculator_inquiries' : 'contact_inquiries';
    const {rows:[row]} = await client.query(`select
      count(*) filter (where bitrix24_sync_status='not_configured')::integer as "notConfigured",
      count(*) filter (where bitrix24_sync_status in ('pending','failed')
        and bitrix24_contact_id is null and bitrix24_deal_id is null
        and bitrix24_sync_attempts between 0 and ($2::integer - 1)
        and ((bitrix24_sync_status='pending' and bitrix24_sync_attempts=0 and coalesce(bitrix24_error,'')='')
          or (bitrix24_sync_status='failed' and bitrix24_sync_attempts>0 and bitrix24_next_retry_at is not null
          and coalesce(bitrix24_error,'')<>''
          and left(bitrix24_error,length('MANUAL_REVIEW_REQUIRED:'))<>'MANUAL_REVIEW_REQUIRED:'
          and (not $3::boolean or bitrix24_error='CRM_READ_FAILED')))
        and coalesce(bitrix24_next_retry_at,received_at)<now()-interval '30 minutes')::integer as "overdue"
      from ${table} where received_at >= $1::timestamptz`, [policy.notBefore,policy.maxAttempts,source==='contact']);
    snapshot.overdueReady[source] = count(row?.overdue);
    snapshot.recentNotConfigured[source] = count(row?.notConfigured);
  }
  // Count reservation tokens, not identity keys: one reservation may own two keys.
  const {rows:[identity]} = await client.query(`select
      count(distinct reservation_token) filter(where state='review')::integer as "review",
      count(distinct reservation_token) filter(where state='reserved' and updated_at<now()-interval '10 minutes')::integer as "staleReserved"
    from crm_contact_identity_guard`);
  snapshot.identity = {review:count(identity?.review),staleReserved:count(identity?.staleReserved)};
  // There are no per-channel attempt timestamps yet. Age is inquiry age, not send duration.
  for (const channel of ['internal','customer']) {
    const column = channel === 'internal' ? 'internal_email_status' : 'customer_email_status';
    const {rows:[row]} = await client.query(`select
      count(*) filter(where ${column}='failed')::integer as "failed",
      count(*) filter(where ${column}='manual_review')::integer as "manualReview",
      count(*) filter(where ${column}='pending' and received_at<now()-interval '15 minutes')::integer as "oldPending",
      count(*) filter(where ${column}='sending' and received_at<now()-interval '15 minutes')::integer as "oldSending"
      from contact_inquiries where received_at >= $1::timestamptz`,[policy.notBefore]);
    snapshot.emails[channel] = {failed:count(row?.failed),manualReview:count(row?.manualReview),oldPending:count(row?.oldPending),oldSending:count(row?.oldSending)};
  }
  // Calculator notification results are aggregated and never retried here.
  const {rows:[notification]} = await client.query(`select
      count(*) filter(
        where notification_status='failed'
        and notification_error='CUSTOMER_EMAIL_NOT_CONFIRMED'
      )::integer as "customerNotConfirmed",
      count(*) filter(
        where notification_status='failed'
        and notification_error='INTERNAL_EMAIL_NOT_CONFIRMED'
      )::integer as "internalNotConfirmed",
      count(*) filter(
        where notification_status='failed'
        and notification_error='BOTH_EMAILS_NOT_CONFIRMED'
      )::integer as "bothNotConfirmed",
      count(*) filter(
        where notification_status='failed'
        and coalesce(notification_error,'') not in (
          'CUSTOMER_EMAIL_NOT_CONFIRMED',
          'INTERNAL_EMAIL_NOT_CONFIRMED',
          'BOTH_EMAILS_NOT_CONFIRMED'
        )
      )::integer as "otherFailure",
      count(*) filter(
        where notification_status='pending'
        and received_at<now()-interval '15 minutes'
      )::integer as "oldPending"
      from calculator_inquiries
      where received_at >= $1::timestamptz`, [policy.notBefore]);

  snapshot.calculatorNotifications = {
    customerNotConfirmed:count(notification?.customerNotConfirmed),
    internalNotConfirmed:count(notification?.internalNotConfirmed),
    bothNotConfirmed:count(notification?.bothNotConfirmed),
    otherFailure:count(notification?.otherFailure),
    oldPending:count(notification?.oldPending)
  };

  const alerts=classifyAlerts(snapshot);
  return {status:alerts.length?'ATTENTION':'OK',...snapshot,alerts};
}

// A real delivery adapter must persist only acknowledged alerts. No delivery is attempted here.
// A category is eligible when new, increased, or still unresolved after six hours.
function planAlertDelivery(alerts, lastAcknowledged, nowMs) {
  if (!Number.isSafeInteger(nowMs) || nowMs<0) throw new Error('MONITOR_CLOCK_INVALID');
  const seen=new Set();
  return alerts.filter(alert=>{
    if (!/^[A-Z_]{1,80}$/.test(alert.code) || count(alert.count)===0 || seen.has(alert.code)) throw new Error('MONITOR_ALERT_INVALID');
    seen.add(alert.code);
    const previous=Object.hasOwn(lastAcknowledged,alert.code)?lastAcknowledged[alert.code]:undefined;
    if (!previous) return true;
    if (!Number.isSafeInteger(previous.acknowledgedAt) || previous.acknowledgedAt<0 || previous.acknowledgedAt>nowMs) throw new Error('MONITOR_ACK_INVALID');
    return alert.count>count(previous.count) || nowMs-previous.acknowledgedAt>=6*60*60*1000;
  });
}
async function inspectOperationalHealth(client, input) {
  const {inspectWorkerCycle}=require('./InquiryWorkerCycle.cjs');
  const health=await inspectInquiryHealth(client,input);
  const cycle=await inspectWorkerCycle(client);

  const alerts=[
    ...health.alerts,
    ...cycle.alerts.map(code=>({code,count:1}))
  ];

  return {
    status:alerts.length?'ATTENTION':'OK',
    alerts
  };
}

module.exports={inspectInquiryHealth,inspectOperationalHealth,classifyAlerts,planAlertDelivery};
