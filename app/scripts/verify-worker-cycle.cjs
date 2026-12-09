const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {createRequire}=require('node:module');
delete process.env.DATABASE_URL;
globalThis.fetch=()=>{throw new Error('NETWORK_BLOCKED');};
const {PGlite}=createRequire(path.join(os.tmpdir(),'MoonGlass-PGlite-Test','package.json'))('@electric-sql/pglite');
const {runExclusiveWorkerCycle,inspectWorkerCycle}=require('./InquiryWorkerCycle.cjs');
let passed=0;const pass=n=>{passed++;console.log('PASS',n);};
async function main(){
 const db=new PGlite();
 try {
  const migration=fs.readFileSync('../database/008_create_inquiry_worker_cycle_state.sql','utf8');
  await db.exec(fs.readFileSync('../database/007_create_inquiry_alert_delivery_state.sql','utf8'));await db.exec(migration);
  const state=async()=> (await db.query('select * from inquiry_worker_cycle_state')).rows[0];
  const reset=()=>db.exec("update inquiry_worker_cycle_state set state='idle',cycle_token=null,started_at=null,finished_at=null,last_success_at=null,last_outcome='never'");
  const success=async()=>({aborted:false});
  const run=fn=>runExclusiveWorkerCycle(db,fn||success);
  const inspect=()=>inspectWorkerCycle(db);
  assert.deepEqual((await inspect()).alerts,['WORKER_NEVER_RUN']);pass('NEVER_RUN_REPORTED');
  assert.equal((await run(async()=>{assert.equal((await state()).state,'running');return success();})).status,'completed');assert.equal((await state()).last_outcome,'success');assert.equal((await inspect()).status,'OK');pass('CLAIM_BEFORE_WORK_AND_SUCCESS_HEARTBEAT');
  let enter,release;const entered=new Promise(r=>enter=r),hold=new Promise(r=>release=r);
  const first=run(async()=>{enter();await hold;return success();});await entered;
  try{assert.deepEqual(await run(()=>{throw Error('SECOND_CYCLE');}),{status:'busy'});}finally{release();await first;}
  pass('PARALLEL_CYCLE_SKIPPED');
  const prev=(await state()).last_success_at;
  assert.equal((await run(async()=>({aborted:true}))).status,'failed');assert.deepEqual((await state()).last_success_at,prev);assert.ok((await inspect()).alerts.includes('WORKER_LAST_CYCLE_FAILED'));pass('ABORTED_CYCLE_RECORDED');
  await run();await db.exec("update inquiry_worker_cycle_state set last_success_at=now()-interval '44 minutes'");assert.ok(!(await inspect()).alerts.includes('WORKER_SUCCESS_OVERDUE'));pass('SCHEDULE_GRACE_PERIOD_NO_FALSE_ALERT');
   await db.exec("update inquiry_worker_cycle_state set last_success_at=now()-interval '46 minutes'");assert.ok((await inspect()).alerts.includes('WORKER_SUCCESS_OVERDUE'));pass('MISSED_CYCLES_REPORTED');
  await reset();await assert.rejects(()=>run(async()=>{throw Error('CRASH_SIMULATION');}),/WORKER_CYCLE_REVIEW_REQUIRED/);assert.equal((await state()).state,'running');pass('UNEXPECTED_EXCEPTION_RETAINS_LOCK');
  await db.exec("update inquiry_worker_cycle_state set started_at=now()-interval '21 minutes'");assert.ok((await inspect()).alerts.includes('WORKER_STALE_RUNNING'));assert.equal((await run()).status,'busy');pass('STALE_LOCK_NEVER_RECLAIMED');
  await db.exec(migration);assert.equal((await state()).state,'running');pass('MIGRATION_RERUN_RETAINS_LOCK');
  await reset();const lost={query:async(sql,p)=>{const r=await db.query(sql,p);if(sql.includes("set state='running'"))throw Error('LOST_ACK');return r;}};let called=false;
  await assert.rejects(()=>runExclusiveWorkerCycle(lost,async()=>{called=true;return success();}));assert.equal(called,false);assert.equal((await state()).state,'running');pass('LOST_CLAIM_ACK_NO_WORK');
  await reset();const finishFail={query:(sql,p)=>{if(sql.includes("set state='idle'"))throw Error('FINALIZATION_FAILURE');return db.query(sql,p);}};
  await assert.rejects(()=>runExclusiveWorkerCycle(finishFail,success));assert.equal((await state()).state,'running');assert.equal((await run()).status,'busy');pass('FINALIZATION_FAILURE_NO_REPLAY');
  await reset();await run();await db.exec("update inquiry_alert_delivery_state set state='review',delivery_token='00000000-0000-4000-8000-000000000001',pending_alerts='[]',started_at=now() where singleton=1");
  assert.ok((await inspect()).alerts.includes('ALERT_DELIVERY_NOT_IDLE'));pass('ALERT_DELIVERY_LOCK_REPORTED');
  await assert.rejects(()=>inspectWorkerCycle({query:async()=>{throw Error('DB_OFFLINE');}}));pass('DATABASE_FAILURE_NOT_HEALTHY');
  console.log('=== WORKER CYCLE TESTS PASS ===');console.log('TOTAL PASSED:',passed);
 } finally {await db.close();console.log('TEMPORARY_DATABASE_CLOSED');}
}
main().catch(e=>{console.error('TEST_FAILED',e.message);process.exitCode=1;});
