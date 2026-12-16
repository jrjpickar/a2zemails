import test from 'node:test';
import assert from 'node:assert/strict';
import {postgresIndexStore} from '../server/intel/postgres-index-store.mjs';
import {indexStore,mailIndex,clearIndexCache} from '../server/intel/index.mjs';

// SQL contract double: real database execution remains a deployment check.
function database() {
 const rows=new Map(),calls=[];
 return {rows,calls,async query(sql,params) {
  calls.push({sql,params});
  const [mailbox,entry,data,version,expected]=params;
  const key=mailbox+':'+entry,previous=rows.get(key);
  if (sql.startsWith('SELECT')) return {rows:previous?[structuredClone(previous)]:[]};
  if (sql.startsWith('UPDATE')&&previous?.version!==expected) return {rows:[],rowCount:0};
  if (sql.includes('DO NOTHING')&&previous) return {rows:[],rowCount:0};
  rows.set(key,{data:JSON.parse(data),version});
  return {rows:[{version}],rowCount:1};
 }};
}

test('Postgres index isolates mailbox/folder keys and uses atomic version checks',async()=>{
 const pool=database();let revision=0;
 const store=postgresIndexStore({pool,version:()=>String(++revision)});
 const email="Owner'+DROP TABLE@example.test";
 assert.equal(await store.read(email,'INBOX'),null);
 assert.equal((await store.write(email,'INBOX',{rows:[1]})).modified,true);
 assert.equal((await store.write(email,'INBOX',{rows:['lost']})).modified,false);
 const first=await store.read(email.toUpperCase(),'INBOX');
 assert.deepEqual(first.data,{rows:[1]});
 assert.equal(await store.read('other@example.test','INBOX'),null);
 assert.equal(await store.read(email,'inbox'),null,'IMAP paths are case-sensitive');
 assert.equal((await store.write(email,'INBOX',{rows:[2]},first.etag)).modified,true);
 assert.equal((await store.write(email,'INBOX',{rows:['stale']},first.etag)).modified,false);
 assert.deepEqual((await store.read(email,'INBOX')).data,{rows:[2]});
 assert.ok(pool.calls.every(({sql,params})=>!sql.includes(email)&&params[0].length===64));
 await store.saveFolders(email,[{path:'INBOX',folder:'Inbox'}]);
 await store.saveFolders(email,[{path:'Sent',folder:'Sent'}]);
 assert.deepEqual((await store.folders(email)).list,[{path:'Sent',folder:'Sent'}]);
});

test('configured Postgres store persists the shared mail index across cache resets',async()=>{
 const pool=database();
 const env={MAIL_INDEX_DATABASE_URL:'postgresql://fixture.invalid/mail'};
 const store=indexStore({env,pool});
 const mailbox={
  async indexFolders(){return [{path:'INBOX',folder:'Inbox'}];},
  async indexFolder(){return {uidValidity:'1',reset:false,rows:[{id:'INBOX:1:1',uid:1,date:'2026-12-01T00:00:00Z'}],newHigh:1,newLow:1,reachedStart:true};},
 };
 clearIndexCache();
 const synced=await mailIndex({email:'sql@example.test',mailbox,store,force:true});
 assert.equal(synced.rows.length,1);
 assert.equal(synced.status.syncErrors.length,0);
 clearIndexCache();
 const restored=await mailIndex({email:'sql@example.test',mailbox:{async indexFolder(){assert.fail('fresh persisted index must not sync');}},store:indexStore({env,pool})});
 assert.deepEqual(restored.rows,synced.rows);
 clearIndexCache();
});

test('database failures and rejected writes are not reported as successful persistence',async()=>{
 const failing=postgresIndexStore({pool:{async query(){throw new Error('database unavailable');}}});
 await assert.rejects(failing.read('owner@example.test','INBOX'),/database unavailable/);
 clearIndexCache();
 const store={async folders(){return {list:[{path:'INBOX',folder:'Inbox'}],at:new Date().toISOString()};},async read(){return null;},async write(){return {modified:false};}};
 const mailbox={async indexFolder(){return {rows:[],newHigh:0,newLow:0,reachedStart:true};}};
 const result=await mailIndex({email:'conflict@example.test',mailbox,store,force:true});
 assert.match(result.status.syncErrors[0].error,/not saved/);
 clearIndexCache();
});

test('15,000-row index cap is incomplete coverage and stops redundant backfill',async()=>{
 clearIndexCache();
 const rows=Array.from({length:15000},(_,n)=>({id:String(n+1),uid:n+1,date:'2026-12-01T00:00:00Z'}));
 const store={async folders(){return {list:[{path:'INBOX',folder:'Inbox'}],at:new Date().toISOString()};},
  async read(){return {data:{rows,complete:true,uidValidity:'1',highUid:15000,lowUid:1}};},async write(){return {modified:true};}};
 const mailbox={async indexFolder(input,options){assert.equal(options.backfillLimit,0);return {rows:[],newHigh:15000,newLow:1,reachedStart:false};}};
 const result=await mailIndex({email:'cap@example.test',mailbox,store,force:true});
 assert.equal(result.status.folders[0].complete,false);
 assert.equal(result.status.folders[0].capped,true);
 assert.equal(result.status.coverageStart,'2026-12-01T00:00:00Z');
 clearIndexCache();
});


test('new-mail refresh preserves known complete coverage without redundant backfill',async()=>{
 clearIndexCache();
 const store={async folders(){return {list:[{path:'INBOX',folder:'Inbox'}],at:new Date().toISOString()};},
  async read(){return {data:{rows:[{id:'old',uid:10}],complete:true,uidValidity:'1',highUid:10,lowUid:10}};},
  async write(){return {modified:true};}};
 const mailbox={async indexFolder(path,options){assert.equal(options.backfillLimit,0);return {rows:[{id:'new',uid:11}],newHigh:11,newLow:10,reachedStart:false};}};
 const result=await mailIndex({email:'complete@example.test',mailbox,store,force:true});
 assert.equal(result.status.folders[0].complete,true);
 clearIndexCache();
});
