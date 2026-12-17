import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {archiveStore,mailboxKey,parseIndexedId,removeIndexedAfterUpdate} from '../server/archive-index.mjs';
import {searchArchive} from '../server/archive-search.mjs';
import {resetSearchModeCache} from '../server/search-mode.mjs';
import {applyMigration} from './migrations.mjs';

// Immediate delete on PostgreSQL WASM (pglite). Synthetic data only.
// A2Z_PGLITE_PATH=<pglite package dir> node --test test/archive-delete.test.mjs
const engine=process.env.A2Z_PGLITE_PATH;
const MIGRATIONS=['002_mail_index.sql','003_archive_search.sql','004_itb_mailboxes.sql','005a_drop_text_trgm.sql','005a2_attachment_trgm.sql','005b_search_v2.sql'];
const A='owner@example.test',B='other@example.test';
const TABLES={old:['mail_search_messages'],v2:['mail_search_v2'],dual:['mail_search_messages','mail_search_v2']};

async function open() {
 const {PGlite}=await import(pathToFileURL(engine+'/dist/index.js'));
 const {pg_trgm}=await import(pathToFileURL(engine+'/dist/contrib/pg_trgm.js'));
 const db=new PGlite({extensions:{pg_trgm}});
 for (const migration of MIGRATIONS) await applyMigration(db,migration);
 const query=async(sql,params)=>{const result=await db.query(sql,params);return {...result,rowCount:result.affectedRows};};
 const pool={query,async connect(){return {query,release(){}};}};
 return {db,store:archiveStore({pool}),query};
}

async function setMode(db,mode) {
 await db.query("UPDATE a2z_private.mail_search_config SET value=$1 WHERE key='search_mode'",[mode]);
 resetSearchModeCache();
}

const row=(uid,extra={})=>({id:`INBOX:2:${uid}`,uid,date:'2026-03-01T00:00:00.000Z',subject:`Invoice ${uid}`,fromName:'Ana Lee',from:'ana@example.test',
 to:A,cc:'',bcc:'',folder:'Inbox',messageId:`<m${uid}@example.test>`,category:'Bids',preview:'short preview',
 searchBody:`Invoice body ${uid} call 555-123-4567`,bodyComplete:true,flags:[],attachments:[],...extra});
const delta=(overrides={})=>({reachedStart:true,newLow:1,uidValidity:'2',uidNext:10,newHigh:9,rows:[],flags:{},...overrides});

async function folderState(store,email) {
 await store.discover(email,[{path:'INBOX',folder:'Inbox'}]);
 return (await store.folders(email))[0];
}

async function seed(store,email,uids) {
 const state=await folderState(store,email);
 await store.commit(email,state,delta({rows:uids.map(uid=>row(uid,{to:email}))}),[]);
}

async function uidsIn(db,table,email) {
 return (await db.query(`SELECT uid FROM a2z_private.${table} WHERE mailbox_key=$1 AND path='INBOX' ORDER BY uid`,[mailboxKey(email)])).rows.map(r=>Number(r.uid));
}

test('parseIndexedId splits path, generation and uid and rejects malformed ids', () => {
 assert.deepEqual(parseIndexedId('A2Z:Trash:2:5'),{path:'A2Z:Trash',uidValidity:'2',uid:5});
 for (const bad of ['', 'INBOX', 'INBOX:2', 'INBOX:x:1', 'INBOX:2:0', 'INBOX:2:1.5', ':2:1', 'INBOX:2:1 OR 1=1', 42, undefined, null]) {
  assert.equal(parseIndexedId(bad),null,String(bad));
 }
});

test('removeMessage removes the row from old, dual (both tables) and v2 modes', {skip:!engine,timeout:240000},async()=>{
 for (const mode of ['old','dual','v2']) {
  const {db,store}=await open();
  try {
   await setMode(db,mode);
   await seed(store,A,[1,2,3]);
   assert.equal(await store.removeMessage(A,{id:'INBOX:2:2'}),1,mode+' removed');
   for (const table of TABLES[mode]) assert.deepEqual(await uidsIn(db,table,A),[1,3],mode+' '+table);
   assert.equal(await store.removeMessage(A,{id:'INBOX:2:2'}),0,mode+' second call is a no-op');
  } finally {await db.close();}
 }
});

test('removeMessage is mailbox-scoped, generation-scoped and rejects malformed ids', {skip:!engine,timeout:240000},async()=>{
 const {db,store}=await open();
 try {
  await setMode(db,'dual');
  await seed(store,A,[1,2]);
  await seed(store,B,[1,2]);
  assert.equal(await store.removeMessage(A,{id:'INBOX:1:1'}),0,'stale generation');
  assert.equal(await store.removeMessage(A,{id:'INBOX:9:2'}),0,'other generation');
  for (const bad of ['','INBOX','INBOX:2','INBOX:x:1','INBOX:2:0','INBOX:2:1 OR 1=1',42,undefined]) {
   assert.equal(await store.removeMessage(A,{id:bad}),0,'malformed '+String(bad));
  }
  for (const table of TABLES.dual) {
   assert.deepEqual(await uidsIn(db,table,A),[1,2],'A intact '+table);
   assert.deepEqual(await uidsIn(db,table,B),[1,2],'B intact '+table);
  }
  assert.equal(await store.removeMessage(A,{id:'INBOX:2:1'}),1);
  for (const table of TABLES.dual) {
   assert.deepEqual(await uidsIn(db,table,A),[2],'A only loses uid 1 '+table);
   assert.deepEqual(await uidsIn(db,table,B),[1,2],'other mailbox with same path and uid untouched '+table);
  }
 } finally {await db.close();}
});

test('a move to the folder the message is already indexed in does not remove it', {skip:!engine,timeout:240000},async()=>{
 const {db,store}=await open();
 try {
  await setMode(db,'dual');
  await seed(store,A,[1]);
  assert.equal(await store.removeMessage(A,{id:'INBOX:2:1',destination:'Inbox'}),0);
  assert.deepEqual(await uidsIn(db,'mail_search_v2',A),[1]);
  assert.equal(await store.removeMessage(A,{id:'INBOX:2:1',destination:'Archive'}),1);
 } finally {await db.close();}
});

test('deleted message never appears in search and coverage counts drop by one', {skip:!engine,timeout:240000},async()=>{
 for (const mode of ['old','v2']) {
  const {db,store,query}=await open();
  try {
   await setMode(db,mode);
   await seed(store,A,[1,2,3]);
   await db.query("UPDATE a2z_private.mail_search_folders SET history_complete=true,fresh_complete=true,synced_at=now(),uid_validity='2'");
   resetSearchModeCache();
   const before=await searchArchive({email:A,input:{query:'invoice',pageSize:200},query});
   assert.equal(before.mail.length,3,mode+' before');
   assert.equal(before.coverage.messages,3,mode+' coverage before');
   await store.removeMessage(A,{id:'INBOX:2:2'});
   const after=await searchArchive({email:A,input:{query:'invoice',pageSize:200},query});
   assert.equal(after.mail.some(m=>m.id==='INBOX:2:2'),false,mode+' deleted id absent');
   assert.equal(after.mail.length,2,mode+' remaining results');
   assert.equal(after.coverage.messages,2,mode+' coverage after');
  } finally {await db.close();}
 }
});

test('reconcile backstop deletes a row that was never removed immediately', {skip:!engine,timeout:240000},async()=>{
 const {db,store}=await open();
 try {
  await setMode(db,'dual');
  await seed(store,A,[1,2,3]);
  // No immediate removal. The rotating reconcile reports uid 2 as flagged and absent from the delta.
  const state=await folderState(store,A);
  await store.commit(A,state,delta({rows:[],flags:{}}),[2]);
  for (const table of TABLES.dual) assert.deepEqual(await uidsIn(db,table,A),[1,3],table);
 } finally {await db.close();}
});

test('removeIndexedAfterUpdate only acts on move and delete-forever and never throws', async()=>{
 const calls=[];
 const store={removeMessage:async(email,options)=>{calls.push({email,options});return 1;}};
 const env={MAIL_INDEX_DATABASE_URL:'postgres://unused.invalid/db'};
 assert.equal(await removeIndexedAfterUpdate({env,email:A,input:{id:'INBOX:2:1',action:'read'},store}),0);
 assert.equal(await removeIndexedAfterUpdate({env,email:A,input:{id:'INBOX:2:1',action:'star'},store}),0);
 assert.equal(await removeIndexedAfterUpdate({env:{},email:A,input:{id:'INBOX:2:1',action:'move',destination:'Archive'},store}),0);
 assert.deepEqual(calls,[]);
 assert.equal(await removeIndexedAfterUpdate({env,email:A,input:{id:'INBOX:2:1',action:'move',destination:'Archive'},store}),1);
 assert.equal(await removeIndexedAfterUpdate({env,email:A,input:{id:'INBOX:2:1',action:'delete-forever'},store}),1);
 assert.deepEqual(calls.map(c=>c.email),[A,A]);
 const failing={removeMessage:async()=>{throw new Error('secret '+'INBOX:2:1 body');}};
 const warnings=[];const warn=console.warn;console.warn=(...args)=>warnings.push(args.join(' '));
 try {
  assert.equal(await removeIndexedAfterUpdate({env,email:A,input:{id:'INBOX:2:1',action:'delete-forever'},store:failing}),0);
 } finally {console.warn=warn;}
 assert.deepEqual(warnings,['[Archive] immediate delete failed']);
});
