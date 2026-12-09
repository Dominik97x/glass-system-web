const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {createRequire}=require('node:module');
delete process.env.DATABASE_URL;
const blocked=()=>{throw new Error('REAL_NETWORK_BLOCKED');};
globalThis.fetch=blocked;
const pg=require('pg');for(const type of [pg.Pool,pg.Client]) for(const method of ['query','connect']) type.prototype[method]=blocked;
const {readAlertConfiguration,sendOperationalAlert,deliverInquiryAlerts}=require('./InquiryAlertDelivery.cjs');
const {PGlite}=createRequire(path.join(os.tmpdir(),'MoonGlass-PGlite-Test','package.json'))('@electric-sql/pglite');
let passed=0;function pass(n){++passed;console.log('PASS',n);}
async function main(){
  const env={INQUIRY_ALERTS_ENABLED:'true',INQUIRY_ALERT_ROUTING_VERIFIED:'true',INQUIRY_ALERT_FROM:'alerts@example.invalid',INQUIRY_ALERT_TO:'admin@example.invalid',RESEND_API_KEY:'fake',CONTACT_FORM_TO:'Office <office@example.invalid>'};
  const cfg=readAlertConfiguration(env);
  for(const key of ['INQUIRY_ALERTS_ENABLED','INQUIRY_ALERT_ROUTING_VERIFIED','INQUIRY_ALERT_FROM','INQUIRY_ALERT_TO','RESEND_API_KEY']) assert.throws(()=>readAlertConfiguration({...env,[key]:undefined}));
  for(const to of ['office@example.invalid','BIURO@MOONGLASS.PL','alerts@example.invalid','two@example.invalid,other@example.invalid']) assert.throws(()=>readAlertConfiguration({...env,INQUIRY_ALERT_TO:to}));
  pass('CONFIG_AND_CRM_RECIPIENT_GATES');
  const a={code:'IDENTITY_REVIEW',count:1};
  const id=await sendOperationalAlert(cfg,[a],async(url,options)=>{assert.equal(url,'https://api.resend.com/emails');assert.equal(options.method,'POST');const body=JSON.parse(options.body);assert.deepEqual(body.to,[env.INQUIRY_ALERT_TO]);assert.match(body.text,/IDENTITY_REVIEW: 1/);assert.ok(!body.text.includes('fake'));return {ok:true,json:async()=>({id:'simulated-provider-id'})};});assert.equal(id,'simulated-provider-id');pass('SAFE_RESEND_PAYLOAD');
  for(const r of [{ok:false},{ok:true,json:async()=>({})}]) await assert.rejects(()=>sendOperationalAlert(cfg,[a],async()=>r));pass('PROVIDER_ACK_REQUIRED');
  const db=new PGlite();
  try {
    await db.waitReady;const migration=fs.readFileSync('../database/007_create_inquiry_alert_delivery_state.sql','utf8');await db.exec(migration);
    const client={query:(sql,p)=>db.query(sql,p)};
    const state=async()=> (await db.query('select * from inquiry_alert_delivery_state where singleton=1')).rows[0];
    const reset=()=>db.exec("update inquiry_alert_delivery_state set acknowledged='{}',state='idle',delivery_token=null,pending_alerts=null,started_at=null,provider_id=null");
    let now=Date.now(),alerts=[],sends=0;
    const inspect=async()=>({status:alerts.length?'ATTENTION':'OK',alerts});
    const send=async selected=>{sends++;const row=await state();assert.equal(row.state,'sending');assert.deepEqual(row.pending_alerts,selected);return 'simulated-'+sends;};
    const run=(overrides={})=>deliverInquiryAlerts(client,{inspect,send,clock:()=>now,...overrides});
    assert.equal((await state()).state,'idle');assert.equal((await run()).delivery,'not_needed');assert.equal(sends,0);pass('MIGRATION_AND_EMPTY_REPORT');
    alerts=[a];assert.equal((await run()).delivery,'accepted');assert.equal(sends,1);assert.equal((await state()).acknowledged[a.code].count,1);assert.equal((await state()).state,'idle');pass('DURABLE_CLAIM_BEFORE_SEND_AND_ACK');
    assert.equal((await run()).delivery,'not_needed');assert.equal(sends,1);pass('REPEATED_ALERT_SUPPRESSED');
    alerts=[{...a,count:2}];await run();assert.equal(sends,2);pass('INCREASE_TRIGGERS_DELIVERY');
    now+=6*3600000;await run();assert.equal(sends,3);pass('SIX_HOUR_REMINDER');
    alerts=[];await run();assert.deepEqual((await state()).acknowledged,{});alerts=[a];await run();assert.equal(sends,4);pass('RESOLVED_AND_RECURRING_ALERT');
    await reset();await assert.rejects(()=>run({inspect:async()=>{throw new Error('DATABASE_SIMULATION');}}));assert.equal((await state()).state,'idle');assert.equal(sends,4);pass('INSPECTION_FAILURE_NO_SEND');
    await assert.rejects(()=>run({send:async()=>{sends++;throw new Error('TIMEOUT');}}),/ALERT_DELIVERY_REVIEW_REQUIRED/);assert.equal((await state()).state,'review');assert.deepEqual((await state()).acknowledged,{});await assert.rejects(()=>run(),/ALERT_DELIVERY_REVIEW_REQUIRED/);assert.equal(sends,5);pass('AMBIGUOUS_SEND_BLOCKS_REPLAY');
    await db.exec(migration);assert.equal((await state()).state,'review');pass('MIGRATION_RERUN_PRESERVES_REVIEW');
    await reset();const broken={query:(sql,p)=>{if(sql.includes('provider_id=$2'))throw new Error('FINALIZATION_SIMULATION');return client.query(sql,p);}};
    await assert.rejects(()=>deliverInquiryAlerts(broken,{inspect,send,clock:()=>now}));assert.equal((await state()).state,'sending');await assert.rejects(()=>run(),/ALERT_DELIVERY_REVIEW_REQUIRED/);assert.equal(sends,6);pass('FINALIZATION_FAILURE_BLOCKS_REPLAY');
    await reset();const lostCommit={query:async(sql,p)=>{const r=await client.query(sql,p);if(sql==='COMMIT')throw new Error('COMMIT_ACK_LOST');return r;}};
    await assert.rejects(()=>deliverInquiryAlerts(lostCommit,{inspect,send,clock:()=>now}));assert.equal((await state()).state,'sending');assert.equal(sends,6);pass('LOST_CLAIM_ACK_NEVER_SENDS');
    await reset();await assert.rejects(()=>run({inspect:async()=>({status:'OK',alerts:[a]})}),/ALERT_REPORT_INVALID/);assert.equal((await state()).state,'idle');assert.equal(sends,6);pass('INVALID_REPORT_FAILS_CLOSED');
    await reset();

    const {inspectOperationalHealth}=require('./InquirySyncMonitor.cjs');
    const {runExclusiveWorkerCycle}=require('./InquiryWorkerCycle.cjs');

    for(const migration of [
      '005_create_contact_inquiries.sql',
      '006_create_crm_contact_identity_guard.sql',
      '008_create_inquiry_worker_cycle_state.sql'
    ]) {
      await db.exec(fs.readFileSync('../database/'+migration,'utf8'));
    }

    await db.exec(`create table calculator_inquiries
      (like contact_inquiries including defaults);
      alter table calculator_inquiries
      add primary key(id),
      add column status text not null default 'new',
      add column quote_snapshot jsonb not null default '{}'::jsonb,
      add column notification_status text not null default 'disabled',
      add column notification_error text`);

    const policy={
      notBefore:'2026-12-01T00:00:00Z',
      maxAttempts:5,
      limit:5
    };

    const operational=()=>inspectOperationalHealth(client,policy);

    assert.deepEqual((await operational()).alerts,[
      {code:'WORKER_NEVER_RUN',count:1}
    ]);

    await runExclusiveWorkerCycle(client,async()=>({aborted:false}));
    assert.equal((await operational()).status,'OK');

    pass('OPERATIONAL_MONITOR_REPORTS_WORKER_STATE');

    await db.exec("update inquiry_worker_cycle_state set last_success_at=now()-interval '46 minutes'");

    await db.query(`insert into calculator_inquiries
      (id,received_at,customer_name,customer_email,customer_phone,
       topic,customer_message,bitrix24_sync_status)
      values($1,$2,'Test','test@example.invalid',
      '123456789','general','Test','not_configured')`,
      ['inq_alert_test','2026-12-02T00:00:00Z']);

    const expected=[
      'CALCULATOR_RECENT_NOT_CONFIGURED',
      'WORKER_SUCCESS_OVERDUE'
    ];

    assert.deepEqual(
      (await operational()).alerts.map(a=>a.code).sort(),
      expected
    );

    let operationalSends=0;

    const deliverOperational=()=>deliverInquiryAlerts(client,{
      inspect:operational,
      send:async selected=>{
        operationalSends++;
        assert.deepEqual(selected.map(a=>a.code).sort(),expected);
        return 'simulated-operational-alert';
      }
    });

    assert.equal((await deliverOperational()).delivery,'accepted');
    assert.equal((await deliverOperational()).delivery,'not_needed');
    assert.equal(operationalSends,1);

    pass('WORKER_AND_QUEUE_ALERTS_DELIVERED_ONCE');

    await db.exec('delete from inquiry_worker_cycle_state where singleton=1');

    await assert.rejects(
      ()=>deliverOperational(),
      /WORKER_CYCLE_STATE_MISSING/
    );

    assert.equal(operationalSends,1);
    assert.equal((await state()).state,'idle');

    pass('MISSING_WORKER_STATE_FAILS_CLOSED');

    console.log('=== INQUIRY ALERT TESTS PASS ===');console.log('TOTAL PASSED:',passed);
  }finally{await db.close();console.log('TEMPORARY_DATABASE_CLOSED');}
}
main().catch(e=>{console.error('TEST_FAILED',e.message);process.exitCode=1;});
