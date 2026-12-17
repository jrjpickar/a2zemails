import test from 'node:test';
import assert from 'node:assert/strict';
import {createHostedHandler} from '../netlify/functions/ionos.mjs';
import {createIonosMailbox,ionosConfig} from '../server/ionos.mjs';
import {syncArchive,mailboxKey} from '../server/archive-index.mjs';
import {runIndexSync} from '../server/index-sync.mjs';

const env={A2Z_MODE:'live',A2Z_ENABLE_LIVE:'true',IONOS_EMAIL:'archive@example.test',IONOS_PASSWORD:'fixture-only',
 SESSION_SECRET:'fixture-session-key-only-000000000000000000000000000000',IONOS_ALLOWED_MAILBOXES:'archive@example.test',MAIL_INDEX_DATABASE_URL:'postgresql://fixture.invalid/archive'};

async function hosted({fail=false,partial=false,bodyIncomplete=false}={}) {
 const incidents=[],recoveries=[],requests=[];
 class FakeImap {on(){} async connect(){} close(){}}
 const at=new Date().toISOString();
 const handler=createHostedHandler(env,{Imap:FakeImap,
  mailboxFactory:()=>({async indexFolders(){assert.fail('healthy SQL Search must not open IONOS');},async searchMailboxPage(input){requests.push(input);return {mail:[{id:'live-only'}],next:[],failed:[]};}}),
  searchHealthFactory:()=>({async record(email,reason){incidents.push([email,reason]);},async recover(email){recoveries.push(email);},async check(){return {};}}),
  archiveFactory:()=>({async query(sql){
   if (fail) throw new Error('database connection unavailable');
   if (sql.startsWith('SELECT m.data')) return {rows:[1,2].map(uid=>({id:'Archive:1:'+uid,received_at:at,data:{id:'Archive:1:'+uid,subject:'Deep match',folder:'Archive',preview:'short',date:at}}))};
   return {rows:[{folders:1,complete:partial?0:1,messages:'40050',last_sync:at,body_incomplete:bodyIncomplete}]};
  }}),
 });
 const call=(action,body,token)=>handler(new Request('https://example.test/.netlify/functions/ionos?action='+action,{method:'POST',headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},body:JSON.stringify(body)}));
 assert.equal((await call('mail-index-search',{query:'deep'})).status,401);
 const login=await (await call('login',{email:env.IONOS_EMAIL,password:env.IONOS_PASSWORD})).json();
 return {call:(action,body)=>call(action,body,login.token),incidents,recoveries,requests};
}

test('hosted SQL search keeps authorization, returns a page and rejects mismatched cursors',async()=>{
 const app=await hosted();
 const response=await app.call('mail-index-search',{query:'deep',pageSize:1});
 assert.equal(response.status,200);
 const page=await response.json();
 assert.equal(page.backend,'postgres');assert.equal(page.needsFallback,false);
 assert.equal(page.mail.length,1);assert.ok(page.next);
 assert.deepEqual(app.incidents,[]);assert.deepEqual(app.recoveries,[env.IONOS_EMAIL]);
 assert.equal((await app.call('mail-index-search',{query:'different',cursor:page.next})).status,400);
});

test('database outage or incomplete archive explicitly selects authenticated IONOS fallback and reports health',async()=>{
 for (const options of [{fail:true},{partial:true}]) {
  const app=await hosted(options);
  const result=await (await app.call('mail-index-search',{query:'deep'})).json();
  assert.equal(result.needsFallback,true);
  assert.equal(app.incidents[0][1],options.fail?'index-unavailable':'index-incomplete');
  const fallback=await (await app.call('mail-search',{query:'deep'})).json();
  assert.equal(fallback.mail[0].id,'live-only');assert.equal(app.requests.length,1);
 }
});

test('archive sync visits folders beyond 20, keeps pages bounded and resumes past 15,000 UIDs',async()=>{
 const states=Array.from({length:27},(_,n)=>({path:'Folder'+n,folder:'Folder'+n,high_uid:60000,low_uid:45000,uid_validity:'1',history_complete:false}));
 const calls=[];let commits=0;
 const store={async discover(email,list){assert.equal(list.length,27);},async folders(){return states;},async flags(){return [];},async commit(){commits++;}};
 const mailbox={async indexFolders(){return states;},async indexFolder(path,options){calls.push([path,options]);return {rows:[]};}};
 const result=await syncArchive({email:env.IONOS_EMAIL,mailbox,store,maxFolders:30,pageSize:250});
 assert.equal(commits,27);assert.equal(result.status.folders.length,27);
 assert.ok(calls.every(([,options])=>options.lowUid===45000&&options.backfillLimit===250&&options.archive===true));
});

test('archive extraction stores deep text and marks oversized/download-failed bodies incomplete',async()=>{
 const long='x'.repeat(1500)+' deep archive phrase';
 class Imap {
  async connect(){}
  async getMailboxLock(){this.mailbox={uidNext:3,uidValidity:1n};return {release(){}};}
  async search(){return [1,2];}
  async fetchAll(uids,options){
   if (options.bodyParts) {
    const {key,maxLength}=options.bodyParts[0];
    return uids.map(uid=>({uid,bodyParts:new Map([[key,uid===1?Buffer.from(long):Buffer.alloc(maxLength,120)]])}));
   }
   return uids.map(uid=>({uid,envelope:{subject:'Archive'},internalDate:new Date(),flags:new Set(),bodyStructure:{type:'text/plain',part:'1',parameters:{charset:'utf-8'}}}));
  }
  close(){}
 }
 const mailbox=createIonosMailbox(ionosConfig(env),{Imap,transport:()=>({})});
 const delta=await mailbox.indexFolder('Archive',{archive:true});
 assert.ok(delta.rows[0].searchBody.includes('deep archive phrase'));
 assert.ok(!delta.rows[0].preview.includes('deep archive phrase'));
 assert.equal(delta.rows[0].bodyComplete,true);assert.equal(delta.rows[1].bodyComplete,false);
});


test('overlapping archive sync retries its cursor without reporting a false outage',async()=>{
 const state={path:'Archive',folder:'Archive'};
 const store={async discover(){},async folders(){return [state];},async flags(){return [];},async commit(){throw Object.assign(new Error('changed'),{code:'ARCHIVE_CONFLICT'});}};
 const mailbox={async indexFolders(){return [state];},async indexFolder(){return {};}};
 assert.deepEqual((await syncArchive({email:env.IONOS_EMAIL,mailbox,store})).status.syncErrors,[]);
});


test('failed folders advance attempt order so later folders still sync',async()=>{
 const states=Array.from({length:10},(_,n)=>({path:'Folder'+n,folder:'Folder'+n,attempt:0}));
 let tick=0;const committed=[];
 const store={async discover(){},async folders(){return [...states].sort((a,b)=>a.attempt-b.attempt);},
  async attempt(email,state){state.attempt=++tick;},async flags(email,state){if (Number(state.path.slice(6))<8) throw new Error('folder unavailable');return [];},
  async commit(email,state){committed.push(state.path);}};
 const mailbox={async indexFolders(){return states;},async indexFolder(){return {};}};
 await syncArchive({email:env.IONOS_EMAIL,mailbox,store});
 await syncArchive({email:env.IONOS_EMAIL,mailbox,store});
 assert.deepEqual(committed,['Folder8','Folder9']);
});

test('background job resumes with later mailboxes after budget and suppresses overlapping runs',async()=>{
 let clock=0,cursor=mailboxKey('a@example.test'),released=0;
 const checkpoints=[];
 const runStateFactory=()=>({async claim(){return {acquired:true,cursor};},async checkpoint(email){checkpoints.push(email);cursor=mailboxKey(email);},async release(){released++;}});
 const directory={async list(){return ['a','b','c'].map(name=>({email:name+'@example.test',status:'active'}));},async credential(){return 'fixture-only';}};
 const indexer=async()=>{clock+=120;return {rows:[],status:{messages:40050,folders:[{complete:false}],syncErrors:[]}};};
 const options={directory,indexer,runStateFactory,makeMailbox:()=>({}),now:()=>clock,jobBudget:100,health:{async record(){assert.fail('no false alert');}}};
 const first=await runIndexSync(env,options);
 assert.equal(first[0].email,'b@example.test');assert.equal(first[0].messages,40050);
 const second=await runIndexSync(env,options);
 assert.equal(second[0].email,'c@example.test');assert.equal(released,2);
 assert.deepEqual(checkpoints,['b@example.test','c@example.test']);
 const held=await runIndexSync(env,{...options,runStateFactory:()=>({async claim(){return {acquired:false};}})});
 assert.equal(held[0].status,'deferred');assert.equal(checkpoints.length,2);
});

test('an incomplete long body falls back to IONOS by design and records no health incident',async()=>{
 const app=await hosted({bodyIncomplete:true});
 const result=await (await app.call('mail-index-search',{query:'deep'})).json();
 assert.equal(result.needsFallback,true);
 assert.equal(result.reason,'body-incomplete');
 assert.deepEqual(app.incidents,[],'body-incomplete is not a health incident');
 const fallback=await (await app.call('mail-search',{query:'deep'})).json();
 assert.equal(fallback.mail[0].id,'live-only');
});
