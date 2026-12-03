// Run from app/. Only an explicitly requested read-only report.
async function main(){
  require('@next/env').loadEnvConfig(process.cwd());
  const args=process.argv.slice(2);
  if(args.length!==1 || !args[0].startsWith('--not-before=')) throw new Error('MONITOR_EXPLICIT_CUTOFF_REQUIRED');
  const {validateInquiryQueuePolicy}=require('../src/inquiries/sync/InquirySyncQueue.ts');
  const policy=validateInquiryQueuePolicy({notBefore:args[0].slice(13),maxAttempts:5,limit:5});
  const {inspectInquiryHealth}=require('./InquirySyncMonitor.cjs');
  const {getCalculatorInquiryDatabasePool}=require('../src/inquiries/repositories/PostgresCalculatorInquiryDatabase.ts');
  const pool=getCalculatorInquiryDatabasePool();
  try {
    const client=await pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await client.query("SET LOCAL statement_timeout = '15s'");
      const report=await inspectInquiryHealth(client,policy);
      await client.query('COMMIT');
      console.log(JSON.stringify({mode:'READ_ONLY',policy,...report},null,2));
      console.log('=== INQUIRY HEALTH REPORT '+report.status+' ===');
      process.exitCode=report.status==='ATTENTION'?2:0;
    } catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;} finally {client.release();}
  } finally {await pool.end();}
}
main().catch(()=>{console.error('INQUIRY_HEALTH_REPORT_FAILED: CHECK_CONFIG_DATABASE_AND_MIGRATIONS');process.exitCode=1;});
