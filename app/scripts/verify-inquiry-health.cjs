const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {createRequire}=require('node:module');
delete process.env.DATABASE_URL;
globalThis.fetch=()=>{throw new Error('REAL_NETWORK_BLOCKED');};
const pg=require('pg');
for(const type of [pg.Pool,pg.Client]) for(const method of ['query','connect']) type.prototype[method]=()=>{throw new Error('REAL_DATABASE_BLOCKED');};
const {inspectInquiryHealth,classifyAlerts,planAlertDelivery}=require('./InquirySyncMonitor.cjs');
let passed=0;
function pass(name){++passed;console.log('PASS',name);}
const policy={notBefore:'2026-12-01T00:00:00Z',maxAttempts:5,limit:5};
async function main(){
  const base={sources:{calculator:{counts:{scheduled:2,historical_excluded:4}},contact:{counts:{}}},overdueReady:{calculator:0,contact:0},recentNotConfigured:{calculator:0,contact:0},identity:{review:0,staleReserved:0},calculatorNotifications:{customerNotConfirmed:0,internalNotConfirmed:0,bothNotConfirmed:0,otherFailure:0,oldPending:0},emails:{internal:{failed:0,manualReview:0,oldPending:0,oldSending:0},customer:{failed:0,manualReview:0,oldPending:0,oldSending:0}}};
  assert.deepEqual(classifyAlerts(base),[]);pass('SCHEDULED_AND_HISTORICAL_NOT_ALERTS');
  assert.throws(()=>classifyAlerts({...base,identity:{review:-1,staleReserved:0}}),/MONITOR_INVALID_COUNT/);pass('INVALID_COUNTS_FAIL_CLOSED');
  const now=Date.now(),a={code:'IDENTITY_REVIEW',count:1};
  const previous={IDENTITY_REVIEW:{count:1,acknowledgedAt:now-60000}};
  assert.deepEqual(planAlertDelivery([a],{},now),[a]);pass('NEW_ALERT_ELIGIBLE');
  assert.deepEqual(planAlertDelivery([a],previous,now),[]);pass('UNCHANGED_ALERT_SUPPRESSED');
  assert.equal(planAlertDelivery([{...a,count:2}],previous,now).length,1);pass('INCREASED_COUNT_ELIGIBLE');
  assert.equal(planAlertDelivery([a],previous,now+6*3600000).length,1);pass('SIX_HOUR_REMINDER_ELIGIBLE');
  assert.throws(()=>planAlertDelivery([a,a],previous,now),/MONITOR_ALERT_INVALID/);pass('DUPLICATE_ALERT_REJECTED');
  assert.throws(()=>planAlertDelivery([a],{IDENTITY_REVIEW:{count:1,acknowledgedAt:now+1}},now),/MONITOR_ACK_INVALID/);pass('FUTURE_ACK_REJECTED');
  const {PGlite}=createRequire(path.join(os.tmpdir(),'MoonGlass-PGlite-Test','package.json'))('@electric-sql/pglite');
  const db=new PGlite();
  try{
    await db.waitReady;
    await db.exec(fs.readFileSync('../database/005_create_contact_inquiries.sql','utf8'));
    await db.exec(fs.readFileSync('../database/006_create_crm_contact_identity_guard.sql','utf8'));
    await db.exec("create table calculator_inquiries (like contact_inquiries including defaults, notification_status text not null default 'disabled', notification_error text)");
    const client={query:(sql,params)=>db.query(sql,params)};
    const empty=await inspectInquiryHealth(client,policy);assert.equal(empty.status,'OK');assert.deepEqual(empty.alerts,[]);pass('EMPTY_DATABASE_HEALTHY');
    // Use a cutoff relative to the test clock so fixtures do not depend on execution date.
    const activePolicy={...policy,notBefore:new Date(Date.now()-86400000).toISOString()};
    const old=new Date(Date.now()-3600000).toISOString(),historical=new Date(Date.now()-172800000).toISOString();
    const add=(table,id,date,status,attempts,error,retry,started=null)=>db.query(`insert into ${table}(id,received_at,customer_name,customer_email,customer_phone,topic,customer_message,bitrix24_sync_status,bitrix24_sync_attempts,bitrix24_error,bitrix24_next_retry_at,bitrix24_sync_started_at) values($1,$2,'PRIVATE_NAME','private@example.invalid','123456789','general','PRIVATE_MESSAGE',$3,$4,$5,$6,$7)`,[id,date,status,attempts,error,retry,started]);
    await add('calculator_inquiries','inq_private_old',historical,'failed',1,'OLD_ERROR',old);
    await add('calculator_inquiries','inq_private_ready',old,'pending',0,null,null);
    await add('calculator_inquiries','inq_private_cap',old,'failed',5,'CRM_READ_FAILED',old);
    await add('contact_inquiries','contact_private_manual',old,'failed',1,'MANUAL_REVIEW_REQUIRED: uncertain',old);
    await add('contact_inquiries','contact_private_processing',old,'processing',1,null,null,old);
    await add('contact_inquiries','contact_private_off',old,'not_configured',0,null,null);
    await db.query(`update contact_inquiries set internal_email_status='failed',customer_email_status='manual_review' where id='contact_private_manual'`);
    await db.query(`update contact_inquiries set internal_email_status='sending',customer_email_status='accepted' where id='contact_private_processing'`);
    const token='00000000-0000-4000-8000-000000000001';
    for(const key of ['email:'+ 'a'.repeat(64),'phone:'+ 'b'.repeat(64)]) await db.query(`insert into crm_contact_identity_guard(identity_key,state,reservation_token,updated_at) values($1,'review',$2,$3)`,[key,token,old]);
    await db.query(`insert into crm_contact_identity_guard(identity_key,state,reservation_token,updated_at) values($1,'reserved',$2,$3)`,['email:'+ 'c'.repeat(64),'00000000-0000-4000-8000-000000000002',old]);
    const before=await Promise.all(['calculator_inquiries','contact_inquiries','crm_contact_identity_guard'].map(t=>db.query(`select * from ${t} order by 1`)));
    const report=await inspectInquiryHealth(client,activePolicy);
    const codes=Object.fromEntries(report.alerts.map(x=>[x.code,x.count]));
    assert.equal(report.status,'ATTENTION');assert.equal(report.sources.calculator.counts.historical_excluded,1);assert.equal(codes.CALCULATOR_OVERDUE_READY,1);assert.equal(codes.CALCULATOR_ATTEMPT_LIMIT_REACHED,1);pass('CRM_OVERDUE_AND_LIMIT_ALERTS');
    assert.equal(codes.CONTACT_MANUAL_REVIEW,1);assert.equal(codes.CONTACT_PROCESSING_NEEDS_REVIEW,1);assert.equal(codes.CONTACT_RECENT_NOT_CONFIGURED,1);pass('CRM_MANUAL_STALE_AND_DISABLED_ALERTS');
    assert.equal(codes.IDENTITY_REVIEW,1);assert.equal(codes.IDENTITY_STALE_RESERVATIONS,1);pass('IDENTITY_DISTINCT_RESERVATION_COUNTS');
    assert.equal(codes.EMAIL_INTERNAL_FAILED,1);assert.equal(codes.EMAIL_CUSTOMER_MANUAL_REVIEW,1);assert.equal(codes.EMAIL_INTERNAL_OLD_SENDING,1);assert.equal(codes.EMAIL_INTERNAL_OLD_PENDING,1);pass('EMAIL_CHANNEL_ALERTS');
    assert.ok(!/PRIVATE_|private@example|inq_private|contact_private|123456789|00000000-0000/.test(JSON.stringify(report)));pass('REPORT_NO_CUSTOMER_OR_RESERVATION_IDENTIFIERS');
    assert.deepEqual(await Promise.all(['calculator_inquiries','contact_inquiries','crm_contact_identity_guard'].map(t=>db.query(`select * from ${t} order by 1`))),before);pass('HEALTH_REPORT_NO_MUTATIONS');
    await assert.rejects(()=>inspectInquiryHealth({query:async()=>{throw new Error('DB_UNAVAILABLE');}},activePolicy),/DB_UNAVAILABLE/);pass('DATABASE_FAILURE_NOT_HEALTHY');
    const fresh=new Date(Date.now()-60000).toISOString();

    async function addNotification(suffix,date,status,error=null) {
      const id='inq_private_notification_'+suffix;
      await add('calculator_inquiries',id,date,'synced',1,null,null);
      await db.query(
        'update calculator_inquiries set notification_status=$2, notification_error=$3 where id=$1',
        [id,status,error]
      );
    }

    const notificationAlerts=async()=>Object.fromEntries(
      (await inspectInquiryHealth(client,activePolicy)).alerts
        .filter(a=>a.code.startsWith('CALCULATOR_EMAIL_'))
        .map(a=>[a.code,a.count])
    );

    await addNotification('sent',old,'sent');
    await addNotification('disabled',old,'disabled');
    await addNotification('fresh_pending',fresh,'pending');
    await addNotification('historical_failed',historical,'failed','BOTH_EMAILS_NOT_CONFIRMED');
    await addNotification('historical_pending',historical,'pending');

    assert.deepEqual(await notificationAlerts(),{});

    pass('CALCULATOR_NOTIFICATIONS_IGNORE_SENT_DISABLED_FRESH_AND_HISTORICAL');

    await addNotification('customer_failed',old,'failed','CUSTOMER_EMAIL_NOT_CONFIRMED');
    await addNotification('internal_failed',old,'failed','INTERNAL_EMAIL_NOT_CONFIRMED');
    await addNotification('both_failed',old,'failed','BOTH_EMAILS_NOT_CONFIRMED');
    await addNotification('unknown_failed',old,'failed','PRIVATE_NOTIFICATION_ERROR');
    await addNotification('missing_error',old,'failed',null);
    await addNotification('old_pending',old,'pending');

    assert.deepEqual(await notificationAlerts(),{
      CALCULATOR_EMAIL_CUSTOMER_NOT_CONFIRMED:1,
      CALCULATOR_EMAIL_INTERNAL_NOT_CONFIRMED:1,
      CALCULATOR_EMAIL_BOTH_NOT_CONFIRMED:1,
      CALCULATOR_EMAIL_OTHER_FAILURE:2,
      CALCULATOR_EMAIL_OLD_PENDING:1
    });

    pass('CALCULATOR_NOTIFICATION_FAILURE_CATEGORIES');

    const notificationRows=()=>db.query(
      'select * from calculator_inquiries order by id'
    );

    const notificationBefore=await notificationRows();
    const notificationReport=await inspectInquiryHealth(client,activePolicy);

    assert.ok(!/PRIVATE_|private@example|inq_private|123456789/.test(JSON.stringify(notificationReport)));
    assert.deepEqual(await notificationRows(),notificationBefore);

    pass('CALCULATOR_NOTIFICATION_REPORT_PRIVATE_AND_READ_ONLY');

    console.log('=== INQUIRY HEALTH TESTS PASS ===');console.log('TOTAL PASSED:',passed);
  }finally{await db.close();console.log('TEMPORARY_DATABASE_CLOSED');}
}
main().catch(e=>{console.error('TEST_FAILED',e.message);process.exitCode=1;});
