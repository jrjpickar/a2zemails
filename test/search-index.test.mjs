import test from 'node:test';
import assert from 'node:assert/strict';
import {addSpans,fold,shouldContinueSearch,splitByScanBudget,SEARCH_MAX_CALLS,SEARCH_RESULT_TARGET,SEARCH_SCAN_LIMIT,SEARCH_WINDOW} from '../src/mail-search-scope.mjs';
import {searchMail} from '../src/model.mjs';
import {indexCoverage,indexRowToMessage,searchIndex} from '../server/index-search.mjs';
import {createIonosMailbox,ionosConfig} from '../server/ionos.mjs';
import {runIndexSync} from '../server/index-sync.mjs';

const config=()=>ionosConfig({A2Z_MODE:'live',A2Z_ENABLE_LIVE:'true',IONOS_EMAIL:'demo@example.test',IONOS_PASSWORD:'fixture'});
const message=(over={})=>({id:'m',from:'alex@example.test',name:'Alex',to:'ops@example.test',cc:'',subject:'Café pricing',body:'Harbor Point demo',
 date:'2026-11-01T00:00:00Z',files:['Plan Set.pdf'],company:'',category:'General',project:'',unread:false,star:false,...over});

test('one search run reads the newest 15,000 messages per folder, then pauses that folder',()=>{
 assert.ok(SEARCH_WINDOW*Math.ceil(SEARCH_SCAN_LIMIT/SEARCH_WINDOW)>=15000);
 const scanned={};
 const cursors=[{path:'INBOX',before:9000,generation:'1'},{path:'Archive',before:500,generation:'1'}];
 addSpans(scanned,[{path:'INBOX',span:4096},{path:'Archive',span:499}]);
 assert.deepEqual(splitByScanBudget(cursors,scanned).paused,[]);
 for (let i=0;i<3;i++) addSpans(scanned,[{path:'INBOX',span:4096}]);
 const split=splitByScanBudget(cursors,scanned);
 assert.deepEqual(split.paused.map(c=>c.path),['INBOX']);
 assert.deepEqual(split.active.map(c=>c.path),['Archive']);
});

test('search stops on enough hits, a failed folder, an empty queue or the call cap',()=>{
 assert.equal(shouldContinueSearch({activeCursors:2,resultsSeen:0,callsDone:1}),true);
 assert.equal(shouldContinueSearch({activeCursors:2,resultsSeen:SEARCH_RESULT_TARGET,callsDone:1}),false);
 assert.equal(shouldContinueSearch({activeCursors:0,resultsSeen:0,callsDone:1}),false);
 assert.equal(shouldContinueSearch({activeCursors:2,resultsSeen:0,callsDone:1,failedFolders:1}),false);
 assert.equal(shouldContinueSearch({activeCursors:2,resultsSeen:0,callsDone:SEARCH_MAX_CALLS}),false);
});

test('local search folds accents and case, supports negation and project aliases',()=>{
 assert.equal(fold('CAFÉ'),'cafe');
 assert.equal(searchMail(message(),'cafe'),true);
 assert.equal(searchMail(message(),'subject:CAFÉ'),true);
 assert.equal(searchMail(message(),'pricing -invoice'),true);
 assert.equal(searchMail(message(),'pricing -demo'),false);
 assert.equal(searchMail(message(),'-attachment:plan'),false);
 assert.equal(searchMail(message(),'-from:noreply'),true);
 assert.equal(searchMail(message({project:'P-241'}),'project:"Harbor Point"'),true);
 assert.equal(searchMail(message({project:'P-241'}),'project:EST-241'),true);
 assert.equal(searchMail(message({project:'P-252'}),'project:Harbor'),false);
 assert.equal(searchMail(message({bcc:'owner@example.test'}),'to:owner@example.test'),true);
});

test('IONOS search turns negation and project qualifiers into IMAP criteria and reports scanned spans',async ()=>{
 const criteria=[];
 class Imap {
  async connect(){}
  async list(){return [{path:'INBOX',flags:new Set()}];}
  async getMailboxLock(){this.mailbox={uidNext:12001,uidValidity:3n};return {release(){}};}
  async search(query){criteria.push(query);return [];}
  async fetchAll(){return [];}
  close(){}
 }
 const mailbox=createIonosMailbox(config(),{Imap,transport:()=>({})});
 const result=await mailbox.searchMailboxPage({query:'plans -invoice project:Harbor'});
 const text=JSON.stringify(criteria[0]);
 assert.ok(text.includes('"text":"Harbor Point Redevelopment"')&&text.includes('"text":"EST-241"'));
 assert.ok(text.includes('"not"')&&text.includes('"text":"invoice"'));
 assert.deepEqual(result.spans,[{path:'INBOX',span:SEARCH_WINDOW}]);
});

test('index search returns instant matches with the same rules and a coverage summary',()=>{
 const rows=[
  {id:'INBOX:1:20',uid:20,folder:'Inbox',date:'2026-11-10T10:00:00Z',from:'alex@example.test',fromName:'Alex',to:'ops@example.test',cc:'',
   subject:'ITB Harbor Point',preview:'Please send café pricing',flags:['\\Flagged'],attachments:[{name:'Plan Set.pdf',type:'application/pdf',size:10}],category:'Bid Invitations'},
  {id:'INBOX:1:19',uid:19,folder:'Inbox',date:'2026-10-01T10:00:00Z',from:'x@example.test',to:'ops@example.test',subject:'Invoice',preview:'paid',flags:['\\Seen'],attachments:[],category:'Invoices'},
  {id:'Archive:1:5',uid:5,folder:'Archive',date:'2025-01-01T10:00:00Z',from:'old@example.test',to:'ops@example.test',subject:'Old pricing',preview:'cafe',flags:['\\Seen'],attachments:[]},
 ];
 const all=searchIndex(rows,{query:'cafe pricing'});
 assert.deepEqual(all.mail.map(item=>item.id),['INBOX:1:20','Archive:1:5']);
 assert.equal(all.mail[0].star,true);
 assert.equal(all.mail[0].unread,true);
 assert.deepEqual(all.mail[0].files,['Plan Set.pdf']);
 assert.equal(all.mail[0].project,'P-241');
 assert.deepEqual(searchIndex(rows,{query:'pricing',scope:{folder:'Archive'}}).mail.map(item=>item.id),['Archive:1:5']);
 assert.deepEqual(searchIndex(rows,{query:'pricing',scope:{fromDate:'2026-01-01',toDate:'2026-12-31'}}).mail.map(item=>item.id),['INBOX:1:20']);
 assert.deepEqual(searchIndex(rows,{query:'pricing -harbor'}).mail.map(item=>item.id),['Archive:1:5']);
 assert.throws(()=>searchIndex(rows,{query:''}),TypeError);
 assert.throws(()=>searchIndex(rows,{query:'x',scope:{fromDate:'2026-02-31'}}),TypeError);
 assert.equal(indexRowToMessage(rows[1]).thread,'INBOX:1:19');
 assert.deepEqual(indexCoverage({folders:[{count:10,complete:true},{count:5,complete:false}],lastSync:'t',syncErrors:[{}]}),
  {messages:15,complete:1,folders:2,lastSync:'t',coverageStart:null,errors:1});
});

test('scheduled index sync backfills each saved mailbox until complete and reports failures',async ()=>{
 const calls=[];
 const directory={
  async list(){return [{email:'a@example.test',status:'active'},{email:'b@example.test',status:'active'},{email:'c@example.test',status:'active'},{email:'d@example.test',status:'disabled'}];},
  async credential(email){return email==='b@example.test'?null:'pw';},
 };
 let rounds=0;
 const indexer=async({email,force,backfillLimit})=>{
  calls.push([email,force,backfillLimit]);
  if (email==='c@example.test') throw Object.assign(new Error('no'),{authenticationFailed:true});
  rounds++;
  return {rows:[1,2,3],status:{syncErrors:[],folders:[{complete:rounds>=3}]}};
 };
 const results=await runIndexSync({},{directory,makeMailbox:()=>({}),indexer});
 assert.deepEqual(results.map(item=>[item.email,item.status]),[['a@example.test','ok'],['b@example.test','skipped'],['c@example.test','failed']]);
 assert.equal(results[0].rounds,3);
 assert.equal(results[2].detail,'IONOS rejected the saved password');
 assert.ok(calls.every(([,force,limit])=>force===true&&limit===1500));
});

test('hosted mail-index-search action answers from the index and validates input',async ()=>{
 const {createHostedHandler}=await import('../netlify/functions/ionos.mjs');
 const env={A2Z_MODE:'live',A2Z_ENABLE_LIVE:'true',IONOS_EMAIL:'mailbox@example.com',IONOS_PASSWORD:'fixture-only',
  SESSION_SECRET:'fixture-session-key-only-000000000000000000000000000000',IONOS_ALLOWED_MAILBOXES:'mailbox@example.com'};
 class FakeImap {on(){} async connect(){} close(){}}
 const row={id:'INBOX:1:2',uid:2,path:'INBOX',folder:'Inbox',date:'2026-11-10T10:00:00.000Z',from:'alex@example.test',fromName:'Alex',
  to:'mailbox@example.com',cc:'',subject:'Harbor Point',messageId:'<a@x>',inReplyTo:'',refs:[],flags:[],attachments:[],preview:'Please send Café pricing',category:'General'};
 const handler=createHostedHandler(env,{Imap:FakeImap,mailboxFactory:()=>({
  async indexFolders(){return [{path:'INBOX',folder:'Inbox'}];},
  async indexFolder(){return {uidValidity:'1',reset:false,folder:'Inbox',uidNext:3,rows:[row],newHigh:2,newLow:1,reachedStart:true,flags:null};},
 })});
 const call=(action,body,token)=>handler(new Request('https://test.example/.netlify/functions/ionos?action='+action,{
  method:body?'POST':'GET',headers:{...(body?{'Content-Type':'application/json'}:{}),...(token?{Authorization:'Bearer '+token}:{})},
  body:body?JSON.stringify(body):undefined,
 }));
 assert.equal((await call('mail-index-search',{query:'cafe'})).status,401);
 const {token}=await (await call('login',{email:env.IONOS_EMAIL,password:env.IONOS_PASSWORD})).json();
 const hit=await call('mail-index-search',{query:'cafe pricing',scope:{folder:'Inbox'}},token);
 assert.equal(hit.status,200);
 const data=await hit.json();
 assert.deepEqual(data.mail.map(item=>item.id),['INBOX:1:2']);
 assert.equal(data.coverage.messages,1);
 assert.equal(data.coverage.complete,1);
 assert.equal((await call('mail-index-search',{query:''},token)).status,400);
});

test('large files use Backblaze B2 through its S3 endpoint, and R2 still works as a fallback',async ()=>{
 const {largeFilesEnabled,storageConfig,largeFileLinks}=await import('../server/large-file-links.mjs');
 const b2={B2_KEY_ID:'0041234567890ab0000000001',B2_APPLICATION_KEY:'fixture-secret',B2_BUCKET:'email-filesA2Z',B2_ENDPOINT:'https://s3.us-west-004.backblazeb2.com'};
 const config=storageConfig(b2);
 assert.deepEqual([config.provider,config.region,config.endpoint,config.bucket],['b2','us-west-004','https://s3.us-west-004.backblazeb2.com','email-filesA2Z']);
 assert.equal(largeFilesEnabled(b2),true);
 assert.equal(largeFilesEnabled({...b2,B2_ENDPOINT:'http://s3.us-west-004.backblazeb2.com'}),false);
 assert.equal(largeFilesEnabled({...b2,B2_ENDPOINT:'https://evil.example.com'}),false);
 assert.equal(largeFilesEnabled({...b2,B2_BUCKET:'x'}),false);
 assert.equal(largeFilesEnabled({...b2,B2_KEY_ID:''}),false);
 assert.equal(largeFilesEnabled({}),false);
 assert.equal(storageConfig({R2_ACCOUNT_ID:'a'.repeat(32),ATTACHMENT_STORAGE_BUCKET:'b',R2_ACCESS_KEY_ID:'k',R2_SECRET_ACCESS_KEY:'s'}).provider,'r2');
 // Half-set B2 variables never fall back to R2 silently.
 assert.equal(largeFilesEnabled({B2_BUCKET:'email-filesA2Z',R2_ACCOUNT_ID:'a'.repeat(32),ATTACHMENT_STORAGE_BUCKET:'b',R2_ACCESS_KEY_ID:'k',R2_SECRET_ACCESS_KEY:'s'}),false);
 const storage=largeFileLinks(b2,'fixture@example.com');
 const draftId='0d8bac5c-d3f4-4fa5-ad0b-e967daee3afd';
 const file={id:'12345678-1234-4321-8999-123456789012',name:'plans.zip',size:5*1024*1024*1024};
 // Presigning is local, so this proves the URL targets the B2 bucket host and the right part.
 const {urls}=await storage.sign({draftId,file,uploadId:'u1',parts:[3]});
 const url=new URL(urls[0]);
 assert.equal(url.hostname,'s3.us-west-004.backblazeb2.com');
 assert.equal(url.pathname.split('/')[1],'email-filesA2Z');
 assert.equal(url.searchParams.get('partNumber'),'3');
 assert.equal(url.searchParams.get('uploadId'),'u1');
 assert.equal(url.searchParams.get('X-Amz-Expires'),'3600');
});

test('large file storage failures give a specific, credential-free hint',async ()=>{
 const {largeStorageFailure}=await import('../server/large-file-links.mjs');
 const denied=largeStorageFailure(Object.assign(new Error('Access denied for key 0041234567890ab0000000001'),{name:'AccessDenied',$metadata:{httpStatusCode:403}}));
 assert.match(denied.message,/AccessDenied 403.*B2_KEY_ID.*read and write/);
 assert.doesNotMatch(denied.message,/0041234567890ab/);
 assert.match(largeStorageFailure(Object.assign(new Error('x'),{name:'NoSuchBucket',$metadata:{httpStatusCode:404}})).message,/B2_BUCKET spelling/);
 assert.match(largeStorageFailure(Object.assign(new Error('x'),{name:'Error',code:'ENOTFOUND'})).message,/B2_ENDPOINT/);
 assert.match(largeStorageFailure(new Error('x')).message,/Check the storage settings/);
});

test('site security policy lets the browser upload parts to Backblaze B2',async ()=>{
 const {readFile}=await import('node:fs/promises');
 const toml=await readFile(new URL('../netlify.toml',import.meta.url),'utf8');
 const connect=toml.match(/connect-src([^;]*);/)?.[1]||'';
 assert.match(connect,/https:\/\/\*\.backblazeb2\.com/);
 assert.match(connect,/'self'/);
});


test('index search rejects malformed filters and reversed ranges just like live search',()=>{
 for (const scope of [null,[],true,{folder:1},{folder:'Inbox\n'},{field:'invalid'},
  {fromDate:null},{toDate:0},{fromDate:''},{fromDate:'2026-11-20',toDate:'2026-11-01'}]) {
  assert.throws(()=>searchIndex([],{query:'plans',scope}),TypeError);
 }
});

test('index search preserves Sent Bcc matches and hides Bcc for incoming messages',()=>{
 const row={id:'sent:1',folder:'Sent',subject:'Plans',bcc:'owner@example.test'};
 assert.equal(searchIndex([row],{query:'to:owner@example.test'}).total,1);
 assert.equal(searchIndex([{...row,folder:'Inbox'}],{query:'to:owner@example.test'}).total,0);
});

test('index search sorts timestamps by instant across UTC offsets',()=>{
 const rows=[
  {id:'older',subject:'Plans',date:'2026-11-02T01:00:00+02:00'},
  {id:'newer',subject:'Plans',date:'2026-11-01T23:30:00Z'},
 ];
 assert.deepEqual(searchIndex(rows,{query:'plans'}).mail.map(row=>row.id),['newer','older']);
});

test('IMAP index extracts Bcc only from Sent envelopes',async ()=>{
 class Imap {
  async connect(){}
  async getMailboxLock(path){this.mailbox={uidNext:2,uidValidity:1n};return {release(){}};}
  async search(){return [1];}
  async fetchAll(){return [{uid:1,envelope:{subject:'Plans',bcc:[{address:'owner@example.test'}]},flags:new Set()}];}
  close(){}
 }
 const mailbox=createIonosMailbox(config(),{Imap,transport:()=>({})});
 assert.equal((await mailbox.indexFolder('Sent')).rows[0].bcc,'owner@example.test');
 assert.equal((await mailbox.indexFolder('INBOX')).rows[0].bcc,'');
});

test('IMAP index completes backfill across deleted UIDs without completing unscanned history',async ()=>{
 const run=async({older=[],backfillLimit=3,lowUid=10,uidValidity='1'}={})=>{
  const searches=[];
  class Imap {
   async connect(){}
   async getMailboxLock(){this.mailbox={uidNext:21,uidValidity:1n};return {release(){}};}
   async search(query){searches.push(query.uid);return query.uid==='1:9'?older:[10,20];}
   async fetchAll(uids){return uids.map(uid=>({uid,envelope:{subject:'Plans'},flags:new Set()}));}
   close(){}
  }
  const mailbox=createIonosMailbox(config(),{Imap,transport:()=>({})});
  const result=await mailbox.indexFolder('INBOX',{highUid:20,lowUid,uidValidity,backfillLimit,newLimit:2});
  return {result,searches};
 };
 // UID 1 and every message below the current floor have been deleted.
 assert.equal((await run()).result.reachedStart,true);
 // A partial page proves no older surviving UIDs remain even though UID 1 is absent.
 assert.equal((await run({older:[3,7]})).result.reachedStart,true);
 assert.equal((await run({older:[2,3,7]})).result.reachedStart,false);
 const unscanned=await run({backfillLimit:0});
 assert.equal(unscanned.result.reachedStart,false);
 assert.deepEqual(unscanned.searches,[]);
 const reset=await run({uidValidity:'old',older:[3,7]});
 assert.equal(reset.result.reset,true);
 assert.equal(reset.result.newHigh,20);
 assert.equal(reset.result.newLow,3);
 assert.equal(reset.result.reachedStart,true);
});
