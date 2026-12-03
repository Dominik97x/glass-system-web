// Run from app with node -r tsx/cjs scripts/verify-contact-inquiry-crm.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { createRequire } = require('node:module');
const project = createRequire(path.join(process.cwd(), 'package.json'));
const temp = createRequire(path.join(process.argv[2] || path.join(os.tmpdir(), 'MoonGlass-PGlite-Test'), 'package.json'));
const { PGlite } = temp('@electric-sql/pglite');
// Never permit access to a real DB or CRM from this test.
delete process.env.DATABASE_URL;
const pg = project('pg');
const blocked = () => { throw new Error('REAL_NETWORK_BLOCKED'); };
pg.Pool.prototype.query = blocked;
pg.Pool.prototype.connect = blocked;
pg.Client.prototype.connect = blocked;
pg.Client.prototype.query = blocked;
globalThis.fetch = blocked;
process.env.CONTACT_INQUIRY_DATABASE_ENABLED = 'true';
process.env.CONTACT_INQUIRY_BITRIX24_ENABLED = 'true';
process.env.BITRIX24_PROTECTED_CONTACT_IDS = '63';
process.env.CONTACT_FORM_FROM = 'MoonGlass <system@example.invalid>';
process.env.CONTACT_FORM_TO = 'office@example.invalid';
process.env.CALCULATOR_INQUIRY_NOTIFICATION_FROM = '';
process.env.CALCULATOR_INQUIRY_NOTIFICATION_TO = '';
const { ContactInquiryRepository } = project('./src/inquiries/repositories/ContactInquiryRepository.ts');
const { ContactInquiryBitrix24SyncStore } = project('./src/inquiries/sync/ContactInquiryBitrix24SyncStore.ts');
const { ContactInquiryBitrix24SyncService } = project('./src/inquiries/sync/ContactInquiryBitrix24SyncService.ts');
const { getBitrix24Config } = project('./src/integrations/bitrix24/Bitrix24Config.ts');
process.env.BITRIX24_ENABLED = 'false';
const config = {...getBitrix24Config(), enabled: true, webhookUrl: 'https://example.invalid/rest/test', assignedById: 1};
const D = 'UF_CRM_DEAL_MG_';
const C = 'UF_CRM_CONTACT_MG_';
const list = (...items) => ({items:items.map(([ID,VALUE]) => ({ID,VALUE}))});
const contactFields = Object.fromEntries(['RODO_DATE','MARKETING_CONSENT','EXTERNAL_CONTACT_KEY'].map(k => [C+k,{}]));
contactFields[C+'PREFERRED_CHANNEL'] = list(['47','E-mail']);
contactFields[C+'RODO_SOURCE'] = list(['57','Kalkulator strony'],['59','Formularz kontaktowy']);
const dealFields = Object.fromEntries(['WEB_INQUIRY_ID','LOCAL_LEAD_ID','SYNCED_AT','SYNC_ERROR'].map(k => [D+k,{}]));
dealFields[D+'SYNC_STATUS'] = list(['73','Synchronizacja'],['75','Zsynchronizowano']);
dealFields[D+'PRODUCT_TYPE'] = list(['125','Ogród zimowy'],['127','Zadaszenie tarasu']);
let passed = 0;
function pass(name) { passed++; console.log('PASS', name); }
async function main() {
  const db = new PGlite();
  try {
    await db.waitReady;
    await db.exec(fs.readFileSync('../database/005_create_contact_inquiries.sql','utf8'));
    const run = async op => op({query:(sql, params) => db.query(sql,params)});
    const repo = new ContactInquiryRepository(run);
    const store = new ContactInquiryBitrix24SyncStore(run);
    async function setup(scenario, topic = 'winter_garden', chosenStore = store) {
      await db.exec('delete from contact_inquiries');
      const inquiry = {id:'contact_'+randomUUID(),receivedAt:'2026-12-02T12:00:00Z',customer:{name:'Test Customer',email:'customer@example.invalid',phone:'123456789'},topic,message:'Test <script> & text'};
      await repo.save(inquiry);
      let lookups = 0;
      const calls = [];
      const client = {async call(method,payload) {
        calls.push({method,payload});
        switch(method) {
          case 'crm.category.list':
            if (scenario === 'READ_FAILURE') throw new Error('timeout');
            return {result:{categories:[{id:0,name:'01 Sprzedaż z pomiarem'}]}};
          case 'crm.status.list':
            if (payload.filter.ENTITY_ID === 'SOURCE') return {result:scenario === 'MISSING_SOURCE' ? [{STATUS_ID:'MG_WEB_CALC',NAME:'Kalkulator strony'}] : [{STATUS_ID:'MG_WEB_FORM',NAME:'Formularz kontaktowy'}]};
            assert.equal(payload.filter.ENTITY_ID,'DEAL_STAGE');
            return {result:[{STATUS_ID:'NEW',NAME:'Nowe zapytanie'}]};
          case 'crm.item.fields': return {result:{fields:payload.entityTypeId===3?contactFields:dealFields}};
          case 'crm.deal.list':
            lookups++;
            assert.equal(payload.filter['='+D+'WEB_INQUIRY_ID'],inquiry.id);
            return {result:scenario==='EXISTING_DEAL' || (scenario==='SECOND_LOOKUP' && lookups===2)?[{ID:'241'}]:[]};
          case 'crm.duplicate.findbycomm': return {result:{CONTACT:scenario==='PROTECTED_CONTACT'?[63]:scenario==='EXISTING_CONTACT'?[179]:[]}};
          case 'crm.contact.get': return {result:{ID:'179',EMAIL:[{VALUE:'customer@example.invalid'}]}};
          case 'crm.contact.add':
            if (scenario==='CONTACT_TIMEOUT') throw new Error('lost response');
            return {result:179};
          case 'crm.item.add':
            if (scenario==='DEAL_TIMEOUT') throw new Error('lost response');
            return {result:{item:{id:241}}};
          default: throw new Error('UNEXPECTED_CRM_METHOD: '+method);
        }
      }};
      const service = new ContactInquiryBitrix24SyncService(chosenStore,config,client);
      const row = async () => (await db.query('select * from contact_inquiries where id=$1',[inquiry.id])).rows[0];
      return {service,inquiry,row,calls,execute:()=>service.syncInquiry(inquiry.id),writes:()=>calls.filter(x=>x.method.endsWith('.add')||x.method.endsWith('.update'))};
    }
    {
      const t=await setup('SUCCESS');
      const result=await t.execute(); assert.equal(result.status,'synced');
      assert.deepEqual(t.writes().map(x=>x.method),['crm.contact.add','crm.item.add']);
      const [c,d]=t.writes().map(x=>x.payload.fields);
      assert.equal(c.SOURCE_ID,'MG_WEB_FORM'); assert.equal(c[C+'RODO_SOURCE'],'59');
      assert.equal(c[C+'MARKETING_CONSENT'],'N'); assert.equal(c.OPENED,'N');
      assert.equal(c[C+'CUSTOMER_TYPE'],undefined);
      assert.equal(d.sourceId,'MG_WEB_FORM'); assert.equal(d.categoryId,0); assert.equal(d.stageId,'NEW');
      assert.equal(d[D+'WEB_INQUIRY_ID'],t.inquiry.id); assert.equal(d[D+'PRODUCT_TYPE'],'125');
      assert.equal(d[D+'SYNC_STATUS'],'75'); assert.deepEqual(d.contactIds,[179]); assert.equal(d.opportunity,0);
      assert.ok(d.comments.includes('&lt;script&gt;')); assert.ok(!d.comments.includes('<script>'));
      for(const field of ['VAT_RATE','CLIENT_TYPE','DEPTH_CM','WIDTH_CM','ADVANCE_PERCENT','MEASUREMENT_REQUIRED','PHOTOS_STATUS','SERVER_TOTAL_GROSS']) assert.equal(d[D+field],undefined);
      const row=await t.row(); assert.equal(row.bitrix24_sync_status,'synced'); assert.equal(Number(row.bitrix24_deal_id),241);
      pass('NEW_DEAL_CORRECT_MAPPING');
      const before=t.calls.length; assert.equal((await t.execute()).status,'busy'); assert.equal(t.calls.length,before);
      pass('SYNCED_REPLAY_NO_CRM_CALLS');
    }
    {
      const t=await setup('EXISTING_CONTACT','terrace_roof'); assert.equal((await t.execute()).status,'synced');
      assert.deepEqual(t.writes().map(x=>x.method),['crm.item.add']); assert.equal(t.writes()[0].payload.fields[D+'PRODUCT_TYPE'],'127');
      pass('EXISTING_CONTACT_PRESERVED');
    }
    {
      const t=await setup('SUCCESS','general'); assert.equal((await t.execute()).status,'synced');
      assert.equal(t.writes()[1].payload.fields[D+'PRODUCT_TYPE'],undefined); pass('GENERAL_TOPIC_NO_FAKE_PRODUCT');
    }
    for (const [scenario, expectedWrites] of [['MISSING_SOURCE',0],['EXISTING_DEAL',0],['PROTECTED_CONTACT',0],['SECOND_LOOKUP',1],['CONTACT_TIMEOUT',1],['DEAL_TIMEOUT',2]]) {
      const t=await setup(scenario); const r=await t.execute(); assert.equal(r.status,'failed');
      assert.match(r.error,/^MANUAL_REVIEW_REQUIRED:/); assert.equal(t.writes().length,expectedWrites);
      const row=await t.row(); assert.equal(row.bitrix24_sync_status,'failed'); assert.equal(row.bitrix24_next_retry_at,null);
      assert.equal((await t.execute()).status,'busy'); pass(scenario+'_MANUAL_REVIEW');
    }
    {
      const t=await setup('READ_FAILURE'); const r=await t.execute(); assert.equal(r.error,'CRM_READ_FAILED');
      assert.equal(t.writes().length,0); assert.ok(new Date((await t.row()).bitrix24_next_retry_at)>new Date());
      assert.equal((await t.execute()).status,'busy'); pass('READ_FAILURE_DELAYED_RETRY');
    }
    {
      const t=await setup('SUCCESS'); process.env.CONTACT_INQUIRY_BITRIX24_ENABLED='false';
      assert.equal((await t.execute()).status,'skipped'); assert.equal(t.calls.length,0); assert.equal((await t.row()).bitrix24_sync_status,'pending');
      process.env.CONTACT_INQUIRY_BITRIX24_ENABLED='true'; pass('FEATURE_FLAG_OFF');
    }
    {
      const t=await setup('SUCCESS'); const results=await Promise.all([t.execute(),t.execute()]);
      assert.deepEqual(results.map(x=>x.status).sort(),['busy','synced']); assert.equal(t.writes().length,2); pass('PARALLEL_SAME_INQUIRY_SINGLE_CLAIM');
    }
    {
      const t=await setup('SUCCESS'); const claim=await store.claim(t.inquiry.id); assert.equal(claim.attempt,1);
      await store.markFailure(t.inquiry.id,2,'WRONG_ATTEMPT',null);
      assert.equal((await t.row()).bitrix24_sync_status,'processing'); assert.equal((await t.execute()).status,'busy');
      await store.markSuccess(t.inquiry.id,1,179,241); await store.markSuccess(t.inquiry.id,1,179,241);
      assert.equal((await t.row()).bitrix24_sync_status,'synced'); pass('ATTEMPT_GUARD_AND_IDEMPOTENT_FINALIZATION');
    }
    {
      const failingStore={claim:store.claim.bind(store),markFailure:store.markFailure.bind(store),markSuccess:async()=>{throw new Error('DB unavailable');}};
      const t=await setup('SUCCESS','winter_garden',failingStore); const r=await t.execute();
      assert.equal(r.status,'failed'); assert.match(r.error,/^MANUAL_REVIEW_REQUIRED:/); assert.equal(t.writes().length,2);
      assert.equal((await t.execute()).status,'busy'); pass('FINALIZATION_FAILURE_NO_AUTOMATIC_REPLAY');
    }
    console.log('=== CONTACT CRM TESTS PASS ==='); console.log('TOTAL PASSED:',passed);
  } finally { await db.close(); console.log('TEMPORARY_DATABASE_CLOSED'); }
}
main().catch(e=>{console.error('TEST_FAILED',e.message);process.exitCode=1;});
