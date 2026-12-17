import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {archiveStore,mailboxKey} from '../server/archive-index.mjs';
import {backfillStep,backfillRun} from '../server/search-v2-backfill.mjs';
import {v2RowData} from '../server/archive-search.mjs';
import {resetSearchModeCache} from '../server/search-mode.mjs';
import {applyMigration} from './migrations.mjs';

// Search v2 backfill tests on local pglite. Synthetic data only. Skipped without A2Z_PGLITE_PATH.
const engine=process.env.A2Z_PGLITE_PATH;
const MIGRATIONS=['002_mail_index.sql','003_archive_search.sql','004_itb_mailboxes.sql','005a_drop_text_trgm.sql','005a2_attachment_trgm.sql','005b_search_v2.sql'];
const OPTIONS={skip:!engine,timeout:300000};

async function open() {
 const {PGlite}=await import(pathToFileURL(engine+'/dist/index.js'));
 const {pg_trgm}=await import(pathToFileURL(engine+'/dist/contrib/pg_trgm.js'));
 const db=new PGlite({extensions:{pg_trgm}});
 for (const migration of MIGRATIONS) await applyMigration(db,migration);
 const query=async(sql,params)=>{const result=await db.query(sql,params);return {...result,rowCount:result.affectedRows};};
 // Pool-like: connect() gives one client. Tests run serially on the single pglite connection.
 const pool={query,async connect(){return {query,release(){}};}};
 return {db,pool,store:archiveStore({pool})};
}

async function setMode(db,mode) {
 await db.query('UPDATE a2z_private.mail_search_config SET value=$1 WHERE key=$2',[mode,'search_mode']);
 resetSearchModeCache();
}

const delta=(overrides={})=>({reachedStart:true,newLow:1,uidValidity:'2',uidNext:10,newHigh:9,rows:[],flags:{},...overrides});
const row=(uid,extra={})=>({id:`INBOX:2:${uid}`,uid,date:'2026-03-01T00:00:00.000Z',subject:`Invoice Case ${uid}`,fromName:'Ana Lee',
 from:'ana@example.test',to:'owner@example.test',cc:'',bcc:'',folder:'Inbox',messageId:`<m${uid}@example.test>`,category:'Bids',
 preview:'short preview',searchBody:`Invoice body ${uid} call 555-123-4567 part AB-1234-X`,bodyComplete:true,flags:[],
 attachments:[{name:'plan-set.pdf',type:'application/pdf',size:12,part:'2'}],...extra});

async function folderOf(store,email) {
 await store.discover(email,[{path:'INBOX',folder:'Inbox'}]);
 return (await store.folders(email))[0];
}

// Seeds rows through the old write path (mode 'old'), in chunks, refreshing the folder version each time.
async function seed(store,db,email,count,makeRow=uid=>row(uid)) {
 await setMode(db,'old');
 await folderOf(store,email);
 for (let start=1;start<=count;start+=250) {
  const rows=[];
  for (let uid=start;uid<Math.min(start+250,count+1);uid++) rows.push(makeRow(uid));
  await store.commit(email,(await store.folders(email))[0],delta({rows}),[]);
 }
}

const count=async(db,table,email)=>(await db.query(`SELECT count(*)::int AS c FROM a2z_private.${table} WHERE mailbox_key=$1`,[mailboxKey(email)])).rows[0].c;

test('backfill: interrupted, resumed, complete; counts equal per mailbox; re-run is a no-op', OPTIONS,async()=>{
 resetSearchModeCache();
 const {db,pool,store}=await open();
 try {
  const a='mailbox-a@example.test',b='mailbox-b@example.test';
  await seed(store,db,a,1000);
  await seed(store,db,b,1000);
  assert.equal(await count(db,'mail_search_messages',a),1000);
  assert.equal(await count(db,'mail_search_v2',a),0,'old mode wrote no v2 rows');
  // Interrupt after three small batches.
  await setMode(db,'dual');for (let i=0;i<3;i++) await backfillStep({query:pool,batchSize:150});
  const partial=(await db.query('SELECT count(*)::int AS c FROM a2z_private.mail_search_v2')).rows[0].c;
  assert.ok(partial>0&&partial<2000,'partial copy after interruption');
  const open1=(await db.query('SELECT count(*)::int AS c FROM a2z_private.mail_search_v2_progress WHERE NOT done')).rows[0].c;
  assert.ok(open1>0,'progress still open after interruption');
  // Resume to completion.
  await setMode(db,'dual');const run=await backfillRun({query:pool,batchSize:150,maxMs:120000});
  assert.equal(run.complete,true);
  assert.equal(await count(db,'mail_search_v2',a),1000);
  assert.equal(await count(db,'mail_search_v2',b),1000);
  assert.equal(await count(db,'mail_search_messages',a),await count(db,'mail_search_v2',a));
  const dupes=(await db.query('SELECT count(*)::int AS c FROM (SELECT mailbox_key,path,uid_validity,uid FROM a2z_private.mail_search_v2 GROUP BY 1,2,3,4 HAVING count(*)>1) d')).rows[0].c;
  assert.equal(dupes,0);
  // Progress marks complete: every folder has done=true.
  const open2=(await db.query(`SELECT count(*)::int AS c FROM a2z_private.mail_search_folders f
   LEFT JOIN a2z_private.mail_search_v2_progress p ON p.mailbox_key=f.mailbox_key AND p.path=f.path WHERE p.done IS NOT TRUE`)).rows[0].c;
  assert.equal(open2,0);
  // Re-run is a no-op.
  await setMode(db,'dual');const again=await backfillRun({query:pool,batchSize:150,maxMs:120000});
  assert.equal(again.complete,true);
  assert.equal(again.copied,0);
  assert.equal(await count(db,'mail_search_v2',a),1000);
 } finally {await db.close();}
});

test('backfill: original-case subject survives in meta and round-trips to search rows', OPTIONS,async()=>{
 resetSearchModeCache();
 const {db,pool,store}=await open();
 try {
  const email='case@example.test';
  await seed(store,db,email,20);
  await setMode(db,'dual');await backfillRun({query:pool,batchSize:50,maxMs:60000});
  const found=(await db.query("SELECT * FROM a2z_private.mail_search_v2 WHERE mailbox_key=$1 AND uid=7",[mailboxKey(email)])).rows[0];
  assert.equal(found.meta.subject,'Invoice Case 7');
  assert.equal(found.subject,'invoice case 7','search column stays folded');
  assert.equal(v2RowData(found).subject,'Invoice Case 7');
 } finally {await db.close();}
});

test('backfill: live dual write is never overwritten by a later backfill copy', OPTIONS,async()=>{
 resetSearchModeCache();
 const {db,pool,store}=await open();
 try {
  const email='live@example.test',key=mailboxKey(email);
  await seed(store,db,email,50);
  // Live write reaches v2 only (v2 mode). The old row keeps its original subject.
  await setMode(db,'v2');
  await store.commit(email,(await store.folders(email))[0],delta({rows:[row(5,{subject:'Live Subject Five'})]}),[]);
  await setMode(db,'dual');
  await setMode(db,'dual');await backfillRun({query:pool,batchSize:20,maxMs:60000});
  const oldSubject=(await db.query("SELECT data->>'subject' AS s FROM a2z_private.mail_search_messages WHERE mailbox_key=$1 AND uid=5",[key])).rows[0].s;
  const v2Subject=(await db.query("SELECT meta->>'subject' AS s FROM a2z_private.mail_search_v2 WHERE mailbox_key=$1 AND uid=5",[key])).rows[0].s;
  assert.equal(oldSubject,'Invoice Case 5');
  assert.equal(v2Subject,'Live Subject Five','live row survives backfill');
  assert.equal(await count(db,'mail_search_v2',email),50);
 } finally {await db.close();}
});

test('backfill: a poisoned old row is skipped and counted; the rest copy', OPTIONS,async()=>{
 resetSearchModeCache();
 const {db,pool,store}=await open();
 try {
  const email='poison@example.test',key=mailboxKey(email);
  await seed(store,db,email,30);
  // Attachments not an array: the v2 builder throws for this row only. (Old jsonb cannot hold
  // NUL or lone surrogates, so the sanitizer is covered by the live write path tests instead.)
  await db.query(`UPDATE a2z_private.mail_search_messages SET data=jsonb_set(data,'{attachments}','"bad"') WHERE mailbox_key=$1 AND uid=9`,[key]);
  await setMode(db,'dual');const run=await backfillRun({query:pool,batchSize:10,maxMs:60000});
  assert.equal(run.complete,true);
  assert.equal(run.skipped,1);
  assert.equal(await count(db,'mail_search_v2',email),29);
  const missing=(await db.query('SELECT count(*)::int AS c FROM a2z_private.mail_search_v2 WHERE mailbox_key=$1 AND uid=9',[key])).rows[0].c;
  assert.equal(missing,0);
 } finally {await db.close();}
});

test('backfill: bodies over 20000 characters are truncated and marked incomplete', OPTIONS,async()=>{
 resetSearchModeCache();
 const {db,pool,store}=await open();
 try {
  const email='long@example.test',key=mailboxKey(email);
  await seed(store,db,email,3,uid=>row(uid,uid===2?{searchBody:'longbody '.repeat(3000)}:{}));
  await setMode(db,'dual');await backfillRun({query:pool,batchSize:10,maxMs:60000});
  const rows=(await db.query('SELECT uid,body_complete,body_truncated,length(body) AS len FROM a2z_private.mail_search_v2 WHERE mailbox_key=$1 ORDER BY uid',[key])).rows;
  const long=rows.find(r=>Number(r.uid)===2),short=rows.find(r=>Number(r.uid)===1);
  assert.equal(long.body_truncated,true);
  assert.equal(long.body_complete,false);
  assert.ok(long.len<=20000+2000,'capped body plus normalized tokens');
  assert.equal(short.body_truncated,false);
  assert.equal(short.body_complete,true);
 } finally {await db.close();}
});

test('backfill: word search after copy: prefix, two-letter exact, normalized phone', OPTIONS,async()=>{
 resetSearchModeCache();
 const {db,pool,store}=await open();
 try {
  const email='search@example.test',key=mailboxKey(email);
  await seed(store,db,email,5);
  await setMode(db,'dual');await backfillRun({query:pool,batchSize:10,maxMs:60000});
  const hit=async term=>(await db.query("SELECT uid FROM a2z_private.mail_search_v2 WHERE mailbox_key=$1 AND to_tsvector('simple',body) @@ to_tsquery('simple',$2) ORDER BY uid",[key,term])).rows.map(r=>Number(r.uid));
  assert.deepEqual(await hit('inv:*'),[1,2,3,4,5],'"inv" prefix finds invoice');
  assert.deepEqual(await hit('in'),[],'two-letter term has no prefix match');
  assert.deepEqual(await hit('5551234567'),[1,2,3,4,5],'normalized phone');
  assert.deepEqual(await hit('ab1234x'),[1,2,3,4,5],'part number joined form');
 } finally {await db.close();}
});

test('backfill copies nothing unless search_mode is dual', OPTIONS,async()=>{
 resetSearchModeCache();
 const {db,pool,store}=await open();
 try {
  const email='mode-gate@example.test',key=mailboxKey(email);
  await seed(store,db,email,20);
  for (const mode of ['old','v2']) {
   await setMode(db,mode);
   const step=await backfillStep({query:pool,batchSize:10});
   assert.deepEqual([step.copied,step.skipped,step.complete,step.blocked],[0,0,false,'mode'],`mode ${mode} is blocked`);
   const run=await backfillRun({query:pool,batchSize:10,maxMs:60000});
   assert.equal(run.blocked,'mode',`run stops at once in ${mode}`);
   assert.equal(run.copied,0);
  }
  assert.equal(await count(db,'mail_search_v2',email),0,'no v2 rows copied in old or v2 mode');
  assert.equal(key.length,64);
 } finally {await db.close();}
});

test('a removal is not resurrected by a later backfill step', OPTIONS,async()=>{
 resetSearchModeCache();
 const {db,pool,store}=await open();
 try {
  const email='no-resurrect@example.test',key=mailboxKey(email);
  await seed(store,db,email,10);
  await setMode(db,'dual');
  await backfillStep({query:pool,batchSize:10});
  // Removal takes the same folder row lock the backfill batch takes (FOR SHARE), so it cannot interleave.
  const statements=[];
  const logged={query:pool.query,connect:async()=>{const client=await pool.connect();return {query:(sql,params)=>{statements.push(String(sql));return client.query(sql,params);},release:()=>client.release()};}};
  const removed=await archiveStore({pool:logged}).removeMessage(email,{id:'INBOX:2:5'});
  assert.equal(removed,1);
  const lockIndex=statements.findIndex(sql=>/FOR UPDATE/.test(sql)&&/mail_search_folders/.test(sql));
  assert.ok(lockIndex>=0&&lockIndex<statements.findIndex(sql=>/DELETE FROM a2z_private\.mail_search_messages/.test(sql)),'folder lock is taken before any delete');
  await backfillRun({query:pool,batchSize:10,maxMs:60000});
  const left=(await db.query('SELECT uid FROM a2z_private.mail_search_v2 WHERE mailbox_key=$1 AND uid=5',[key])).rows.length;
  assert.equal(left,0,'removed uid 5 is not copied back into v2');
  assert.equal(await count(db,'mail_search_messages',email),9);
 } finally {await db.close();}
});
