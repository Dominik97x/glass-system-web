const {randomUUID}=require('node:crypto');
const {planAlertDelivery}=require('./InquirySyncMonitor.cjs');

function readAlertConfiguration(env=process.env) {
  if(env.INQUIRY_ALERTS_ENABLED!=='true' || env.INQUIRY_ALERT_ROUTING_VERIFIED!=='true') throw new Error('ALERT_EXECUTION_DISABLED');
  const address=value=>{
    const s=String(value??'').trim().toLowerCase();
    if(!/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(s)||s.length>254) throw new Error('ALERT_ADDRESS_INVALID');
    return s;
  };
  const from=address(env.INQUIRY_ALERT_FROM),to=address(env.INQUIRY_ALERT_TO);
  const known=new Set(['biuro@moonglass.pl']);
  for(const name of ['CONTACT_FORM_TO','CALCULATOR_INQUIRY_NOTIFICATION_TO']) {
    for(const entry of String(env[name]??'').split(/[;,]/)) {
      const s=entry.trim(); if(s) known.add(address(s.match(/<([^<>]+)>\s*$/)?.[1]??s));
    }
  }
  if(from===to||known.has(to)) throw new Error('ALERT_RECIPIENT_BLOCKED');
  const apiKey=String(env.RESEND_API_KEY??'').trim();
  if(!apiKey) throw new Error('ALERT_RESEND_KEY_REQUIRED');
  return {from,to,apiKey};
}

async function sendOperationalAlert(config, alerts, fetcher=globalThis.fetch) {
  const response=await fetcher('https://api.resend.com/emails',{
    method:'POST',headers:{Authorization:`Bearer ${config.apiKey}`,'Content-Type':'application/json'},
    body:JSON.stringify({from:config.from,to:[config.to],subject:'MoonGlass – alert integracji',
      text:['MoonGlass: wykryto problemy techniczne.','',...alerts.map(a=>`${a.code}: ${a.count}`),'','Sprawdź raport integracji i logi. Nie ponawiaj ręcznie niejednoznacznych zapisów CRM.'].join('\n')}),
    signal:AbortSignal.timeout(10000)
  });
  if(!response.ok) throw new Error('ALERT_PROVIDER_REJECTED');
  const result=await response.json();
  if(typeof result?.id!=='string'||!result.id.trim()||result.id.length>200) throw new Error('ALERT_PROVIDER_UNVERIFIED');
  return result.id;
}

// Caller supplies a dedicated connection; no automatic retry of any transaction or send.
async function deliverInquiryAlerts(client, {inspect,send,clock=Date.now}) {
  let claim;
  await client.query('BEGIN');
  try {
    await client.query("SET LOCAL statement_timeout = '15s'");
    await client.query("SET LOCAL lock_timeout = '5s'");
    const {rows:[row]}=await client.query('select * from inquiry_alert_delivery_state where singleton=1 for update');
    if(!row) throw new Error('ALERT_STATE_MISSING');
    if(row.state!=='idle') throw new Error('ALERT_DELIVERY_REVIEW_REQUIRED');
    const report=await inspect(client);
    if(!report||!Array.isArray(report.alerts)||!['OK','ATTENTION'].includes(report.status)||((report.status==='OK')!==(report.alerts.length===0))) throw new Error('ALERT_REPORT_INVALID');
    const now=clock();
    const selected=planAlertDelivery(report.alerts,row.acknowledged,now);
    // Remove acknowledgements for cleared categories so recurrence is a new alert.
    const active=new Set(report.alerts.map(a=>a.code));
    const retained=Object.fromEntries(Object.entries(row.acknowledged).filter(([key])=>active.has(key)));
    if(selected.length===0) {
      await client.query('update inquiry_alert_delivery_state set acknowledged=$1::jsonb, updated_at=now() where singleton=1',[JSON.stringify(retained)]);
      await client.query('COMMIT');
      return {status:report.status,delivery:'not_needed',activeAlerts:report.alerts.length};
    }
    const token=randomUUID();
    await client.query(`update inquiry_alert_delivery_state set acknowledged=$1::jsonb,state='sending',delivery_token=$2,
      pending_alerts=$3::jsonb,started_at=now(),provider_id=null,updated_at=now() where singleton=1`,[JSON.stringify(retained),token,JSON.stringify(selected)]);
    await client.query('COMMIT');
    claim={token,selected,retained,activeAlerts:report.alerts.length};
  } catch(e) {await client.query('ROLLBACK').catch(()=>{});throw e;}
  // If the commit acknowledgement is lost, the above throws: no send is attempted.
  let id;
  try {
    id=await send(claim.selected);
    if(typeof id!=='string'||!id.trim()||id.length>200) throw new Error('ALERT_PROVIDER_UNVERIFIED');
  } catch {
    await client.query(`update inquiry_alert_delivery_state set state='review',updated_at=now()
      where singleton=1 and state='sending' and delivery_token=$1`,[claim.token]).catch(()=>{});
    throw new Error('ALERT_DELIVERY_REVIEW_REQUIRED');
  }
  const now=clock();
  if(!Number.isSafeInteger(now)||now<0) throw new Error('ALERT_CLOCK_INVALID');
  const ack={...claim.retained};
  for(const a of claim.selected) ack[a.code]={count:a.count,acknowledgedAt:now};
  // Failure here leaves sending (or the committed acknowledgement); never resend blindly.
  const result=await client.query(`update inquiry_alert_delivery_state set acknowledged=$1::jsonb,state='idle',
    delivery_token=null,pending_alerts=null,started_at=null,provider_id=$2,updated_at=now()
    where singleton=1 and state='sending' and delivery_token=$3 returning singleton`,[JSON.stringify(ack),id,claim.token]);
  if(result.rows.length!==1) throw new Error('ALERT_FINALIZATION_UNVERIFIED');
  return {status:'ATTENTION',delivery:'accepted',activeAlerts:claim.activeAlerts,sentCategories:claim.selected.length};
}
module.exports={readAlertConfiguration,sendOperationalAlert,deliverInquiryAlerts};
