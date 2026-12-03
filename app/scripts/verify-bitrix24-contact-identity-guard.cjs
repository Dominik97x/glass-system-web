const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const {createRequire} = require('node:module');
delete process.env.DATABASE_URL;
globalThis.fetch = async () => { throw new Error('REAL_NETWORK_BLOCKED'); };
const {PGlite} = createRequire(path.join(os.tmpdir(), 'MoonGlass-PGlite-Test', 'package.json'))('@electric-sql/pglite');
const {Bitrix24ContactIdentityGuard, contactIdentityKeys} = require('../src/integrations/bitrix24/Bitrix24ContactIdentityGuard.ts');
const identity = (n, phone = '') => ({email: `test${n}@example.invalid`, phone});
let passed = 0;
function pass(name) { ++passed; console.log('PASS', name); }
async function main() {
  const db = new PGlite();
  try {
    await db.waitReady;
    await db.exec(fs.readFileSync('../database/006_create_crm_contact_identity_guard.sql','utf8'));
    pass('MIGRATION_EXECUTED');
    // One PGlite connection. Serialize transaction boundaries; not a multi-session test.
    let tail = Promise.resolve();
    const run = operation => {
      const next = tail.then(async () => {
        await db.exec('begin');
        try {
          const result = await operation({query:(sql, params)=>db.query(sql,params)});
          await db.exec('commit');
          return result;
        } catch (e) { await db.exec('rollback'); throw e; }
      });
      tail = next.catch(()=>{});
      return next;
    };
    const guard = new Bitrix24ContactIdentityGuard(run);
    async function reserve(id) {
      const r = await guard.reserve(id);
      assert.equal(r.status, 'reserved');
      return r.lease;
    }
    assert.deepEqual(contactIdentityKeys({email:' Test1@Example.INVALID ',phone:'123 456 789'}), contactIdentityKeys(identity(1,'+48 123-456-789')));
    assert.deepEqual(contactIdentityKeys(identity(1,'0048123456789')), contactIdentityKeys(identity(1,'+48123456789')));
    assert.ok(contactIdentityKeys(identity(1,'123456789')).every(k=>/^(email|phone):[a-f0-9]{64}$/.test(k)));
    pass('NORMALIZED_HASHED_IDENTITY_KEYS');
    await assert.rejects(()=>guard.reserve(identity(1,'123 ext 4')),/CONTACT_GUARD_INVALID_PHONE/);
    await assert.rejects(()=>guard.reserve({email:'not-an-email',phone:''}),/CONTACT_GUARD_INVALID_EMAIL/);
    pass('INVALID_IDENTITY_REJECTED');
    const a=identity(1,'123456789');
    const first=await reserve(a);
    assert.equal((await guard.reserve({...a,email:a.email.toUpperCase()})).status,'busy');
    assert.equal((await guard.reserve(identity(2,'0048123456789'))).status,'busy');
    pass('SHARED_EMAIL_OR_PHONE_BLOCKED');
    const independent=await reserve(identity(3,'987654321'));
    await guard.releaseWithoutWrite(independent);
    pass('UNRELATED_IDENTITY_CAN_PROCEED');
    await guard.complete(first,1001);
    const resolved=await reserve(a);
    assert.equal(resolved.knownContactId,1001);
    await guard.releaseWithoutWrite(resolved);
    pass('KNOWN_CONTACT_ID_PRESERVED');
    const byPhone=await reserve(identity(4,'+48123456789'));
    assert.equal(byPhone.knownContactId,1001);
    await guard.releaseWithoutWrite(byPhone);
    pass('KNOWN_ID_FOUND_BY_SHARED_PHONE');
    const review=await reserve(identity(5,'111222333'));
    await guard.markReview(review);
    await db.query("update crm_contact_identity_guard set updated_at='2000-01-01' where reservation_token=$1::uuid",[review.token]);
    assert.equal((await guard.reserve(identity(6,'111222333'))).status,'review');
    pass('REVIEW_PERSISTS_WITHOUT_EXPIRY');
    const stale=await reserve(identity(7,'222333444'));
    await db.query("update crm_contact_identity_guard set updated_at='2000-01-01' where reservation_token=$1::uuid",[stale.token]);
    assert.equal((await guard.reserve(identity(7,'222333444'))).status,'busy');
    await guard.releaseWithoutWrite(stale);
    const next=await reserve(identity(7,'222333444'));
    assert.notEqual(stale.token,next.token);
    await assert.rejects(()=>guard.complete(stale,1002),/CONTACT_GUARD_LEASE_NOT_OWNED/);
    await assert.rejects(()=>guard.releaseWithoutWrite({...next,keys:[next.keys[0]]}),/CONTACT_GUARD_LEASE_NOT_OWNED/);
    await guard.releaseWithoutWrite(next);
    pass('STALE_AND_PARTIAL_LEASE_CANNOT_FINALIZE');
    const other=await reserve(identity(8,'333444555'));
    await guard.complete(other,2002);
    assert.equal((await guard.reserve(identity(1,'333444555'))).status,'conflict');
    pass('CONFLICTING_KNOWN_CRM_IDS_BLOCKED');
    const known=await reserve(a);
    await assert.rejects(()=>guard.complete(known,9999),/CONTACT_GUARD_FINALIZATION_UNVERIFIED/);
    assert.equal((await guard.reserve(a)).status,'busy');
    await guard.releaseWithoutWrite(known);
    pass('KNOWN_CRM_ID_CANNOT_BE_OVERWRITTEN');
    const failGuard=new Bitrix24ContactIdentityGuard(op=>run(client=>{
      let writes=0;
      return op({query:async(sql,params)=>{
        if (/set state = 'reserved'/i.test(sql) && ++writes===2) throw new Error('SIMULATED_SECOND_KEY_FAILURE');
        return client.query(sql,params);
      }});
    }));
    const failed=identity(9,'444555666');
    await assert.rejects(()=>failGuard.reserve(failed),/SIMULATED_SECOND_KEY_FAILURE/);
    const recovered=await reserve(failed);
    await guard.releaseWithoutWrite(recovered);
    pass('RESERVATION_ROLLBACK_ALL_KEYS');
    const contested=identity(10,'555666777');
    const results=await Promise.all([guard.reserve(contested),guard.reserve(contested)]);
    assert.deepEqual(results.map(r=>r.status).sort(),['busy','reserved']);
    await guard.releaseWithoutWrite(results.find(r=>r.status==='reserved').lease);
    pass('PARALLEL_REQUESTS_SINGLE_RESERVATION');
    const records=await db.query('select identity_key from crm_contact_identity_guard');
    assert.ok(records.rows.every(r=>/^(email|phone):[a-f0-9]{64}$/.test(r.identity_key)));
    await db.exec(fs.readFileSync('../database/006_create_crm_contact_identity_guard.sql','utf8'));
    assert.equal((await guard.reserve(identity(5,'111222333'))).status,'review');
    pass('MIGRATION_RERUN_PRESERVES_REVIEW');
    console.log('=== CONTACT IDENTITY GUARD TESTS PASS ===');
    console.log('TOTAL PASSED:',passed);
  } finally {await db.close(); console.log('TEMPORARY_DATABASE_CLOSED');}
}
main().catch(e=>{console.error('TEST_FAILED',e.message);process.exitCode=1;});
