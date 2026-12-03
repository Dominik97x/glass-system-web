const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const {createRequire} = require('node:module');
delete process.env.DATABASE_URL;
process.env.BITRIX24_CONTACT_IDENTITY_GUARD_ENABLED = 'false';
process.env.BITRIX24_PROTECTED_CONTACT_IDS = '63';
process.env.CONTACT_FORM_FROM = 'MoonGlass <formularz@example.invalid>';
globalThis.fetch = async () => { throw new Error('REAL_NETWORK_BLOCKED'); };
const {PGlite} = createRequire(path.join(os.tmpdir(), 'MoonGlass-PGlite-Test', 'package.json'))('@electric-sql/pglite');
const {Bitrix24ContactIdentityGuard} = require('../src/integrations/bitrix24/Bitrix24ContactIdentityGuard.ts');
const {Bitrix24ContactService} = require('../src/integrations/bitrix24/Bitrix24ContactService.ts');
const identity = {email:'customer@example.invalid', phone:'123 456 789'};
let passed = 0;
function pass(name) { ++passed; console.log('PASS', name); }
async function main() {
  const db = new PGlite();
  try {
    await db.waitReady;
    await db.exec(fs.readFileSync('../database/006_create_crm_contact_identity_guard.sql','utf8'));
    let tail = Promise.resolve();
    const run = operation => {
      const next = tail.then(async () => {
        await db.exec('begin');
        try {
          const result = await operation({query:(sql, params)=>db.query(sql,params)});
          await db.exec('commit'); return result;
        } catch(e) { await db.exec('rollback'); throw e; }
      });
      tail = next.catch(()=>{}); return next;
    };
    const guard = new Bitrix24ContactIdentityGuard(run);
    function mock(scenario = 'success') {
      let created = false, writes = 0, calls = 0;
      const existing = ['existing','protected','mismatch','alias','wrong_id'].includes(scenario);
      const client = {async call(method, params) {
        ++calls;
        if(method==='crm.duplicate.findbycomm') {
          if(scenario==='read_failure') throw new Error('SIMULATED_READ_FAILURE');
          if(scenario==='malformed') return {};
          if(scenario==='invalid_id') return {result:{CONTACT:[0]}};
          if(scenario==='empty_array') return {result:[]};
          return {result:{CONTACT: existing || created ? [scenario==='protected'?63:179] : []}};
        }
        if(method==='crm.contact.add') {
          ++writes; created=true;
          if(scenario==='write_timeout') throw new Error('SIMULATED_WRITE_TIMEOUT');
          return {result:179};
        }
        if(method==='crm.contact.get') {
          if(scenario==='unverified_new') throw new Error('SIMULATED_GET_FAILURE');
          return {result:{ID:scenario==='wrong_id'?180:params.id, EMAIL:[{VALUE:scenario==='alias'?'other@example.invalid':identity.email}], PHONE:[{VALUE:scenario==='mismatch'?'987654321':'+48123456789'}]}};
        }
        throw new Error('UNEXPECTED_METHOD');
      }};
      return {client,get writes(){return writes},get calls(){return calls}};
    }
    function execute(mocked, g=guard, customer=identity) {
      const service = new Bitrix24ContactService(mocked.client,g);
      return service.ensureContact(customer,()=>({NAME:'Test'}),()=>{});
    }
    async function reset(){await db.exec('delete from crm_contact_identity_guard');}
    async function states(){return (await db.query('select state,crm_contact_id from crm_contact_identity_guard')).rows;}
    async function allState(expected){const rows=await states();assert.equal(rows.length,2);assert.ok(rows.every(r=>r.state===expected));}
    {
      const m=mock();assert.equal(await execute(m),179);assert.equal(m.writes,1);await allState('idle');assert.ok((await states()).every(r=>Number(r.crm_contact_id)===179));pass('NEW_CONTACT_VERIFIED_AND_RECORDED');
      assert.equal(await execute(m),179);assert.equal(m.writes,1);pass('KNOWN_CONTACT_REUSED_AFTER_LIVE_VERIFICATION');
      const stale=mock();await assert.rejects(()=>execute(stale),/MANUAL_REVIEW_REQUIRED:/);assert.equal(stale.writes,0);await allState('review');pass('KNOWN_CONTACT_MISSING_BLOCKS_NEW_ADD');
    }
    await reset();
    {
      const m=mock('existing');assert.equal(await execute(m),179);assert.equal(m.writes,0);await allState('idle');pass('EXISTING_CONTACT_VERIFIED_NO_UPDATE');
    }
    for(const [scenario,name] of [['protected','PROTECTED_CONTACT_BLOCKED'],['mismatch','PHONE_MISMATCH_BLOCKED'],['alias','EMAIL_MISMATCH_BLOCKED'],['wrong_id','WRONG_CONTACT_ID_BLOCKED'],['malformed','MALFORMED_LOOKUP_BLOCKED'],['invalid_id','INVALID_DUPLICATE_ID_BLOCKED']]) {
      await reset();const m=mock(scenario);await assert.rejects(()=>execute(m),/MANUAL_REVIEW_REQUIRED:/);assert.equal(m.writes,0);await allState('review');pass(name);
    }
    await reset();
    {
      const m=mock('read_failure');await assert.rejects(()=>execute(m),/SIMULATED_READ_FAILURE/);assert.equal(m.writes,0);await allState('idle');pass('READ_FAILURE_RELEASES_RESERVATION');
    }
    for(const [scenario,name] of [['write_timeout','WRITE_TIMEOUT_RETAINS_REVIEW'],['unverified_new','NEW_CONTACT_UNVERIFIED_RETAINS_REVIEW']]) {
      await reset();const m=mock(scenario);await assert.rejects(()=>execute(m),/MANUAL_REVIEW_REQUIRED:/);assert.equal(m.writes,1);await allState('review');const other=mock();await assert.rejects(()=>execute(other),/MANUAL_REVIEW_REQUIRED:/);assert.equal(other.calls,0);pass(name);
    }
    await reset();
    {
      const lease=(await guard.reserve(identity)).lease;const m=mock();await assert.rejects(()=>execute(m),/CONTACT_GUARD_BUSY/);assert.equal(m.calls,0);await guard.releaseWithoutWrite(lease);pass('BUSY_DOES_NOT_CALL_CRM');
    }
    await reset();
    {
      const m=mock();const r=await Promise.allSettled([execute(m),execute(m)]);assert.equal(r.filter(x=>x.status==='fulfilled').length,1);assert.equal(m.writes,1);assert.match(r.find(x=>x.status==='rejected').reason.message,/CONTACT_GUARD_BUSY/);pass('PARALLEL_SHARED_SERVICE_SINGLE_ADD');
    }
    await reset();
    {
      const m=mock('empty_array');assert.equal(await execute(m),179);assert.equal(m.writes,1);pass('VALID_EMPTY_ARRAY_LOOKUP');
    }
    await reset();
    {
      const m=mock();const broken={reserve:guard.reserve.bind(guard),complete:async()=>{throw new Error('DB failure');},markReview:guard.markReview.bind(guard),releaseWithoutWrite:guard.releaseWithoutWrite.bind(guard)};
      await assert.rejects(()=>execute(m,broken),/MANUAL_REVIEW_REQUIRED:/);assert.equal(m.writes,1);await allState('review');pass('FINALIZATION_FAILURE_BLOCKS_REPLAY');
    }
    await reset();
    {
      const m=mock();const broken={reserve:async()=>{throw new Error('DB failure');}};await assert.rejects(()=>execute(m,broken),/CONTACT_GUARD_RESERVATION_FAILED/);assert.equal(m.calls,0);pass('RESERVATION_FAILURE_BLOCKS_CRM');
    }
    await reset();
    {
      const m=mock('existing');const service=new Bitrix24ContactService(m.client);assert.equal(await service.ensureContact(identity,()=>({})),179);assert.equal((await states()).length,0);pass('FEATURE_FLAG_OFF_LEGACY_PATH');
    }
    console.log('=== CONTACT GUARD WIRING TESTS PASS ===');console.log('TOTAL PASSED:',passed);
  } finally {await db.close();console.log('TEMPORARY_DATABASE_CLOSED');}
}
main().catch(e=>{console.error('TEST_FAILED',e.message);process.exitCode=1;});
