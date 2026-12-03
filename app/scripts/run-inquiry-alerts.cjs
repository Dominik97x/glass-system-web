// Explicitly invoked only. No CRM operations. Requires 005, 006 and 007.
async function main(){
  require('@next/env').loadEnvConfig(process.cwd());
  if(process.argv.slice(2).join(' ')!=='--execute') throw new Error('ALERT_EXPLICIT_EXECUTE_REQUIRED');
  const {readAlertConfiguration,sendOperationalAlert,deliverInquiryAlerts}=require('./InquiryAlertDelivery.cjs');
  const cfg=readAlertConfiguration();
  const {validateInquiryQueuePolicy}=require('../src/inquiries/sync/InquirySyncQueue.ts');
  const policy=validateInquiryQueuePolicy({notBefore:process.env.BITRIX24_RETRY_NOT_BEFORE,maxAttempts:5,limit:5});
  const {inspectInquiryHealth}=require('./InquirySyncMonitor.cjs');
  const {getCalculatorInquiryDatabasePool}=require('../src/inquiries/repositories/PostgresCalculatorInquiryDatabase.ts');
  const pool=getCalculatorInquiryDatabasePool();
  try {
    const client=await pool.connect();
    try {
      const result=await deliverInquiryAlerts(client,{inspect:c=>inspectInquiryHealth(c,policy),send:alerts=>sendOperationalAlert(cfg,alerts)});
      console.log(JSON.stringify(result));
      process.exitCode=result.status==='ATTENTION'?2:0;
    } finally {client.release();}
  } finally {await pool.end();}
}
main().catch(e=>{const message=String(e?.message??'');console.error('INQUIRY_ALERT_RUN_FAILED',/^ALERT_[A-Z_]+$/.test(message)?message:'CHECK_DATABASE_CONFIG_AND_LOGS');process.exitCode=1;});
