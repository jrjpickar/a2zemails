// Runs the real Inbox server code against the real Estimating Desk functions.
// Only the outside world is fake: IONOS, GHL, Make, file storage and Netlify Blobs. Nothing leaves this computer.
// Run with scripts/test-integrations.sh, or: A2Z_DESK_DIR=/path/to/desk node --test test/integration/inbox-desk.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import path from 'node:path';
import {createHostedHandler} from '../../netlify/functions/ionos.mjs';
import {createMailFeedHandler} from '../../netlify/functions/mail-feed.mjs';
import {createCampaignSchedule} from '../../netlify/functions/campaign-worker-scheduled.mjs';
import {createCampaignWorker} from '../../netlify/functions/campaign-worker-background.mjs';
import {mailboxPreferences} from '../../server/mail-preferences.mjs';
import {bookManualLead} from '../../server/bid-import.mjs';
import {leadFileJobs} from '../../server/lead-file-jobs.mjs';
import {leadFileLinks} from '../../server/lead-file-links.mjs';
import {createIonosMailbox} from '../../server/ionos.mjs';
import {createFollowUpStore} from '../../server/follow-ups/store.mjs';
import {runFollowUpWorker} from '../../server/follow-ups/worker.mjs';
import {createProposalFollowUpTemplates} from '../../server/proposal-follow-up-templates.mjs';
import {engine,openDatabase} from '../campaign-fixture.mjs';
import {applyMigration} from '../migrations.mjs';

const deskDir=process.env.A2Z_DESK_DIR;
assert.ok(deskDir,'Set A2Z_DESK_DIR to the Estimating Desk folder.');
const desk=createRequire(path.resolve(deskDir,'package.json'));
process.chdir(deskDir); // The Desk loads its PDF fonts from the working folder, as on Netlify.
const rep='rep@example.test',LOC='QUcu2PEAxPV1sQm1GQCq',MAIN='d5Ix1SlN3YpZ5gQewZUo';
const secret='fixture-bridge-secret-'.repeat(2),draftToken='fixture-draft-token-'.repeat(2);
for (const key of Object.keys(process.env)) if (/^(MAKE_|GHL_|BLOBS_|MCP_|CORE_|USE_CORE)/.test(key)) delete process.env[key];
Object.assign(process.env,{SESSION_SECRET:'fixture-desk-session',GHL_PIT_TOKEN:'fixture',ESTIMATING_DESK_IMPORT_SECRET:secret,MCP_MAIL_DRAFT_TOKEN:draftToken,
 MAKE_JOB_LIFECYCLE_WEBHOOK_URL:'https://hook.us2.make.com/fixture-booking'});
desk('./tests/_memblobs.cjs');
const {writeAccess,signSession}=desk('./netlify/lib/auth');
const {dueDateStore,listRecords}=desk('./netlify/lib/due-dates');
const {_resetCache}=desk('./netlify/lib/lead-duplicates');
await writeAccess({},[{email:rep,name:'Sample Rep',userId:'fixture-rep'}]);

const env={A2Z_MODE:'live',SESSION_SECRET:'fixture-session-key-only-000000000000000000',IONOS_ALLOWED_MAILBOXES:rep,URL:'https://inbox.example',
 MCP_MAIL_DRAFT_TOKEN:draftToken,MCP_IONOS_EMAIL:rep,MCP_IONOS_PASSWORD:'test',ESTIMATING_DESK_URL:'https://desk.example',ESTIMATING_DESK_IMPORT_SECRET:secret,
 GHL_CONTACTS_PIT_TOKEN:'pit-fixture',GHL_CONTACTS_LOCATION_ID:LOC,
 B2_KEY_ID:'k',B2_APPLICATION_KEY:'secret',B2_BUCKET:'fixture',B2_ENDPOINT:'https://s3.us-west-004.backblazeb2.com'};
const stage=name=>'m-'+name;
const stages=['New Lead','Proposal In Progress','Generate Proposal','Proposal Sent','In Negotiation'].map(name=>({id:stage(name),name}));

function blobStore() {
 const rows=new Map();let version=0;
 return {
  async get(key) {return rows.get(key)?.data??null;},
  async getMetadata(key) {return rows.get(key)||null;},
  async getWithMetadata(key) {return rows.get(key)||null;},
  async list({prefix=''}={}) {return {blobs:[...rows.keys()].filter(key=>key.startsWith(prefix)).map(key=>({key}))};},
  async setJSON(key,data,{metadata,onlyIfNew,onlyIfMatch}={}) {if ((onlyIfNew&&rows.has(key))||(onlyIfMatch&&rows.get(key)?.etag!==onlyIfMatch)) return {modified:false};const etag=String(++version);rows.set(key,{data,metadata,etag});return {modified:true,etag};},
  async delete(key) {rows.delete(key);},
 };
}
async function setup(t,{opportunities=[],inboxEnv={},followUpStore}={}) {
 const settings={...env,...inboxEnv},ghl=new Map(opportunities.map(row=>[row.id,row]));
 const moves=[],makes=[],mails=[],deskCalls=[],unexpected=[],objects=new Map();
 _resetCache();
 const preferenceStore=blobStore(),bookings=blobStore();
 const preferences=address=>mailboxPreferences(address,preferenceStore);
 const feed=createMailFeedHandler(settings,{preferences,makeMailbox:()=>assert.fail('no IMAP'),directoryFactory:()=>({access:async()=>({allowed:true})})});
 // The network as the Desk sees it.
 t.mock.method(globalThis,'fetch',async(input,options={})=>{
  const url=String(input);
  if (url==='https://a2zemails.netlify.app/api/mcp/mail/proposal-draft') return feed(new Request(url,{method:options.method,headers:options.headers,body:options.body}));
  if (url.startsWith('https://hook.us2.make.com/')) {makes.push(JSON.parse(options.body));return new Response('Accepted');}
  if (!url.startsWith('https://services.leadconnectorhq.com/')) {unexpected.push(url);return new Response('{}',{status:599});}
  if (url.includes('/opportunities/pipelines')) return Response.json({pipelines:[{id:MAIN,name:'Jobs',stages}]});
  if (url.includes('/opportunities/search')) return Response.json({opportunities:[...ghl.values()],meta:{}});
  const id=url.match(/\/opportunities\/([\w-]+)$/)?.[1];
  if (id&&options.method==='PUT') {const body=JSON.parse(options.body);moves.push([id,body.pipelineStageId]);Object.assign(ghl.get(id),body);return Response.json({opportunity:ghl.get(id)});}
  if (id) return ghl.has(id)?Response.json({opportunity:ghl.get(id)}):Response.json({},{status:404});
  if (url.endsWith('/contacts/')&&options.method==='POST') return Response.json({contact:{id:'fixture-contact'}});
  if (url.includes('/contacts/')) {
   const contact=[...ghl.values()].map(row=>row.contact).find(row=>url.endsWith('/'+row.id));
   return Response.json(contact?{contact}:{contacts:[]});
  }
  if (url.includes('/users/')) return Response.json({users:[]});
  return Response.json({});
 });
 // The Inbox's calls to the Desk run the Desk's own function.
 const toDesk=async(url,options)=>{
  const target=new URL(url),name=target.pathname.split('/').pop();
  assert.equal(target.origin,'https://desk.example');
  assert.match(name,/^inbox-[a-z-]+$/);
  const result=await desk('./netlify/functions/'+name).handler({httpMethod:options.method,headers:options.headers,body:options.body});
  deskCalls.push([name,result.statusCode]);
  return new Response(result.body,{status:result.statusCode});
 };
 const client={async send(command) {
  const {Key,Body,ContentDisposition}=command.input;
  if (command.constructor.name==='PutObjectCommand') {objects.set(Key,{Body:Buffer.from(Body),ContentDisposition});return {};}
  if (!objects.has(Key)) throw Object.assign(new Error('missing'),{name:'NotFound',$metadata:{httpStatusCode:404}});
  return {ContentDisposition:objects.get(Key).ContentDisposition,ContentLength:objects.get(Key).Body.length};
 }};
 class Imap {on(){} async connect(){} close(){}}
 const directory={access:async()=>({allowed:true,role:'user',name:'Sample Rep'}),credential:async()=>followUpStore?'fixture-only':null};
 const templates=createProposalFollowUpTemplates({store:blobStore()});
 const copies=[];
 class MailImap extends Imap {
  async list() {return [{path:'INBOX',specialUse:'\\Inbox'},{path:'Sent',specialUse:'\\Sent'}];}
  async append(_path,raw) {copies.push(raw);return true;}
  async getMailboxLock(path) {this.path=path;this.mailbox={uidValidity:1};return {release(){}};}
  async search() {return [];}
 }
 const makeMailbox=config=>createIonosMailbox(config,{Imap:MailImap,transport:()=>({async sendMail(mail){
  mails.push(mail);return {messageId:mail.messageId,accepted:mail.to,rejected:[]};
 }})});
 const jobStore=blobStore();
 const deps={Imap,preferencesFactory:preferences,leadFileJobsFactory:(email,id)=>leadFileJobs(email,id,jobStore),
  uploadsFactory:()=>({clean:async()=>{}}),directoryFactory:()=>directory,
  adminFactory:()=>({record:async()=>{},keywords:async()=>[]}),labelsFactory:()=>({}),notesFactory:()=>({}),deliveriesFactory:()=>({}),
  bookLead:input=>bookManualLead({...input,store:bookings}),
  leadFilesFactory:()=>leadFileLinks(settings,{client,sign:async(_client,command)=>'https://storage.example/'+command.input.Key}),
  mailboxFactory:()=>({send:async mail=>{mails.push(mail);return {messageId:'<x>',accepted:[mail.to],rejected:[],sentSaved:true};},
   streamAttachment:async(_id,part,_limit,consume)=>consume({name:part==='1'?'Specs.zip':'Plans '+part+'.pdf',content:[Buffer.from('file '+part)]})})};
 if (followUpStore) Object.assign(deps,{mailboxFactory:makeMailbox,followUpStoreFactory:()=>followUpStore,followUpValidator:input=>templates.validate(input)});
 const worker=createHostedHandler(settings,{...deps,leadFileWorker:true});
 const handler=createHostedHandler(settings,{...deps,async fetcher(url,options){
  if (new URL(url).origin!=='https://inbox.example') return toDesk(url,options);
  assert.equal((await worker(new Request(url,options))).status,200);
  return new Response(null,{status:202});
 }});
 const call=async(action,body,token,method='POST')=>{
  const response=await handler(new Request('https://inbox.example/.netlify/functions/ionos?action='+action,{method,
   headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},...(method==='POST'?{body:JSON.stringify(body)}:{})}));
  return {status:response.status,data:await response.json()};
 };
 const {data:{token}}=await call('login',{email:rep,password:'x'});
 assert.ok(token);
 return {ghl,moves,makes,mails,deskCalls,objects,unexpected,handler,settings,directory,makeMailbox,toDesk,copies,
  post:(action,body)=>call(action,body,token),get:action=>call(action,null,token,'GET')};
}
const opportunity=(id,name,stageName,extra={})=>({id,name,pipelineId:MAIN,pipelineStageId:stage(stageName),status:'open',
 contact:{id:'contact-'+id,name:'Pat Parent',companyName:'Parent GC',phone:'+17145550100'},...extra});
const lead=extra=>({projectName:'Fixture Project',address:'123 Fixture Street, Irvine, CA 92618',companyName:'Fixture GC',dueDate:new Date(Date.now()+10*86400000).toISOString().slice(0,10),
 firstName:'Pat',lastName:'Fixture',email:'pm@example.test',phone:'212-555-1234',contactType:'General Contractor',temperature:'Warm',planhubLink:'',photosLink:'',
 assignedUserEmail:rep,multipleGcs:false,other_gcs:[],...extra});
async function draftFromDesk(draftId,opportunityId) {
 const {handler}=desk('./netlify/functions/proposal-pdf');
 return handler({httpMethod:'POST',headers:{'x-a2z-session':signSession({id:'fixture-rep',name:'Sample Rep',email:rep})},
  body:JSON.stringify({id:opportunityId,opportunity_name:'42 Main St',customData:{job_address:'42 Main St'},
   emailDraft:{id:draftId,to:'gc@example.test',subject:'Proposal',body:'Hello'}})});
}
const draftId='1269fce3-ae54-4d08-bd4c-618f4828ea13';
const send=(app,extra)=>app.post('send',{id:'out-'+draftId,to:'gc@example.test',subject:'Proposal',body:'Hello',savedDraft:true,...extra});

test('Desk draft -> Inbox send -> the job is at Proposal Sent in GHL, once',async t=>{
 const app=await setup(t,{opportunities:[opportunity('opp1','42 Main St','Generate Proposal'),opportunity('opp2','9 Oak Ave','Generate Proposal')]});
 const drafted=await draftFromDesk(draftId,'opp1');
 assert.equal(drafted.statusCode,201,drafted.body);
 assert.deepEqual(app.moves,[],'drafting alone moves nothing');
 const sent=await send(app);
 assert.equal(sent.status,200,JSON.stringify(sent.data));
 assert.deepEqual(sent.data.desk,{status:'moved'});
 assert.equal(app.mails.length,1);
 assert.deepEqual(app.moves,[['opp1',stage('Proposal Sent')]],'only the emailed job moves');
 assert.deepEqual(app.unexpected,[]);
});

test('Desk Draft Email opt-in schedules just the approved text and sends it from the original thread', {skip:!engine}, async t=>{
 const pool=await openDatabase();
 await applyMigration(pool,'009_proposal_follow_ups.sql');
 await applyMigration(pool,'010_proposal_original_send_guard.sql');
 const store=createFollowUpStore({},pool);
 const opp=opportunity('opp1','42 Main St','Generate Proposal',{locationId:LOC,contactId:'contact-opp1',
  contact:{id:'contact-opp1',locationId:LOC,email:'gc@example.test',firstName:'Pat'}});
 const app=await setup(t,{opportunities:[opp],inboxEnv:{PROPOSAL_FOLLOW_UPS_ENABLED:'true'},followUpStore:store});
 const drafted=await draftFromDesk(draftId,opp.id);
 assert.equal(drafted.statusCode,201,drafted.body);
 const draft=(await app.get('draft&id='+draftId)).data;
 assert.equal(draft.proposal.gcEmail,'gc@example.test');
 assert.notEqual(draft.followUps?.enabled,true);
 const followUps={enabled:true,steps:[
  {templateId:'first-follow-up',templateVersion:1,body:'Pat, did our proposal come through?',businessDays:3,time:'09:00'},
  {templateId:'second-follow-up',templateVersion:1,body:'Is this still in review?',businessDays:7,time:'09:00'},
 ]};
 const saved=await app.post('draft',{...draft,followUps});
 assert.equal(saved.status,200,JSON.stringify(saved.data));
 assert.deepEqual((await app.get('draft&id='+draftId)).data.followUps,followUps);
 const original=await send(app,{followUps,attachments:draft.attachments});
 assert.equal(original.status,200,JSON.stringify(original.data));
 assert.equal(original.data.followUps.status,'enrolled');
 const replay=await send(app,{savedDraft:false,followUps:{enabled:false,steps:[]}});
 assert.equal(replay.status,409,JSON.stringify(replay.data));
 const [schedule]=await store.list(rep);
 assert.equal(schedule.steps[0].body,followUps.steps[0].body);
 assert.equal(app.mails.length,1);
 const options={store,directory:app.directory,makeMailbox:app.makeMailbox,fetcher:app.toDesk,now:()=>Date.parse(schedule.steps[0].dueAt)};
 let result;
 const cronEnv={...app.settings,MAIL_INDEX_DATABASE_URL:'postgresql://local-fixture.invalid',BID_DRY_RUN_TOKEN:'fixture-scheduler-'.repeat(3)};
 const run=createCampaignWorker(cronEnv,{run:async()=>{},directoryFactory:()=>app.directory,
  runFollowUps:async env=>{result=await runFollowUpWorker(env,options);}});
 const tick=createCampaignSchedule(cronEnv,{fetcher:(url,request)=>run(new Request(url,request))});
 assert.equal((await tick()).status,202);
 assert.equal(result.sent,1,JSON.stringify(result));
 assert.equal(app.mails.length,2);
 assert.equal(app.mails[1].from,rep);
 assert.deepEqual(app.mails[1].to,['gc@example.test']);
 assert.equal(app.mails[1].inReplyTo,original.data.messageId);
 assert.equal(app.mails[1].text,followUps.steps[0].body);
 assert.equal(app.copies.length,2);
 assert.equal((await runFollowUpWorker(app.settings,options)).sent,0);
});

test('a job past Proposal Sent is not pulled back',async t=>{
 const app=await setup(t,{opportunities:[opportunity('opp1','42 Main St','In Negotiation')]});
 assert.equal((await draftFromDesk(draftId,'opp1')).statusCode,201);
 assert.deepEqual((await send(app)).data.desk,{status:'unchanged'});
 assert.deepEqual(app.moves,[]);
});

test('different bridge secrets cannot create a verified Desk proposal draft',async t=>{
 const app=await setup(t,{opportunities:[opportunity('opp1','42 Main St','Generate Proposal')],inboxEnv:{ESTIMATING_DESK_IMPORT_SECRET:'x'.repeat(40)}});
 const drafted=await draftFromDesk(draftId,'opp1');
 assert.equal(drafted.statusCode,503);
 assert.match(drafted.body,/authenticate this proposal draft/);
 assert.equal((await app.get('draft&id='+draftId)).status,404);
 assert.deepEqual(app.mails,[]);
});

test('rotating the bridge secret after draft creation reports a failed stage move after SMTP acceptance',async t=>{
 const app=await setup(t,{opportunities:[opportunity('opp1','42 Main St','Generate Proposal')]});
 assert.equal((await draftFromDesk(draftId,'opp1')).statusCode,201);
 process.env.ESTIMATING_DESK_IMPORT_SECRET='x'.repeat(40);
 try {
  const sent=await send(app);
  assert.equal(sent.status,200);assert.equal(sent.data.desk.status,'failed');
  assert.equal(app.mails.length,1);assert.deepEqual(app.moves,[]);
  assert.deepEqual(app.deskCalls,[['inbox-proposal-sent',401]]);
 } finally { process.env.ESTIMATING_DESK_IMPORT_SECRET=secret; }
});

test('Create New Lead: options, ten shared file links and booking reach the Desk',async t=>{
 const app=await setup(t);
 const options=await app.get('lead-options');
 assert.equal(options.status,200,JSON.stringify(options.data));assert.equal(options.data.self.email,rep);
 const urls=[];
 for (const part of Array.from({length:10},(_,index)=>String(index+1))) {
  const made=await app.post('lead-file-create',{id:'INBOX:1:2',part});
  assert.equal(made.status,202,JSON.stringify(made.data));
  const linked=await app.post('lead-file-status',{id:made.data.id});
  assert.equal(linked.status,200,JSON.stringify(linked.data));urls.push(linked.data.url);
 }
 const shared=urls[0]+urls.slice(1).map(url=>','+url.split('id=')[1]).join('');
 const page=await app.handler(new Request(shared));
 assert.equal(page.status,200,'the link opens signed out');
 const html=await page.text();assert.match(html,/Specs\.zip/);assert.equal(html.match(/<li>/g).length,10);
 const booked=await app.post('lead-create',lead({planhubLink:shared,multipleGcs:true,other_gcs:[{companyName:'Second GC',phone:'212-555-2345'}]}));
 assert.equal(booked.status,202,JSON.stringify(booked.data));
 assert.equal(app.makes.length,1);
 const record=(await listRecords(dueDateStore({}))).find(row=>row.jobAddress?.startsWith('123 Fixture Street'));
 assert.ok(record,'the Desk saved the booking');
 assert.equal(record.otherGcs.length,1);
 assert.ok(JSON.stringify([record,app.makes[0]]).includes(shared),'the whole ten-file link reaches the Desk');
 assert.equal((await app.post('lead-create',lead({planhubLink:shared}))).status,409,'a second click cannot book twice');
 assert.deepEqual(app.unexpected,[]);
});

test('Create New Lead: the Desk stops a duplicate until the user confirms',async t=>{
 const app=await setup(t,{opportunities:[opportunity('opp9','77 Solo Road','New Lead')]});
 const same=lead({address:'77 Solo Road',companyName:'Parent GC',projectName:'Solo'});
 const found=await app.post('lead-duplicates',{address:same.address,companyName:same.companyName,projectName:''});
 assert.equal(found.status,200,JSON.stringify(found.data));
 assert.ok(found.data.matches.some(match=>match.id==='opp9'&&match.reason==='same_address_company'));
 const stopped=await app.post('lead-create',same);
 assert.equal(stopped.status,409);assert.equal(stopped.data.reason,'possible_duplicate');assert.equal(app.makes.length,0);
 const confirmed=await app.post('lead-create',{...same,allowDuplicate:true});
 assert.equal(confirmed.status,202,JSON.stringify(confirmed.data));assert.equal(app.makes.length,1);
});

test('Add as another GC lands on the chosen Desk job',async t=>{
 const app=await setup(t,{opportunities:[opportunity('opp7','500 Link Lane','New Lead')]});
 const {address:_a,projectName:_p,dueDate:_d,planhubLink:_l,photosLink:_f,assignedUserEmail:_u,...gc}=lead({companyName:'Linked GC',phone:'212-555-7777'});
 const linked=await app.post('lead-create',{...gc,linkToOpportunityId:'opp7',multipleGcs:true,other_gcs:[]});
 assert.equal(linked.status,202,JSON.stringify(linked.data));
 const record=(await listRecords(dueDateStore({}))).find(row=>row.opportunityId==='opp7');
 assert.deepEqual(record?.otherGcs.map(row=>row.companyName),['Linked GC']);
});
