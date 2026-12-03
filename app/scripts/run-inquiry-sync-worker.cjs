// Run from app/. A single bounded pass, never an implicit live retry.
async function main() {
  if (process.argv.slice(2).length !== 1 || process.argv[2] !== '--execute') {
    console.log('WORKER NOT STARTED. Use the read-only queue inspector for diagnostics.');
    return;
  }
  require('@next/env').loadEnvConfig(process.cwd());
  const { getBitrix24Config } = require('../src/integrations/bitrix24/Bitrix24Config.ts');
  const { assertInquiryWorkerEnvironment, getInquiryWorkerPolicy, runInquirySyncWorker } = require('../src/inquiries/sync/InquirySyncWorker.ts');
  const config = getBitrix24Config();
  assertInquiryWorkerEnvironment(process.env, config);
  const policy = getInquiryWorkerPolicy();
  // In this process, do not automatically repeat ambiguous database operations.
  process.env.DATABASE_RETRY_ATTEMPTS = '0';
  const { getCalculatorInquiryDatabasePool } = require('../src/inquiries/repositories/PostgresCalculatorInquiryDatabase.ts');
  const { InquirySyncQueue } = require('../src/inquiries/sync/InquirySyncQueue.ts');
  const { CalculatorInquiryBitrix24SyncService } = require('../src/inquiries/sync/CalculatorInquiryBitrix24SyncService.ts');
  const { ContactInquiryBitrix24SyncService } = require('../src/inquiries/sync/ContactInquiryBitrix24SyncService.ts');
  const pool = getCalculatorInquiryDatabasePool();
  try {
    // Verify that all required tables exist before dispatching any CRM operations.
    const result = await pool.query(`select to_regclass('calculator_inquiries') is not null as calculator,
      to_regclass('contact_inquiries') is not null as contact,
      to_regclass('crm_contact_identity_guard') is not null as guard`);
    if (!result.rows[0] || !['calculator','contact','guard'].every(k => result.rows[0][k] === true)) throw new Error('WORKER_MIGRATIONS_REQUIRED');
    const { runExclusiveWorkerCycle } = require('./InquiryWorkerCycle.cjs');
    const resultOfCycle = await runExclusiveWorkerCycle(pool, async () => {
      const queue = new InquirySyncQueue();
      const calculator = new CalculatorInquiryBitrix24SyncService();
      const contact = new ContactInquiryBitrix24SyncService();
      return runInquirySyncWorker(policy, {
        inspect: (source, p) => queue.inspect(source,p),
        sync: (source, id, p) => (source === 'calculator' ? calculator : contact).syncInquiry(id,p),
      });
    });
    console.log(JSON.stringify({mode:'EXECUTE',policy,...resultOfCycle}));
    if (resultOfCycle.status === 'failed') process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
main().catch(e=>{
  const msg = String(e?.message || '');
  console.error('INQUIRY_WORKER_FAILED', /^(WORKER|QUEUE)_[A-Z_]+$/.test(msg) ? msg : 'CHECK_WORKER_CONFIGURATION_AND_LOGS');
  process.exitCode = 1;
});
