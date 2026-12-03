/* Run from app/: node -r tsx/cjs scripts/verify-contact-inquiry-endpoint.cjs
 * Requires PGlite in %TEMP%/MoonGlass-PGlite-Test (or arg 1).
 * Real route and repository; isolated in-memory SQL, fake email and rate limiter.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { createRequire } = require('node:module');
const root = process.cwd();
const project = createRequire(path.join(root, 'package.json'));
const temp = createRequire(path.join(process.argv[2] || path.join(os.tmpdir(), 'MoonGlass-PGlite-Test'), 'package.json'));
const { PGlite } = temp('@electric-sql/pglite');

// No real provider credentials, HTTP requests, or pg connections.
delete process.env.DATABASE_URL;
process.env.RESEND_API_KEY = 'test-not-a-real-key';
process.env.CONTACT_FORM_FROM = 'MoonGlass <system@example.invalid>';
process.env.CONTACT_FORM_TO = 'office@example.invalid';
process.env.CALCULATOR_INQUIRY_NOTIFICATION_FROM = '';
process.env.CALCULATOR_INQUIRY_NOTIFICATION_TO = '';
process.env.CONTACT_INQUIRY_DATABASE_ENABLED = 'true';
process.env.CONTACT_INQUIRY_BITRIX24_ENABLED = 'false';
process.env.BITRIX24_ENABLED = 'false';
process.env.BITRIX24_PROTECTED_CONTACT_IDS = '63';
const pg = project('pg');
const blocked = () => { throw new Error('REAL_POSTGRES_BLOCKED'); };
pg.Pool.prototype.query = blocked;
pg.Pool.prototype.connect = blocked;
pg.Client.prototype.connect = blocked;
pg.Client.prototype.query = blocked;
globalThis.fetch = async () => { throw new Error('UNMOCKED_HTTP_BLOCKED'); };

// Deterministic rate limiter at the boundary, before loading actual route.
let allowed = true;
let rateCalls = 0;
const ratePath = project.resolve('./src/security/request-rate-limit.ts');
const rate = project(ratePath);
project.cache[ratePath].exports = {
  ...rate,
  consumeRequestRateLimit() {
    rateCalls++;
    return { allowed, retryAfterSeconds: 30 };
  }
};
const { ContactInquiryRepository } = project('./src/inquiries/repositories/ContactInquiryRepository.ts');
const { ContactInquiryBitrix24SyncStore } = project('./src/inquiries/sync/ContactInquiryBitrix24SyncStore.ts');
const { ContactInquiryBitrix24SyncService } = project('./src/inquiries/sync/ContactInquiryBitrix24SyncService.ts');
const { getBitrix24Config } = project('./src/integrations/bitrix24/Bitrix24Config.ts');
const { POST } = project('./src/app/api/contact/route.ts');
const originalSync = ContactInquiryBitrix24SyncService.prototype.syncInquiry;
const config = {...getBitrix24Config(), enabled:true, webhookUrl:'https://example.invalid/rest/test', dealEntityTypeId:2, defaultCategoryId:0, defaultStageId:'NEW', retryDelayMinutes:15, assignedById:1};
const D = 'UF_CRM_DEAL_MG_', C = 'UF_CRM_CONTACT_MG_';
const list = (...items) => ({items:items.map(([ID,VALUE])=>({ID,VALUE}))});
const contactFields = Object.fromEntries(['RODO_DATE','MARKETING_CONSENT','EXTERNAL_CONTACT_KEY'].map(k=>[C+k,{}]));
contactFields[C+'PREFERRED_CHANNEL']=list(['47','E-mail']);
contactFields[C+'RODO_SOURCE']=list(['59','Formularz kontaktowy']);
const dealFields = Object.fromEntries(['WEB_INQUIRY_ID','LOCAL_LEAD_ID','SYNCED_AT','SYNC_ERROR','SOURCE_URL'].map(k=>[D+k,{}]));
dealFields[D+'SYNC_STATUS']=list(['75','Zsynchronizowano']);
dealFields[D+'PRODUCT_TYPE']=list(['125','Ogród zimowy'],['127','Zadaszenie tarasu']);

let passed = 0;
async function main() {
  const db = new PGlite();
  try {
    await db.waitReady;
    await db.exec(fs.readFileSync(path.join(root, '../database/005_create_contact_inquiries.sql'), 'utf8'));
    // Bind actual repository methods to the embedded DB. No fake SQL results.
    const isolated = new ContactInquiryRepository(async operation => operation({ query: (sql, params) => db.query(sql, params) }));
    let failSave = false, failClaim = false, failFinish = false;
    for (const method of ['save', 'claimEmail', 'finishEmail']) {
      const actual = isolated[method].bind(isolated);
      ContactInquiryRepository.prototype[method] = async function (...args) {
        if ((method === 'save' && failSave) || (method === 'claimEmail' && failClaim && args[1] === 'internal') || (method === 'finishEmail' && failFinish && args[1] === 'internal')) {
          throw new Error('SIMULATED_' + method + '_FAILURE');
        }
        return actual(...args);
      };
    }
    let input, sent, behavior, events;
    let crmCalls, crmInvocations, crmEvents, crmScenario;
    const crmStore = new ContactInquiryBitrix24SyncStore(async operation => operation({query:(sql,params)=>db.query(sql,params)}));
    const crmClient = {async call(method,payload) {
      crmCalls.push({method,payload});
      crmEvents.push({exists:!!(await row()), method});
      switch(method) {
        case 'crm.category.list':
          if(crmScenario==='read-failure') throw new Error('SIMULATED_CRM_READ_FAILURE');
          return {result:{categories:[{id:0,name:'01 Sprzedaż z pomiarem'}]}};
        case 'crm.status.list': return {result:payload.filter.ENTITY_ID==='SOURCE'?[{STATUS_ID:'MG_WEB_FORM',NAME:'Formularz kontaktowy'}]:[{STATUS_ID:'NEW',NAME:'Nowe zapytanie'}]};
        case 'crm.item.fields': return {result:{fields:payload.entityTypeId===3?contactFields:dealFields}};
        case 'crm.deal.list': return {result:[]};
        case 'crm.duplicate.findbycomm': return {result:{CONTACT:[]}};
        case 'crm.contact.add': return {result:179};
        case 'crm.item.add':
          if(crmScenario==='write-timeout') throw new Error('SIMULATED_CRM_WRITE_TIMEOUT');
          return {result:{item:{id:241}}};
        default: throw new Error('UNEXPECTED_CRM_METHOD: '+method);
      }
    }};
    ContactInquiryBitrix24SyncService.prototype.syncInquiry = async function(inquiryId) {
      crmInvocations.push(inquiryId);
      if(crmScenario==='unexpected') throw new Error('SIMULATED_CRM_SERVICE_EXCEPTION');
      return originalSync.call(new ContactInquiryBitrix24SyncService(crmStore,config,crmClient),inquiryId);
    };
    const crmWrites = () => crmCalls.filter(c=>c.method.endsWith('.add')||c.method.endsWith('.update'));
    const enableCrm = () => {process.env.CONTACT_INQUIRY_BITRIX24_ENABLED='true';};
    let expectedStored = true;
    function id() { return 'contact_' + input.submissionId; }
    async function row() {
      return (await db.query('select * from contact_inquiries where id = $1', [id()])).rows[0];
    }
    async function count() {
      return Number((await db.query('select count(*) as n from contact_inquiries')).rows[0].n);
    }
    function makeResponse(status = 200, body = {id:'fake-provider-id'}) {
      return Response.json(body, {status});
    }
    async function reset() {
      await db.exec('delete from contact_inquiries');
      input = {name:'Test Customer', email:'customer@example.invalid', phone:'123456789', topic:'winter_garden', message:'Test message <safe>', website:'', submissionId: randomUUID()};
      sent = []; events = []; behavior = {}; allowed = true; rateCalls = 0;
      crmCalls=[]; crmInvocations=[]; crmEvents=[]; crmScenario='success';
      process.env.CONTACT_INQUIRY_BITRIX24_ENABLED='false';
      failSave = failClaim = failFinish = false;
      expectedStored = true;
      process.env.CONTACT_INQUIRY_DATABASE_ENABLED = 'true';
      process.env.RESEND_API_KEY = 'test-not-a-real-key';
      globalThis.fetch = async (url, opts) => {
        assert.equal(String(url), 'https://api.resend.com/emails');
        assert.equal(opts.method, 'POST');
        const body = JSON.parse(opts.body);
        assert.ok(Array.isArray(body.to));
        const channel = body.to.includes('office@example.invalid') ? 'internal' : 'customer';
        assert.deepEqual(body.to, [channel === 'internal' ? 'office@example.invalid' : input.email]);
        sent.push(channel);
        if (expectedStored) {
          const record = await row();
          // Record invariant failures outside route catch blocks.
          events.push({channel, exists: !!record, status: record?.[channel + '_email_status']});
        }
        const action = behavior[channel];
        if (action === 'transport') throw new Error('SIMULATED_TRANSPORT_LOSS');
        if (typeof action === 'number') return makeResponse(action, {error:'simulated'});
        if (action === 'missing-id') return makeResponse(200, {});
        return makeResponse(200, {id:'fake-' + channel});
      };
    }
    async function submit(overrides = {}) {
      const response = await POST(new Request('http://localhost/api/contact', {
        method:'POST', headers:{'content-type':'application/json'},
        body: JSON.stringify({...input, ...overrides})
      }));
      return {status: response.status, body: await response.json()};
    }
    async function success(overrides) {
      const result = await submit(overrides);
      assert.equal(result.status, 200); assert.equal(result.body.success, true);
    }
    async function reject(status, overrides) {
      const result = await submit(overrides);
      assert.equal(result.status, status); assert.equal(result.body.success, false);
    }
    function sends(...channels) { assert.deepEqual(sent.slice().sort(), channels.slice().sort()); }
    async function statuses(internal, customer) {
      const record = await row(); assert.ok(record);
      assert.equal(record.internal_email_status, internal);
      assert.equal(record.customer_email_status, customer);
      return record;
    }
    async function test(name, fn) {
      await reset();
      await fn();
      assert.ok(rateCalls > 0, 'Rate limiter mock not reached');
      for (const e of events) {
        assert.equal(e.exists, true, 'Email attempted before durable save');
        assert.equal(e.status, 'sending', 'Email attempted without reservation');
      }
      for(const event of crmEvents) assert.equal(event.exists,true,'CRM called before durable save');
      if(process.env.CONTACT_INQUIRY_BITRIX24_ENABLED !== 'true') assert.equal(crmInvocations.length,0,'CRM invoked with feature flag off');
      passed++; console.log('PASS', name);
    }
    await test('SAVE_BEFORE_BOTH_EMAILS', async () => {
      await success(); sends('internal','customer');
      const record = await statuses('accepted','accepted');
      assert.equal(record.internal_email_provider_id,'fake-internal');
      assert.equal(record.customer_email_provider_id,'fake-customer');
      assert.equal(record.customer_message,input.message);
      assert.equal(record.bitrix24_sync_status,'pending');
      assert.equal(await count(),1);
    });
    await test('IDENTICAL_REPLAY_NO_DUPLICATE_EMAILS', async () => {
      await success(); await success(); sends('internal','customer'); assert.equal(await count(),1);
      await statuses('accepted','accepted');
    });
    await test('CONFLICTING_REPLAY_409', async () => {
      await success(); await reject(409,{message:'Changed'}); sends('internal','customer');
      assert.equal((await row()).customer_message,input.message);
    });
    await test('INVALID_UUID_400', async () => { await reject(400,{submissionId:'bad'}); sends(); assert.equal(await count(),0); });
    await test('INVALID_EMAIL_400', async () => { await reject(400,{email:'invalid'}); sends(); assert.equal(await count(),0); });
    await test('HONEYPOT_NO_SIDE_EFFECTS', async () => { await success({website:'spam'}); sends(); assert.equal(await count(),0); });
    await test('RATE_LIMIT_429', async () => { allowed=false; await reject(429); sends(); assert.equal(await count(),0); });
    await test('DATABASE_FAILURE_NO_EMAIL', async () => { failSave=true; await reject(503); sends(); assert.equal(await count(),0); });
    await test('MISSING_EMAIL_CONFIG_DURABLE_SUCCESS', async () => {
      delete process.env.RESEND_API_KEY; await success(); sends(); await statuses('pending','pending');
    });
    await test('INTERNAL_HTTP_400_CUSTOMER_INDEPENDENT', async () => {
      behavior.internal=400; await success(); sends('internal','customer');
      const r=await statuses('failed','accepted'); assert.equal(r.internal_email_error,'RESEND_HTTP_400');
    });
    await test('INTERNAL_HTTP_503_MANUAL_REVIEW', async () => {
      behavior.internal=503; await success(); await success(); sends('internal','customer');
      await statuses('manual_review','accepted');
    });
    await test('INTERNAL_TRANSPORT_LOSS_NO_RESEND', async () => {
      behavior.internal='transport'; await success(); await success(); sends('internal','customer');
      const r=await statuses('manual_review','accepted'); assert.equal(r.internal_email_error,'EMAIL_TRANSPORT_UNCERTAIN');
    });
    await test('HTTP_SUCCESS_WITHOUT_PROVIDER_ID', async () => {
      behavior.internal='missing-id'; await success(); await success(); sends('internal','customer');
      await statuses('manual_review','accepted');
    });
    await test('CUSTOMER_FAILURE_INTERNAL_PRESERVED', async () => {
      behavior.customer=400; await success(); sends('internal','customer'); await statuses('accepted','failed');
    });
    await test('CLAIM_FAILURE_DOES_NOT_SEND', async () => {
      failClaim=true; await success(); sends('customer'); await statuses('pending','accepted');
      failClaim=false; await success(); sends('customer','internal'); await statuses('accepted','accepted');
    });
    await test('FINISH_FAILURE_NO_AUTOMATIC_RESEND', async () => {
      failFinish=true; await success(); await success(); sends('internal','customer'); await statuses('sending','accepted');
    });
    await test('PARALLEL_REQUESTS_SINGLE_EMAIL_PER_CHANNEL', async () => {
      await Promise.all([success(),success()]); sends('internal','customer'); await statuses('accepted','accepted'); assert.equal(await count(),1);
    });
    await test('LEGACY_MODE_WITHOUT_DATABASE', async () => {
      process.env.CONTACT_INQUIRY_DATABASE_ENABLED='false'; expectedStored=false; await success(); sends('internal','customer'); assert.equal(await count(),0);
    });
    await test('LEGACY_INTERNAL_FAILURE_500', async () => {
      process.env.CONTACT_INQUIRY_DATABASE_ENABLED='false'; expectedStored=false; behavior.internal=400; await reject(500); sends('internal'); assert.equal(await count(),0);
    });
    await test('CRM_ENDPOINT_SYNC_AND_REPLAY', async () => {
      enableCrm(); await success(); await success(); sends('internal','customer');
      assert.deepEqual(crmInvocations,[id(),id()]);
      assert.deepEqual(crmWrites().map(x=>x.method),['crm.contact.add','crm.item.add']);
      const record=await statuses('accepted','accepted');
      assert.equal(record.bitrix24_sync_status,'synced'); assert.equal(Number(record.bitrix24_deal_id),241);
      assert.equal(crmWrites()[1].payload.fields[D+'WEB_INQUIRY_ID'],id());
      assert.equal(crmWrites()[1].payload.fields.sourceId,'MG_WEB_FORM');
      assert.equal(await count(),1);
    });
    await test('CRM_WITHOUT_EMAIL_CONFIG',async()=>{
      enableCrm(); delete process.env.RESEND_API_KEY; await success(); sends();
      assert.equal((await statuses('pending','pending')).bitrix24_sync_status,'synced');
      assert.equal(crmWrites().length,2);
    });
    await test('CRM_READ_FAILURE_EMAILS_INDEPENDENT',async()=>{
      enableCrm(); crmScenario='read-failure'; await success(); sends('internal','customer');
      const record=await statuses('accepted','accepted'); assert.equal(record.bitrix24_sync_status,'failed');
      assert.equal(record.bitrix24_error,'CRM_READ_FAILED'); assert.ok(record.bitrix24_next_retry_at); assert.equal(crmWrites().length,0);
    });
    await test('CRM_WRITE_TIMEOUT_NO_REPLAY',async()=>{
      enableCrm(); crmScenario='write-timeout'; await success(); await success(); sends('internal','customer');
      const record=await statuses('accepted','accepted'); assert.equal(record.bitrix24_sync_status,'failed');
      assert.match(record.bitrix24_error,/^MANUAL_REVIEW_REQUIRED:/); assert.equal(crmWrites().length,2);
    });
    await test('CRM_NOT_CALLED_AFTER_SAVE_FAILURE',async()=>{
      enableCrm(); failSave=true; await reject(503); sends(); assert.equal(crmInvocations.length,0); assert.equal(await count(),0);
    });
    await test('CRM_NOT_CALLED_FOR_REJECTED_SUBMISSION',async()=>{
      enableCrm(); await reject(400,{email:'invalid'}); await success({website:'spam'}); allowed=false; await reject(429);
      sends(); assert.equal(crmInvocations.length,0); assert.equal(await count(),0);
    });
    await test('CRM_PARALLEL_REPLAY_SINGLE_DEAL',async()=>{
      enableCrm(); await Promise.all([success(),success()]); sends('internal','customer');
      assert.equal(crmWrites().length,2); assert.equal((await row()).bitrix24_sync_status,'synced'); assert.equal(await count(),1);
    });
    await test('CRM_UNEXPECTED_EXCEPTION_DURABLE_SUCCESS',async()=>{
      enableCrm(); crmScenario='unexpected'; await success(); sends('internal','customer');
      assert.equal(crmInvocations.length,1); assert.equal((await statuses('accepted','accepted')).bitrix24_sync_status,'pending');
    });
    await test('CRM_FLAG_WITH_LEGACY_DATABASE_OFF',async()=>{
      enableCrm(); process.env.CONTACT_INQUIRY_DATABASE_ENABLED='false'; expectedStored=false; await success();
      sends('internal','customer'); assert.equal(crmInvocations.length,0); assert.equal(await count(),0);
    });
    const campaign = {
      landingPage:'https://moonglass.pl/ogrody-zimowe?utm_source=facebook&private=secret#section',
      referrer:'https://www.facebook.com/example?private=secret',
      utmSource:'facebook',utmMedium:'paid_social',utmCampaign:'winter_2026',
      utmContent:'video_01',utmTerm:'winter_garden',fbclid:'fake-click-id'
    };
    await test('ATTRIBUTION_STORED_AND_MAPPED_TO_CRM',async()=>{
      enableCrm(); await success({attribution:campaign});
      const stored=(await row()).attribution;
      assert.deepEqual(stored,{...campaign,landingPage:'https://moonglass.pl/ogrody-zimowe',referrer:'https://www.facebook.com/example'});
      const fields=crmWrites().find(c=>c.method==='crm.item.add').payload.fields;
      for(const key of ['utmSource','utmMedium','utmCampaign','utmContent','utmTerm']) assert.equal(fields[key],campaign[key]);
      assert.equal(fields[D+'SOURCE_URL'],stored.landingPage);
      assert.equal(fields.sourceId,'MG_WEB_FORM');
      assert.ok(!JSON.stringify(fields).includes('private=secret'));
      sends('internal','customer');
    });
    await test('ATTRIBUTION_ABSENT_STAYS_NULL',async()=>{
      enableCrm(); await success(); assert.equal((await row()).attribution,null);
      const fields=crmWrites().find(c=>c.method==='crm.item.add').payload.fields;
      assert.ok(!('utmSource' in fields)); assert.ok(!(D+'SOURCE_URL' in fields));
    });
    await test('INVALID_ATTRIBUTION_DOES_NOT_BLOCK_INQUIRY',async()=>{
      enableCrm(); await success({attribution:{...campaign,utmCampaign:'x'.repeat(256)}});
      assert.equal((await row()).attribution,null); assert.equal((await row()).bitrix24_sync_status,'synced'); sends('internal','customer');
    });
    await test('ATTRIBUTION_REPLAY_PRESERVES_FIRST_RECORD',async()=>{
      enableCrm(); await success({attribution:campaign});
      await success({attribution:{...campaign,utmSource:'different'}}); await success();
      assert.equal((await row()).attribution.utmSource,'facebook');
      assert.equal(await count(),1); assert.equal(crmWrites().length,2); sends('internal','customer');
    });
    await test('UNSAFE_ATTRIBUTION_URLS_REMOVED',async()=>{
      enableCrm(); await success({attribution:{...campaign,landingPage:'javascript:alert(1)',referrer:'https://user:pass@example.invalid/'}});
      const stored=(await row()).attribution; assert.equal(stored.landingPage,''); assert.equal(stored.referrer,''); assert.equal(stored.utmSource,'facebook');
      const fields=crmWrites().find(c=>c.method==='crm.item.add').payload.fields; assert.ok(!(D+'SOURCE_URL' in fields));
    });
    await test('ATTRIBUTION_INVALID_JSONB_TEXT_IGNORED',async()=>{
      await success({attribution:{...campaign,utmCampaign:'bad'+String.fromCharCode(0)}});
      assert.equal((await row()).attribution,null); sends('internal','customer');
    });
    await test('ATTRIBUTION_WITHOUT_CAMPAIGN_IGNORED',async()=>{
      await success({attribution:{landingPage:campaign.landingPage,referrer:campaign.referrer,utmSource:'',utmMedium:'',utmCampaign:'',utmContent:'',utmTerm:'',fbclid:''}});
      assert.equal((await row()).attribution,null); sends('internal','customer');
    });
    console.log('=== CONTACT ENDPOINT TESTS PASS ===');
    console.log('TOTAL PASSED:', passed);
  } finally { await db.close(); console.log('TEMPORARY_DATABASE_CLOSED'); }
}
main().catch(error => { console.error('TEST_FAILED', error.stack || error.message); process.exitCode = 1; });
