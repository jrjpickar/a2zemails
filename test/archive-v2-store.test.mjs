import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {archiveStore,mailboxKey} from '../server/archive-index.mjs';
import {findItbMailboxBatch} from '../server/itb-mailboxes.mjs';
import {resetSearchModeCache} from '../server/search-mode.mjs';
import {applyMigration} from './migrations.mjs';

// Search v2 store tests on local pglite. Synthetic data only. Skipped without A2Z_PGLITE_PATH.
const engine=process.env.A2Z_PGLITE_PATH;
const BASE=['002_mail_index.sql','003_archive_search.sql','004_itb_mailboxes.sql','005a_drop_text_trgm.sql','005a2_attachment_trgm.sql'];

async function open(migrations=[...BASE,'005b_search_v2.sql']) {
 const {PGlite}=await import(pathToFileURL(engine+'/dist/index.js'));
 const {pg_trgm}=await import(pathToFileURL(engine+'/dist/contrib/pg_trgm.js'));
 const db=new PGlite({extensions:{pg_trgm}});
 for (const migration of migrations) await applyMigration(db,migration);
 const query=async(sql,params)=>{const result=await db.query(sql,params);return {...result,rowCount:result.affectedRows};};
 const pool={query,async connect(){return {query,release(){}};}};
 return {db,pool,store:archiveStore({pool})};
}

const delta=(overrides={})=>({reachedStart:true,newLow:1,uidValidity:'2',uidNext:10,newHigh:9,rows:[],flags:{},...overrides});
const row=(uid,extra={})=>({id:`INBOX:2:${uid}`,uid,date:'2026-03-01T00:00:00.000Z',subject:`Invoice ${uid}`,fromName:'Ana Lee',from:'ana@example.test',
 to:'owner@example.test',cc:'',bcc:'',folder:'Inbox',messageId:`<m${uid}@example.test>`,category:'Bids',preview:'short preview',
 searchBody:`Invoice body ${uid} call 555-123-4567 part AB-1234-X`,bodyComplete:true,flags:[],
 attachments:[{name:'plan-set.pdf',type:'application/pdf',size:12,part:'2'}],...extra});

async function folderState(store,email) {
 await store.discover(email,[{path:'INBOX',folder:'Inbox'}]);
 return (await store.folders(email))[0];
}

test('migration 005b is idempotent, seeds dual mode, and has one text copy', {skip:!engine,timeout:120000},async()=>{
 resetSearchModeCache();
 const {db}=await open();
 try {
  const again=await readFile(new URL('../db/005b_search_v2.sql',import.meta.url),'utf8');
  await db.exec(again);
  await db.exec(again);
  const mode=await db.query("SELECT value FROM a2z_private.mail_search_config WHERE key='search_mode'");
  assert.equal(mode.rows[0].value,'dual');
  const columns=(await db.query("SELECT column_name FROM information_schema.columns WHERE table_schema='a2z_private' AND table_name='mail_search_v2'")).rows.map(r=>r.column_name);
  for (const forbidden of ['data','terms','search_text']) assert.equal(columns.includes(forbidden),false,forbidden+' not in v2');
  assert.ok(columns.includes('body')&&columns.includes('meta'));
  const indexes=(await db.query("SELECT indexdef FROM pg_indexes WHERE schemaname='a2z_private' AND tablename='mail_search_v2'")).rows.map(r=>r.indexdef).join('\n');
  assert.match(indexes,/USING gin \(to_tsvector\('simple'::regconfig, body\)\)|to_tsvector\('simple'/);
  assert.match(indexes,/meta ->> 'messageId'|meta->>'messageId'/);
 } finally {await db.close();}
});

test('dual mode writes both tables with identical ids; v2 truncation and repairs', {skip:!engine,timeout:120000},async()=>{
 resetSearchModeCache();
 const {db,store}=await open();
 try {
  const email='dual@example.test',key=mailboxKey(email);
  const state=await folderState(store,email);
  const long='Quartz harbor '.repeat(2000);
  await store.commit(email,state,delta({rows:[row(1),row(2,{searchBody:long}),row(3,{bodyComplete:false,searchBody:undefined,preview:'p'})]}),[]);
  const oldIds=(await db.query('SELECT id FROM a2z_private.mail_search_messages WHERE mailbox_key=$1 ORDER BY uid',[key])).rows.map(r=>r.id);
  const v2=(await db.query('SELECT id,body_complete,body_truncated,meta FROM a2z_private.mail_search_v2 WHERE mailbox_key=$1 ORDER BY uid',[key])).rows;
  assert.deepEqual(v2.map(r=>r.id),oldIds);
  assert.deepEqual(oldIds,['INBOX:2:1','INBOX:2:2','INBOX:2:3']);
  assert.equal(v2[0].body_complete,true);
  assert.equal(v2[0].body_truncated,false);
  assert.equal(v2[1].body_complete,false,'past cap is not complete');
  assert.equal(v2[1].body_truncated,true,'past cap is marked truncated');
  assert.equal(v2[2].body_complete,false,'source incomplete stays incomplete');
  assert.equal(v2[0].meta.messageId,'<m1@example.test>');
  assert.equal(v2[0].meta.searchBody,undefined);
  // Word search and tokens in the stored body.
  const hit=async term=>(await db.query("SELECT id FROM a2z_private.mail_search_v2 WHERE mailbox_key=$1 AND to_tsvector('simple',body) @@ to_tsquery('simple',$2) ORDER BY uid",[key,term])).rows.map(r=>r.id);
  assert.deepEqual(await hit('5551234567'),['INBOX:2:1'],'normalized phone matches row 1 only');
  assert.ok((await hit('inv:*')).includes('INBOX:2:1'),'"inv" prefix finds invoice');
  assert.deepEqual(await hit('in'),[],'two-letter exact term does not prefix-match');
  assert.ok((await hit('ab1234x')).includes('INBOX:2:1'),'part number joined form');
  // Repairs: truncated rows are not re-fetched; incomplete source rows are.
  const repairsV2=(await db.query('SELECT uid FROM a2z_private.mail_search_v2 WHERE mailbox_key=$1 AND NOT body_complete AND NOT body_truncated',[key])).rows.map(r=>Number(r.uid));
  assert.deepEqual(repairsV2,[3]);
  assert.deepEqual(await store.repairs(email,state),[3]);
 } finally {await db.close();}
});

test('flag checks rewrite only the rows whose flags changed', {skip:!engine,timeout:120000},async()=>{
 resetSearchModeCache();
 const {db,store}=await open();
 try {
  const email='quiet@example.test',key=mailboxKey(email);
  await store.commit(email,await folderState(store,email),delta({rows:[row(1,{flags:['\\Seen','\\Answered']}),row(2),row(3),row(4)]}),[]);
  // Row 4 has no stored flags (older row): it must still be filled in.
  for (const [table,column] of [['mail_search_messages','data'],['mail_search_v2','meta']])
   await db.query(`UPDATE a2z_private.${table} SET ${column}=${column}-'flags' WHERE mailbox_key=$1 AND uid=4`,[key]);
  const versions=async table=>Object.fromEntries((await db.query(`SELECT uid,xmin::text AS version FROM a2z_private.${table} WHERE mailbox_key=$1`,[key])).rows.map(r=>[Number(r.uid),r.version]));
  const before={old:await versions('mail_search_messages'),v2:await versions('mail_search_v2')};
  // 1: same flags in another order. 2: unchanged. 3: a flag that is neither starred nor unread changed.
  await store.commit(email,(await store.folders(email))[0],delta({flags:{1:['\\Answered','\\Seen'],2:[],3:['\\Answered'],4:[]}}),[1,2,3,4]);
  for (const [table,column,was] of [['mail_search_messages','data',before.old],['mail_search_v2','meta',before.v2]]) {
   const now=await versions(table);
   assert.deepEqual([1,2,3,4].map(uid=>now[uid]!==was[uid]),[false,false,true,true],table+' rewritten rows');
   const flags=(await db.query(`SELECT ${column}->'flags' AS flags FROM a2z_private.${table} WHERE mailbox_key=$1 AND uid IN (3,4) ORDER BY uid`,[key])).rows.map(r=>r.flags);
   assert.deepEqual(flags,[['\\Answered'],[]],table+' stored flags');
  }
 } finally {await db.close();}
});

test('dual mode: flags and deletions reach both tables', {skip:!engine,timeout:120000},async()=>{
 resetSearchModeCache();
 const {db,store}=await open();
 try {
  const email='flags@example.test',key=mailboxKey(email);
  const state=await folderState(store,email);
  await store.commit(email,state,delta({rows:[row(1),row(2),row(3)]}),[]);
  const current=(await store.folders(email))[0];
  await store.commit(email,current,delta({rows:[],flags:{1:['\\Seen'],2:[],3:['\\Flagged']}}),[1,2,3]);
  for (const table of ['mail_search_messages','mail_search_v2']) {
   const column=table==='mail_search_v2'?'meta':'data';
   const rows=(await db.query(`SELECT uid,starred,unread,${column}->'flags' AS flags FROM a2z_private.${table} WHERE mailbox_key=$1 ORDER BY uid`,[key])).rows;
   assert.deepEqual(rows.map(r=>[Number(r.uid),r.starred,r.unread]),[[1,false,false],[2,false,true],[3,true,true]],table+' flags');
   assert.deepEqual(rows[0].flags,['\\Seen'],table+' flags json');
  }
  // UID 2 vanished on the server: missing-UID delete in both tables.
  const latest=(await store.folders(email))[0];
  await store.commit(email,latest,delta({rows:[],flags:{1:['\\Seen'],3:['\\Flagged']}}),[1,2,3]);
  assert.equal((await db.query('SELECT count(*)::int AS c FROM a2z_private.mail_search_messages WHERE mailbox_key=$1',[key])).rows[0].c,2);
  assert.equal((await db.query('SELECT count(*)::int AS c FROM a2z_private.mail_search_v2 WHERE mailbox_key=$1',[key])).rows[0].c,2);
  // Reset clears both tables for the folder.
  await store.commit(email,(await store.folders(email))[0],delta({reset:true,uidValidity:'3',rows:[]}),[]);
  assert.equal((await db.query('SELECT count(*)::int AS c FROM a2z_private.mail_search_v2 WHERE mailbox_key=$1',[key])).rows[0].c,0);
  assert.equal((await db.query('SELECT count(*)::int AS c FROM a2z_private.mail_search_messages WHERE mailbox_key=$1',[key])).rows[0].c,0);
 } finally {await db.close();}
});

test('v2 mode writes only v2; old table can be dropped; ITB Message-ID lookup uses meta', {skip:!engine,timeout:120000},async()=>{
 resetSearchModeCache();
 const {db,pool,store}=await open();
 try {
  const senders=['sender-v2@example.test','peer-v2@example.test'];
  for (const [index,email] of senders.entries()) {
   const state=await folderState(store,email);
   await store.commit(email,state,delta({rows:[row(1,{category:'Bid Invitations',messageId:'<shared-v2@example.test>',searchBody:'Bid text '+index})]}),[]);
  }
  await db.query("UPDATE a2z_private.mail_search_config SET value='v2' WHERE key='search_mode'");
  resetSearchModeCache();
  await db.query('DROP TABLE a2z_private.mail_search_messages');
  const email='v2only@example.test',key=mailboxKey(email);
  const state=await folderState(store,email);
  await store.commit(email,state,delta({rows:[row(7,{messageId:'<shared-v2@example.test>',category:'Bid Invitations'})]}),[]);
  const count=await db.query('SELECT count(*)::int AS c FROM a2z_private.mail_search_v2 WHERE mailbox_key=$1',[key]);
  assert.equal(count.rows[0].c,1);
  const batch=await findItbMailboxBatch({actorEmail:'senior@example.test',email,ids:['INBOX:2:7'],env:{},query:pool.query,
   directory:{async access(){return {allowed:true,role:'senior'};},async list(){return [{email,name:'V2 Only',role:'user',status:'active'},{email:senders[0],name:'Sender',role:'user',status:'active'}];}}});
  assert.equal(batch.available,true);
  assert.deepEqual(batch.matches['INBOX:2:7'],[{email:senders[0],name:'Sender'}]);
  // Flag updates and deletes in v2 mode touch only v2 (old table is gone and must not be referenced).
  await store.commit(email,await store.folders(email).then(list=>list[0]),delta({rows:[],flags:{7:['\\Flagged']}}),[7]);
  assert.equal((await db.query('SELECT starred FROM a2z_private.mail_search_v2 WHERE mailbox_key=$1',[key])).rows[0].starred,true);
 } finally {await db.close();}
});

test('missing config resolves to old mode; old table behavior unchanged without 005b', {skip:!engine,timeout:120000},async()=>{
 resetSearchModeCache();
 const {db,store}=await open(BASE);
 try {
  const email='legacy@example.test',key=mailboxKey(email);
  const state=await folderState(store,email);
  await store.commit(email,state,delta({rows:[row(1),row(2)]}),[]);
  assert.equal((await db.query('SELECT count(*)::int AS c FROM a2z_private.mail_search_messages WHERE mailbox_key=$1',[key])).rows[0].c,2);
  assert.equal((await store.repairs(email,state)).length,0);
 } finally {await db.close();}
});
