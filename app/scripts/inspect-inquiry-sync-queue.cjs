// Run from app/. Intentionally read-only, even when CRM flags are enabled.
const { validateInquiryQueuePolicy, InquirySyncQueue } = require('../src/inquiries/sync/InquirySyncQueue.ts');

function parseArgs(args) {
  const options = new Map();
  for (const arg of args) {
    const match = /^--(not-before|scope|max-attempts|limit)=(.+)$/.exec(arg);
    if (arg === '--show-ids') {
      if (options.has('show-ids')) throw new Error('DUPLICATE_ARGUMENT');
      options.set('show-ids', true);
    } else if (match && !options.has(match[1])) options.set(match[1], match[2]);
    else throw new Error('UNKNOWN_OR_DUPLICATE_ARGUMENT');
  }
  const scope = options.get('scope') || 'both';
  if (!['calculator','contact','both'].includes(scope)) throw new Error('QUEUE_SCOPE_INVALID');
  return {scope, showIds: options.has('show-ids'), policy: validateInquiryQueuePolicy({
    notBefore: options.get('not-before') || process.env.BITRIX24_RETRY_NOT_BEFORE,
    maxAttempts: Number(options.get('max-attempts') || 5),
    limit: Number(options.get('limit') || 10),
  })};
}

async function main() {
  require('@next/env').loadEnvConfig(process.cwd());
  const {scope, showIds, policy} = parseArgs(process.argv.slice(2));
  const { getCalculatorInquiryDatabasePool } = require('../src/inquiries/repositories/PostgresCalculatorInquiryDatabase.ts');
  const pool = getCalculatorInquiryDatabasePool();
  try {
    // Also enforce read-only at the database transaction level.
    const client = await pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await client.query("SET LOCAL statement_timeout = '15s'");
      const queue = new InquirySyncQueue(operation => operation(client));
      const report = {mode:'READ_ONLY', policy, sources:{}};
      for (const source of (scope === 'both' ? ['calculator','contact'] : [scope])) {
        const snapshot = await queue.inspect(source, policy);
        report.sources[source] = {counts:snapshot.counts, candidateCount:snapshot.readyIds.length};
        if (showIds) report.sources[source].candidateIds = snapshot.readyIds;
      }
      if (scope !== 'calculator') report.contactEmails = await queue.inspectContactEmails();
      await client.query('COMMIT');
      console.log(JSON.stringify(report, null, 2));
      console.log('=== QUEUE READ ONLY REPORT PASS ===');
    } catch (e) {
      await client.query('ROLLBACK').catch(()=>{});
      throw e;
    } finally { client.release(); }
  } finally { await pool.end(); }
}
main().catch(e=>{
  // Do not print connection strings, SQL payloads or remote response bodies.
  const message = String(e?.message || '');
  console.error('QUEUE_REPORT_FAILED', /^(QUEUE_[A-Z_]+|UNKNOWN_OR_DUPLICATE_ARGUMENT|DUPLICATE_ARGUMENT)$/.test(message) ? message : (typeof e?.code === 'string' && /^[A-Z0-9_]{2,30}$/.test(e.code) ? e.code : 'CHECK_DATABASE_CONFIGURATION_AND_MIGRATIONS'));
  process.exitCode = 1;
});
