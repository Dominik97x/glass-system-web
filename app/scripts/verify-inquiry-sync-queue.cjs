const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
delete process.env.DATABASE_URL;
globalThis.fetch = async()=>{ throw new Error('REAL_NETWORK_BLOCKED'); };
const { PGlite } = createRequire(path.join(os.tmpdir(),'MoonGlass-PGlite-Test','package.json'))('@electric-sql/pglite');
const { InquirySyncQueue, validateInquiryQueuePolicy } = require('../src/inquiries/sync/InquirySyncQueue.ts');
let passed=0;
function pass(name){ passed++; console.log('PASS',name); }
async function main(){
  const policy={notBefore:'2026-12-01T00:00:00Z',maxAttempts:5,limit:10};
  for(const cutoff of ['', '2026-12-01', '2026-02-31T00:00:00Z', '2026-12-01T00:00:00+01:00', undefined]) {
    assert.throws(()=>validateInquiryQueuePolicy({...policy,notBefore:cutoff}),/QUEUE_CUTOFF_/);
  }
  pass('EXPLICIT_VALID_UTC_CUTOFF_REQUIRED');
  for(const limit of [0,51,2.5,NaN]) assert.throws(()=>validateInquiryQueuePolicy({...policy,limit}),/QUEUE_LIMIT_INVALID/);
  for(const maxAttempts of [0,11,1.5,NaN]) assert.throws(()=>validateInquiryQueuePolicy({...policy,maxAttempts}),/QUEUE_MAX_ATTEMPTS_INVALID/);
  pass('BOUNDED_BATCH_AND_ATTEMPTS');
  const db=new PGlite();
  try {
    await db.waitReady;
    await db.exec(fs.readFileSync('../database/005_create_contact_inquiries.sql','utf8'));
    // Minimal calculator fixture: the real queue columns, not a production schema migration.
    await db.exec(`create table calculator_inquiries (
      id text primary key, received_at timestamptz not null,
      bitrix24_sync_status text not null, bitrix24_sync_attempts integer not null,
      bitrix24_error text, bitrix24_next_retry_at timestamptz,
      bitrix24_sync_started_at timestamptz, bitrix24_contact_id bigint, bitrix24_deal_id bigint
    )`);
    const now=Date.now();
    const due=new Date(now-60_000).toISOString(), future=new Date(now+3600_000).toISOString(), stale=new Date(now-3600_000).toISOString();
    const cutoff='2026-12-01T00:00:00Z';
    const date='2026-12-02T00:00:00Z';
    const old='2026-09-10T00:00:00Z';
    const rows=[
      ['pending-boundary',cutoff,'pending',0,null,null,null,null,null],
      ['pending-new',date,'pending',0,null,null,null,null,null],
      ['failed-due',date,'failed',2,'CRM_READ_FAILED',due,null,null,null],
      ['failed-scheduled',date,'failed',1,'CRM_READ_FAILED',future,null,null,null],
      ['old-failed',old,'failed',1,'old error',due,null,null,null],
      ['old-pending',old,'pending',0,null,null,null,null,null],
      ['manual',date,'failed',1,'MANUAL_REVIEW_REQUIRED: uncertain',due,null,null,null],
      ['max-attempts',date,'failed',5,'CRM_READ_FAILED',due,null,null,null],
      ['processing-stale',date,'processing',1,null,null,stale,null,null],
      ['processing-no-start',date,'processing',1,null,null,null,null,null],
      ['processing-active',date,'processing',1,null,null,future,null,null],
      ['failed-existing-deal',date,'failed',1,'CRM_READ_FAILED',due,null,null,301],
      ['failed-existing-contact',date,'failed',1,'CRM_READ_FAILED',due,null,302,null],
      ['failed-no-date',date,'failed',1,'CRM_READ_FAILED',null,null,null,null],
      ['failed-no-error',date,'failed',1,null,due,null,null,null],
      ['failed-unknown-code',date,'failed',1,'UNKNOWN_FAILURE',due,null,null,null],
      ['reset-pending',date,'pending',1,null,null,null,null,null],
      ['synced',date,'synced',1,null,null,null,179,241],
      ['not-configured',date,'not_configured',0,null,null,null,null,null]
    ];
    for (const row of rows) {
      await db.query(`insert into calculator_inquiries values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,row);
      await db.query(`insert into contact_inquiries(id,received_at,bitrix24_sync_status,bitrix24_sync_attempts,bitrix24_error,bitrix24_next_retry_at,bitrix24_sync_started_at,bitrix24_contact_id,bitrix24_deal_id,customer_name,customer_email,customer_phone,topic,customer_message,bitrix24_synced_at)
        values($1,$2,$3,$4,$5,$6,$7,$8,$9,'Test','test@example.invalid','','general','Test',case when $3='synced' then now() else null end)`,row);
    }
    let queries=0;
    const queue=new InquirySyncQueue(async operation=>operation({query:(sql,params)=>{
      assert.match(sql.trim(),/^(with|select)\b/i);
      assert.doesNotMatch(sql,/\b(insert|update|delete|alter|truncate|drop)\b/i);
      queries++; return db.query(sql,params);
    }}));
    const before=(await db.query('select * from contact_inquiries order by id')).rows;
    const c=await queue.inspect('contact',policy), k=await queue.inspect('calculator',policy);
    assert.deepEqual(c.readyIds,['pending-boundary','failed-due','pending-new']);
    assert.deepEqual(k.readyIds,['pending-boundary','failed-due','failed-unknown-code','pending-new']);
    pass('READY_ORDER_AND_SOURCE_POLICY');
    assert.equal(c.counts.historical_excluded,2); assert.equal(k.counts.historical_excluded,2);
    pass('HISTORICAL_ROWS_EXCLUDED');
    assert.equal(c.counts.manual_review,7); assert.equal(k.counts.manual_review,6);
    assert.ok(!c.readyIds.includes('manual')); assert.ok(!k.readyIds.includes('manual'));
    pass('UNCERTAIN_OR_INCONSISTENT_ROWS_EXCLUDED');
    assert.equal(c.counts.attempt_limit_reached,1); assert.equal(k.counts.attempt_limit_reached,1);
    pass('ATTEMPT_LIMIT_ENFORCED_IN_PLAN');
    assert.equal(c.counts.scheduled,1); assert.equal(k.counts.scheduled,1);
    pass('FUTURE_RETRY_EXCLUDED');
    assert.equal(c.counts.processing_needs_review,2); assert.equal(c.counts.processing,1);
    assert.equal(k.counts.processing_needs_review,2); assert.equal(k.counts.processing,1);
    pass('PROCESSING_NEVER_RECLAIMED');
    assert.equal(c.counts.synced,1); assert.equal(c.counts.not_configured,1);
    assert.equal(Object.values(c.counts).reduce((a,b)=>a+b,0),rows.length);
    assert.equal(Object.values(k.counts).reduce((a,b)=>a+b,0),rows.length);
    pass('EXCLUSIVE_COMPLETE_CLASSIFICATION');
    const bounded=await queue.inspect('contact',{...policy,limit:1});
    assert.deepEqual(bounded.readyIds,['pending-boundary']); assert.equal(bounded.counts.ready,3);
    pass('BATCH_LIMIT_DOES_NOT_HIDE_TOTAL');
    const excluded=await queue.inspect('contact',{...policy,notBefore:'2099-01-01T00:00:00Z'});
    assert.deepEqual(excluded.readyIds,[]); pass('FUTURE_CUTOFF_EXCLUDES_ALL_READY');
    const countBefore=queries;
    await assert.rejects(()=>queue.inspect('contact_inquiries; select 1',policy),/QUEUE_SOURCE_INVALID/);
    await assert.rejects(()=>queue.inspect('contact',{...policy,notBefore:''}),/QUEUE_CUTOFF_REQUIRED/);
    assert.equal(queries,countBefore); pass('INVALID_INPUT_NEVER_QUERIES');
    const emails=await queue.inspectContactEmails();
    assert.equal(emails.filter(x=>x.channel==='internal').reduce((n,r)=>n+r.total,0),rows.length);
    assert.equal(emails.filter(x=>x.channel==='customer').reduce((n,r)=>n+r.total,0),rows.length);
    assert.ok(emails.every(x=>x.status==='pending'));
    pass('EMAIL_MONITORING_SEPARATE_CHANNELS');
    assert.deepEqual((await db.query('select * from contact_inquiries order by id')).rows,before);
    pass('NO_DATABASE_MUTATIONS');
    await db.exec('delete from contact_inquiries');
    assert.deepEqual(await queue.inspect('contact',policy),{counts:{},readyIds:[]});
    pass('EMPTY_QUEUE');
    console.log('=== INQUIRY QUEUE TESTS PASS ==='); console.log('TOTAL PASSED:',passed);
  } finally { await db.close(); console.log('TEMPORARY_DATABASE_CLOSED'); }
}
main().catch(e=>{console.error('TEST_FAILED',e.message);process.exitCode=1;});
