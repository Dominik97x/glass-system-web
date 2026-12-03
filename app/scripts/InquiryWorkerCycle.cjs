const {randomUUID}=require('node:crypto');

// A durable CAS reservation. Do not retry these writes, expire the token, or reset it on startup.
async function runExclusiveWorkerCycle(db,run) {
  const token=randomUUID();
  const claim=await db.query(`update inquiry_worker_cycle_state
    set state='running',cycle_token=$1,started_at=clock_timestamp()
    where singleton=1 and state='idle' returning cycle_token`,[token]);
  if(claim.rows.length===0) {
    const r=await db.query('select state from inquiry_worker_cycle_state where singleton=1');
    if(r.rows.length===1 && ['idle','running'].includes(r.rows[0].state)) return {status:'busy'};
    throw new Error('WORKER_CYCLE_CLAIM_UNVERIFIED');
  }
  if(claim.rows.length!==1 || claim.rows[0].cycle_token!==token) throw new Error('WORKER_CYCLE_CLAIM_UNVERIFIED');
  let report,failed=false;
  try {
    report=await run();
    if(!report || typeof report.aborted!=='boolean') throw new Error('WORKER_CYCLE_RESULT_UNVERIFIED');
    failed=report.aborted;
  } catch {
    // An unexpected exception can have an ambiguous outcome: retain the lock.
    throw new Error('WORKER_CYCLE_REVIEW_REQUIRED');
  }
  const finish=await db.query(`update inquiry_worker_cycle_state
    set state='idle',cycle_token=null,finished_at=clock_timestamp(),last_outcome=$2,
      last_success_at=case when $2='success' then clock_timestamp() else last_success_at end
    where singleton=1 and state='running' and cycle_token=$1 returning singleton`,[token,failed?'failed':'success']);
  if(finish.rows.length!==1) throw new Error('WORKER_CYCLE_FINALIZATION_UNVERIFIED');
  return {status:failed?'failed':'completed',report};
}

// Read-only. A healthy cycle is not proof that every individual inquiry was synced.
async function inspectWorkerCycle(db) {
  const {rows}=await db.query(`select state,last_outcome,started_at,finished_at,last_success_at,
    extract(epoch from (clock_timestamp()-started_at))::double precision as start_age,
    extract(epoch from (clock_timestamp()-last_success_at))::double precision as success_age
    from inquiry_worker_cycle_state where singleton=1`);
  if(rows.length!==1) throw new Error('WORKER_CYCLE_STATE_MISSING');
  const r=rows[0];
  const age=v=>v===null || (typeof v==='number' && Number.isFinite(v) && v>=0);
  if(!['idle','running'].includes(r.state)||!['never','success','failed'].includes(r.last_outcome)||!age(r.start_age)||!age(r.success_age)|| (r.state==='running'&&r.start_age===null)) throw new Error('WORKER_CYCLE_STATE_INVALID');
  const a=await db.query('select state from inquiry_alert_delivery_state where singleton=1');
  if(a.rows.length!==1||!['idle','sending','review'].includes(a.rows[0].state)) throw new Error('WORKER_ALERT_STATE_INVALID');
  const alerts=[];
  if(r.state==='running'&&r.start_age>=20*60) alerts.push('WORKER_STALE_RUNNING');
  if(r.state==='idle'&&r.last_outcome==='never') alerts.push('WORKER_NEVER_RUN');
  if(r.last_outcome==='failed') alerts.push('WORKER_LAST_CYCLE_FAILED');
  if(r.success_age!==null&&r.success_age>=20*60) alerts.push('WORKER_SUCCESS_OVERDUE');
  if(r.state==='running'&&r.success_age===null&&r.start_age>=20*60) alerts.push('WORKER_NO_SUCCESS');
  if(a.rows[0].state!=='idle') alerts.push('ALERT_DELIVERY_NOT_IDLE');
  return {status:alerts.length?'ATTENTION':'OK',workerState:r.state,lastOutcome:r.last_outcome,
    startedAt:r.started_at,finishedAt:r.finished_at,lastSuccessAt:r.last_success_at,alertDeliveryState:a.rows[0].state,alerts};
}
module.exports={runExclusiveWorkerCycle,inspectWorkerCycle};
