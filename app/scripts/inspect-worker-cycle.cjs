// Read-only diagnostic. Run from app/. Does not call CRM or Resend.
async function main(){
  require('@next/env').loadEnvConfig(process.cwd());
  const {getCalculatorInquiryDatabasePool}=require('../src/inquiries/repositories/PostgresCalculatorInquiryDatabase.ts');
  const {inspectWorkerCycle}=require('./InquiryWorkerCycle.cjs');
  const pool=getCalculatorInquiryDatabasePool();
  try {
    const client=await pool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      await client.query("SET LOCAL statement_timeout = '15s'");
      const report=await inspectWorkerCycle(client);
      await client.query('COMMIT');
      console.log(JSON.stringify(report));
      process.exitCode=report.status==='OK'?0:2;
    } catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}
    finally {client.release();}
  } finally {await pool.end();}
}
main().catch(()=>{console.error('WORKER_CYCLE_INSPECTION_FAILED');process.exitCode=1;});
