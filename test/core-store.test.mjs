import test from 'node:test';
import assert from 'node:assert/strict';
import {bidRow,bidSourceId,coreEnabled,coreSql,messageRow,messageRows,writeBookedBid,writeQualifiedBids} from '../server/core-store.mjs';
import {contactsConfig,mailboxTemperatures,searchContacts,temperatureConfig} from '../server/ghl-contacts.mjs';
import {readDesk} from '../server/bid-leads.mjs';
import {bidPreview} from '../server/bid-import.mjs';
import {runScheduledSort} from '../server/ai-sort.mjs';

// Fake postgres.js tagged template: records each query and answers from the first matching handler.
function fakeSql(handlers=[]) {
 const calls=[];
 const sql=async(strings,...values)=>{
  const text=strings.join('$?').replace(/\s+/g,' ').trim();
  calls.push({text,values});
  const handler=handlers.find(([pattern])=>pattern.test(text));
  if (!handler) throw new Error('unexpected query: '+text);
  return handler[1](values,text);
 };
 sql.calls=calls;
 return sql;
}
const noFetch=async url=>{throw new Error('unexpected outside call: '+url);};
const quiet={warn(){}};

test('flag is off unless USE_CORE_STORAGE is exactly true, and flag-off config is unchanged', () => {
 const env={GHL_CONTACTS_PIT_TOKEN:'fixture-token',GHL_LOCATION_IDS:'loc'};
 assert.equal(coreEnabled(env),false);
 assert.equal(coreEnabled({...env,USE_CORE_STORAGE:'1'}),false);
 assert.equal(coreSql(env),null);
 assert.deepEqual(contactsConfig(env),{token:'fixture-token',locationId:'loc'});
 const missing=coreSql({USE_CORE_STORAGE:'true'});
 assert.throws(()=>missing`select 1`,/CORE_DB_URL is not set/);
 const config=contactsConfig({...env,USE_CORE_STORAGE:'true',CORE_DB_URL:'postgres://app_inbox:placeholder@127.0.0.1:6543/postgres'});
 assert.equal(typeof config.sql,'function');
 assert.equal(config.sql,coreSql({USE_CORE_STORAGE:'true',CORE_DB_URL:'postgres://app_inbox:placeholder@127.0.0.1:6543/postgres'}),'one lazy client per URL');
});

test('flag on: recipient search reads core.contacts with ilike, selected columns and a limit, same response shape', async () => {
 const sql=fakeSql([[/from core\.contacts/,()=>[
  {source_id:'c1',first_name:'Pat',last_name:'Lee',name:'Pat Lee',email:'pat@example.com'},
  {source_id:'c2',first_name:null,last_name:null,name:'Pat Duplicate',email:'PAT@example.com'},
  {source_id:'c3',first_name:null,last_name:null,name:'Bad',email:'not-an-address'},
  {source_id:'c4',first_name:null,last_name:null,name:'Ops Desk',email:'ops@example.com'},
 ]]]);
 const matches=await searchContacts({token:'t',locationId:'loc',sql},'50%_Pat',noFetch);
 assert.deepEqual(matches,[{name:'Pat Lee',address:'pat@example.com',source:'HighLevel'},{name:'Ops Desk',address:'ops@example.com',source:'HighLevel'}]);
 const [{text,values}]=sql.calls;
 assert.match(text,/^select source_id, first_name, last_name, name, email from core\.contacts/);
 assert.match(text,/name ilike \$\? or email ilike \$\? or company_name ilike \$\?/);
 assert.match(text,/deleted_at is null/);
 assert.match(text,/limit \$\?$/);
 assert.doesNotMatch(text,/select \*/);
 assert.deepEqual(values,['%50\\%\\_Pat%','%50\\%\\_Pat%','%50\\%\\_Pat%',12]);
 assert.deepEqual(await searchContacts({token:'t',locationId:'loc',sql},'P',noFetch),[],'short queries do not query');
 assert.equal(sql.calls.length,1);
});

test('flag on: core errors surface instead of falling back to HighLevel', async () => {
 const sql=fakeSql([[/core\.contacts/,()=>{throw new Error('pooler down');}]]);
 await assert.rejects(searchContacts({token:'t',locationId:'loc',sql},'Pat',noFetch),/pooler down/);
 const mail={mail:[{id:'1',folder:'Inbox',from:'a@b.example',name:'A B'}]};
 const result=await mailboxTemperatures(mail,{token:'t',locationId:'loc',fieldId:'temp',sql},noFetch);
 assert.equal(result.temperatureUnavailable,true);
});

test('flag on: temperatures come from core.contacts by email, then by exact full name', async () => {
 const env={GHL_CONTACTS_PIT_TOKEN:'t',GHL_LOCATION_IDS:'loc',GHL_TEMPERATURE_FIELD_ID:'temp'};
 const sql=fakeSql([
  [/email = any/,([fieldId,emails])=>{
   assert.equal(fieldId,'temp');
   assert.deepEqual(emails,['hot@gc.example','alias@gc.example','none@gc.example']);
   return [{source_id:'c1',name:'Hot Person',email:'hot@gc.example',temperature_value:'Hot'}];
  }],
  [/regexp_replace/,([,names])=>{
   assert.deepEqual(names,['warm person']);
   return [{source_id:'c2',name:'Warm  Person',email:'warm@gc.example',temperature_value:'warm'}];
  }],
 ]);
 const config={...temperatureConfig(env),sql};
 const mail={mail:[
  {id:'1',folder:'Inbox',from:'hot@gc.example',name:'Hot Person'},
  {id:'2',folder:'Inbox',from:'alias@gc.example',name:'Warm Person'},
  {id:'3',folder:'Inbox',from:'none@gc.example',name:'none@gc.example'},
  {id:'4',folder:'Sent',from:'hot@gc.example',name:'Hot Person'},
 ]};
 const result=await mailboxTemperatures(mail,config,noFetch);
 assert.deepEqual(result.mail.map(row=>row.temperature||null),['hot','warm',null,null]);
 assert.equal(result.temperatureFolders,true);
 assert.equal(sql.calls.length,2);
 assert.match(sql.calls[0].text,/limit \$\?$/);
});

const deskRows=[
 {source_id:'o1',name:'100 Main Street Suite 2',address:null,assigned_to_source_id:'user',project_name:'Main remodel',company:'Alpha Builders LLC'},
 {source_id:'o2',name:'Kitchen',address:'22 Oak Ave, Irvine',assigned_to_source_id:null,project_name:null,company:'Beta Construction'},
];

test('flag on: bid dedupe reads core pipelines and jobs filtered in SQL; no HighLevel reads when the field id is set', async () => {
 const sql=fakeSql([
  [/from core\.pipelines/,()=>[{source_id:'a'},{source_id:'b'}]],
  [/from core\.jobs/,([projectNameId,pipelineIds,limit])=>{
   assert.equal(projectNameId,'project');
   assert.deepEqual(pipelineIds,['a','b']);
   assert.equal(limit,20000);
   return deskRows;
  }],
 ]);
 const snapshot=await readDesk({token:'t',locationId:'loc',projectNameId:'project',sql},noFetch);
 assert.equal(snapshot.pipelineCount,2);
 assert.deepEqual(snapshot.records,[{project:'100 main st',gc:'alpha',owner:'user'},{project:'22 oak ave',gc:'beta',owner:null}]);
 const jobs=sql.calls[1].text;
 assert.match(jobs,/j\.pipeline_source_id = any\(\$\?::text\[\]\)/);
 assert.match(jobs,/j\.deleted_at is null/);
 assert.match(jobs,/j\.status is distinct from 'deleted'/);
 assert.match(jobs,/left join core\.contacts c/);
 assert.doesNotMatch(jobs,/select \*/);
});

test('flag on: only the custom-field definition read stays on HighLevel; core failures are reported', async () => {
 const urls=[];
 const fetcher=async url=>{urls.push(new URL(url).pathname);return Response.json({customFields:[{id:'pn',fieldKey:'opportunity.project_name'}]});};
 const sql=fakeSql([[/core\.pipelines/,()=>[{source_id:'a'}]],[/core\.jobs/,([id])=>{assert.equal(id,'pn');return [];}]]);
 assert.deepEqual(await readDesk({token:'t',locationId:'loc',sql},fetcher),{records:[],pipelineCount:1});
 assert.deepEqual(urls,['/locations/loc/customFields']);
 const empty=fakeSql([[/core\.pipelines/,()=>[]]]);
 await assert.rejects(readDesk({token:'t',locationId:'loc',projectNameId:'p',sql:empty},noFetch),/highlevel_invalid_pipelines/);
 const down=fakeSql([[/core\.pipelines/,()=>{throw new Error('timeout');}]]);
 const warn=console.warn;console.warn=()=>{};
 try { await assert.rejects(readDesk({token:'t',locationId:'loc',projectNameId:'p',sql:down},noFetch),/bid_lead_core_unavailable/); }
 finally { console.warn=warn; }
});

const longBody='Line one of the body.\n\n'+'x'.repeat(600)+' SECRET-TAIL-TEXT '+'y'.repeat(5000);
const sampleMail=[
 {id:'INBOX:77:5',folder:'Inbox',from:'pm@gc.example',to:'Jesse@A2Z.example, ops@a2z.example',cc:'Est@a2z.example',bcc:'',
  subject:'S'.repeat(1200),body:longBody,html:'<p>never</p>',date:'2026-12-01T17:00:00.000Z',thread:'<abc@gc.example>',
  attachments:[{name:'plans.pdf',part:'2'}],files:['plans.pdf'],category:'Bid Invitations'},
 {id:'Sent:9:3',folder:'Sent',from:'jesse@a2z.example',to:'pm@gc.example',cc:'',bcc:'hidden@a2z.example',subject:'Re: bid',body:'Thanks',date:'2026-12-01T18:00:00.000Z',attachments:[],files:[]},
 {id:'Archive:4:8',folder:'Archive',from:'Jesse@a2z.example',to:'x@y.example',subject:'',body:'',date:'2026-11-30T10:00:00.000Z'},
 {id:'Drafts:2:1',folder:'Drafts',from:'jesse@a2z.example',to:'x@y.example',subject:'draft',body:'unsent',date:'2026-12-01T10:00:00.000Z'},
 {id:'Spam:2:1',folder:'Spam',from:'spam@x.example',to:'jesse@a2z.example',subject:'win',body:'spam',date:'2026-12-01T10:00:00.000Z'},
];

test('message metadata mapping truncates, sets direction, and never carries bodies or attachments', () => {
 const rows=messageRows('Jesse@A2Z.example',sampleMail);
 assert.deepEqual(rows.map(row=>row.source_id),['jesse@a2z.example:INBOX:77:5','jesse@a2z.example:Sent:9:3','jesse@a2z.example:Archive:4:8']);
 const [inbound,sent,archived]=rows;
 assert.deepEqual(Object.keys(inbound).sort(),['channel','direction','from_address','has_attachments','mailbox','sent_at','snippet','source','source_id','subject','thread_id','to_addresses']);
 assert.equal(inbound.source,'ionos');
 assert.equal(inbound.channel,'email');
 assert.equal(inbound.direction,'inbound');
 assert.equal(inbound.mailbox,'jesse@a2z.example');
 assert.equal(inbound.from_address,'pm@gc.example');
 assert.deepEqual(inbound.to_addresses,['jesse@a2z.example','ops@a2z.example','est@a2z.example']);
 assert.equal(inbound.subject.length,1000);
 assert.equal(inbound.snippet.length,500);
 assert.ok(inbound.snippet.startsWith('Line one of the body. xxx'));
 assert.equal(inbound.has_attachments,true);
 assert.equal(inbound.sent_at,'2026-12-01T17:00:00.000Z');
 assert.equal(inbound.thread_id,'<abc@gc.example>');
 const json=JSON.stringify(rows);
 for (const forbidden of ['SECRET-TAIL-TEXT','<p>never','plans.pdf','hidden@a2z.example','"body"','"html"','unsent']) assert.ok(!json.includes(forbidden),forbidden);
 assert.equal(sent.direction,'outbound');
 assert.equal(sent.has_attachments,false);
 assert.equal(archived.direction,'outbound','sender is the mailbox owner');
 assert.equal(archived.subject,null);
 assert.equal(archived.snippet,null);
});

test('message snippets cut by code point and strip characters jsonb rejects', () => {
 const row=messageRow('a@b.example',{id:'INBOX:1:1',folder:'Inbox',from:'c@d.example',subject:'\u0000Hi \ud800',body:'a'.repeat(499)+'😀😀',date:'bad'});
 assert.equal(Array.from(row.snippet).length,500);
 assert.ok(row.snippet.endsWith('😀'));
 assert.equal(row.subject,'Hi �');
 assert.equal(row.sent_at,null);
 assert.doesNotThrow(()=>JSON.parse(JSON.stringify(row)));
});

function sortFixtures() {
 const directory={async list(){return [{email:'jesse@a2z.example',status:'active'}];},async credential(){return 'pw';}};
 const labels={async load(){return new Map();},async save(_email,fresh){return fresh.size;},async lastRun(){},async saveRun(){}};
 const notes={async settings(){return {enabled:false};}};
 const makeMailbox=()=>({mail:async()=>({mail:sampleMail,aiLabels:{}})});
 return {directory,admin:{keywords:async()=>[]},labels,notes,makeMailbox};
}
const sortEnv={CLOUDFLARE_ACCOUNT_ID:'d'.repeat(32),CLOUDFLARE_API_TOKEN:'k'};

test('scheduled sort upserts metadata of the already-fetched mail through core.upsert_records', async () => {
 const sql=fakeSql([[/core\.upsert_records/,([table,payload])=>{
  assert.equal(table,'messages');
  const rows=JSON.parse(payload);
  assert.equal(rows.length,3);
  assert.ok(rows.every(row=>row.source==='ionos'&&!('body' in row)));
  return [{result:{received:3,inserted:3,updated:0,unchanged:0}}];
 }]]);
 const summary=await runScheduledSort(sortEnv,{...sortFixtures(),core:sql});
 assert.equal(summary.results[0].status,'ok');
 assert.deepEqual(summary.results[0].core,{received:3,inserted:3,updated:0,unchanged:0,failed:0});
 assert.match(sql.calls[0].text,/^select core\.upsert_records\(\$\?, \$\?::text::jsonb\) as result$/);
});

test('a core failure during the sort is dead-lettered and the sort still succeeds', async () => {
 const sql=fakeSql([
  [/core\.upsert_records/,()=>{throw new Error('connection refused');}],
  [/core\.dead_letter/,([entity,sourceId,payload,error])=>{
   assert.equal(entity,'messages');
   assert.equal(sourceId,'jesse@a2z.example:INBOX:77:5');
   assert.equal(JSON.parse(payload).source_ids.length,3);
   assert.match(error,/connection refused/);
   return [];
  }],
 ]);
 const warn=console.warn;console.warn=()=>{};
 try {
  const summary=await runScheduledSort(sortEnv,{...sortFixtures(),core:sql});
  assert.equal(summary.results[0].status,'ok');
  assert.equal(summary.results[0].core.failed,3);
  assert.match(sql.calls[1].text,/core\.dead_letter\('inbox'/);
 } finally { console.warn=warn; }
 const flagOff=await runScheduledSort(sortEnv,{...sortFixtures()});
 assert.equal('core' in flagOff.results[0],false,'flag off writes nothing to core');
});

const qualifiedEntry={
 status:'qualified',project:'100 main st',gc:'alpha',distance:12.34,multipleGcsBidding:true,sourceMessageId:'INBOX:77:5',
 lead:{project_name:'Main Remodel',street:'100 Main St',city:'Irvine',state:'CA',zip:'92618',gc_company:'Alpha Builders',
  email:'PM@GC.example',first_name:'Pat',last_name:'Lee',phone:'7145551234',due_date:'2026-12-20',
  planhub_link:'https://planhub.com/p/1',photos_link:null,lead_type:'commercial_ti',contact_type:'general_contractor',size_sf:900},
};

test('qualified bid leads map to core.bids with the same id the app uses for booking', async () => {
 assert.equal(bidSourceId(qualifiedEntry),bidPreview(qualifiedEntry).id);
 const row=bidRow(qualifiedEntry,{status:'new',mailbox:'Jesse@a2z.example'});
 assert.deepEqual({...row,details:undefined},{
  source:'inbox',source_id:bidPreview(qualifiedEntry).id,status:'new',project_name:'Main Remodel',company_name:'Alpha Builders',
  contact_email:'pm@gc.example',address:'100 Main St, Irvine, CA 92618',due_at:'2026-12-20',plan_url:'https://planhub.com/p/1',details:undefined,
 });
 assert.equal(row.details.mailbox,'jesse@a2z.example');
 assert.equal(row.details.source_message_id,'INBOX:77:5');
 const written=[];
 const sql=fakeSql([
  [/from core\.bids/,([ids])=>{assert.equal(ids.length,1);return [];}],
  [/core\.upsert_records/,([table,payload])=>{written.push([table,JSON.parse(payload)]);return [{result:{received:1,inserted:1,updated:0,unchanged:0}}];}],
 ]);
 const review={...qualifiedEntry,status:'needs_review',project:'200 elm st'};
 await writeQualifiedBids(sql,[qualifiedEntry,qualifiedEntry,review,{status:'skipped'}],{mailbox:'jesse@a2z.example',log:quiet});
 assert.equal(written.length,1);
 assert.deepEqual(written[0][1].map(item=>[item.source_id,item.status]),[[row.source_id,'new']]);
 await writeBookedBid(sql,qualifiedEntry,{mailbox:'jesse@a2z.example',log:quiet});
 assert.equal(written[1][1][0].status,'booked');
});

test('a later report does not reset a booked bid, and bid write failures never throw', async () => {
 const written=[];
 const sql=fakeSql([
  [/from core\.bids/,([ids])=>ids.map(source_id=>({source_id}))],
  [/core\.upsert_records/,([,payload])=>{written.push(JSON.parse(payload));return [{result:{}}];}],
 ]);
 await writeQualifiedBids(sql,[qualifiedEntry],{log:quiet});
 assert.equal(written.length,0);
 const broken=fakeSql([[/./,()=>{throw new Error('down');}]]);
 assert.deepEqual(await writeQualifiedBids(broken,[qualifiedEntry],{log:quiet}),{failed:1});
 const booked=await writeBookedBid(broken,qualifiedEntry,{log:quiet});
 assert.equal(booked.failed,1);
});
