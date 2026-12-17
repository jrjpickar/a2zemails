import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {cleanText,cleanDeep} from '../server/text-sanitize.mjs';
import {searchArchive} from '../server/archive-search.mjs';
import {archiveStore,mailboxKey} from '../server/archive-index.mjs';
import {postgresIndexStore} from '../server/intel/postgres-index-store.mjs';
import {applyMigration} from './migrations.mjs';

// Unit tests for the shared write-path sanitizer. Synthetic data only.
test('cleanText removes NUL and lone surrogates, keeps valid pairs', () => {
 assert.equal(cleanText('a\u0000b'),'ab');
 assert.equal(cleanText('x\uD800y'),'xy','lone high surrogate removed');
 assert.equal(cleanText('x\uDC00y'),'xy','lone low surrogate removed');
 assert.equal(cleanText('\uD800𐀀'),'𐀀','only the orphan high surrogate removed');
 assert.equal(cleanText('ok 😀 ok'),'ok 😀 ok','valid emoji pair kept');
 assert.equal(cleanText('café'),'café','accents untouched');
 assert.equal(cleanText('a�b'),'a�b','no U+FFFD substitution');
 assert.equal(cleanText(42),42);
 assert.equal(cleanText(null),null);
});

test('cleanDeep cleans nested values and keys without mutating input', () => {
 const input={'k\u0000ey':{inner:'v\u0000al','list':['a\u0000',1,true,null,{'d\uDC00':'😀'}]},n:7};
 const before=JSON.stringify(input);
 const out=cleanDeep(input);
 assert.deepEqual(out,{key:{inner:'val',list:['a',1,true,null,{d:'😀'}]},n:7});
 assert.equal(JSON.stringify(input),before,'input unchanged');
 assert.notEqual(out,input);
 assert.deepEqual(cleanDeep(['x\u0000y','z']),['xy','z']);
 const date=new Date(0);
 assert.equal(cleanDeep(date),date,'non-plain objects pass through');
});

// Real PostgreSQL via local pglite, as in test/archive-scale.test.mjs.
const engine=process.env.A2Z_PGLITE_PATH;
test('real PostgreSQL: NUL and surrogates stripped on write; bad rows skipped without failing batch',{skip:!engine,timeout:120000},async()=>{
 const {PGlite}=await import(pathToFileURL(engine+'/dist/index.js'));
 const {pg_trgm}=await import(pathToFileURL(engine+'/dist/contrib/pg_trgm.js'));
 const db=new PGlite({extensions:{pg_trgm}});
 const originalWarn=console.warn,warnings=[];
 try {
  for (const migration of ['002_mail_index.sql','003_archive_search.sql','004_itb_mailboxes.sql','005a_drop_text_trgm.sql','005a2_attachment_trgm.sql']) await applyMigration(db,migration);
  const query=async(sql,params)=>{const result=await db.query(sql,params);return {...result,rowCount:result.affectedRows};};
  const pool={query,async connect(){return {query,release(){}};}};
  const store=archiveStore({pool});
  const email='nul-sanitize@example.test',key=mailboxKey(email);
  const state=async()=>{await store.discover(email,[{path:'INBOX',folder:'Inbox'}]);return (await store.folders(email))[0];};
  const complete={reachedStart:true,newLow:1,uidValidity:'1',uidNext:2,newHigh:1};

  // 1. NUL and lone surrogates in every text field, including attachment name, messageId and project.
  const dirty={id:'INBOX:1:1',uid:1,date:'2026-03-01T00:00:00.000Z',subject:'Zebra\u0000Invoice\uD800',fromName:'Ana\u0000Lee',from:'analee\u0000@example.test',
   to:'to\u0000one@example.test',cc:'cc\uDC00@example.test',bcc:'',folder:'Inbox',messageId:'<m\u0000id@example.test>',category:'Bids',
   project:'Alpha\u0000Site',preview:'preview\u0000text',searchBody:'Quartz\u0000Harbor body 😀 text',bodyComplete:true,flags:['\\Seen'],
   attachments:[{name:'plan\u0000set.pdf',type:'application/pdf',size:12,part:'2'}]};
  await store.commit(email,await state(),{...complete,rows:[dirty]},[]);
  const stored=(await db.query('SELECT data::text AS data,terms::text AS terms FROM a2z_private.mail_search_messages WHERE mailbox_key=$1',[key])).rows;
  assert.equal(stored.length,1,'row with NUL inserted');
  assert.ok(!stored[0].data.includes('\u0000')&&!stored[0].terms.includes('\u0000'),'no NUL in stored jsonb');
  assert.ok(!/[\uD800-\uDFFF]/.test(stored[0].data.replace(/[😀]/g,'')),'no lone surrogate in stored data');
  assert.ok(stored[0].data.includes('planset.pdf'),'attachment name cleaned');
  assert.ok(stored[0].data.includes('<mid@example.test>'),'messageId cleaned');
  assert.ok(stored[0].data.includes('AlphaSite'),'project cleaned');
  assert.ok(stored[0].terms.includes('quartzharbor'),'body term cleaned, NUL removed inline');
  assert.ok(stored[0].terms.includes('😀'),'valid emoji pair kept');
  assert.equal((await searchArchive({email,input:{query:'"quartzharbor"'},query})).mail.length,1,'search finds cleaned body');
  assert.equal((await searchArchive({email,input:{query:'subject:zebrainvoice'},query})).mail.length,1,'search finds cleaned subject');
  assert.equal((await searchArchive({email,input:{query:'from:analee'},query})).mail.length,1,'search finds cleaned sender');

  // 2. Batch of 5 where one row cannot be read: 4 stored, cursor advances, count-only warning.
  const batchEmail='batch-skip@example.test';
  await store.discover(batchEmail,[{path:'INBOX',folder:'Inbox'}]);
  const batchState=(await store.folders(batchEmail))[0];
  const good=uid=>({id:'INBOX:2:'+uid,uid,date:'2026-03-02T00:00:00.000Z',subject:'Synthetic private subject '+uid,fromName:'Synthetic',from:'s@example.test',
   folder:'Inbox',flags:[],preview:'synthetic preview',searchBody:'synthetic body',bodyComplete:true});
  const unreadable=Object.defineProperty(good(3),'preview',{enumerable:true,get(){throw new Error('unreadable synthetic row');}});
  const rows=[good(1),good(2),unreadable,good(4),good(5)];
  console.warn=(...args)=>warnings.push(args);
  const result=await store.commit(batchEmail,batchState,{uidValidity:'2',uidNext:6,newHigh:5,newLow:1,reachedStart:true,rows},[]);
  console.warn=originalWarn;
  assert.equal(result.skipped,1);
  assert.deepEqual(warnings,[['[Archive sync] skipped',1,'message(s)']]);
  assert.ok(!JSON.stringify(warnings).includes('Synthetic'),'warning has no message content');
  assert.equal((await db.query('SELECT count(*)::int AS n FROM a2z_private.mail_search_messages WHERE mailbox_key=$1',[mailboxKey(batchEmail)])).rows[0].n,4);
  assert.equal(Number((await store.folders(batchEmail))[0].high_uid),5,'cursor advanced');

  // 3. Database-level data error (bigint out of range) in bulk insert: savepoint retry skips only that row.
  warnings.length=0;
  const overflowEmail='overflow-skip@example.test';
  await store.discover(overflowEmail,[{path:'INBOX',folder:'Inbox'}]);
  const overflowState=(await store.folders(overflowEmail))[0];
  const overflowRows=[good(1),good(2),{...good(9),uid:1e21},good(4),good(5)];
  console.warn=(...args)=>warnings.push(args);
  const second=await store.commit(overflowEmail,overflowState,{uidValidity:'2',uidNext:6,newHigh:5,newLow:1,reachedStart:true,rows:overflowRows},[]);
  console.warn=originalWarn;
  assert.equal(second.skipped,1,'data error row skipped via savepoint');
  assert.deepEqual(warnings,[['[Archive sync] skipped',1,'message(s)']]);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM a2z_private.mail_search_messages WHERE mailbox_key=$1',[mailboxKey(overflowEmail)])).rows[0].n,4);

  // 4. Healthy batch: no skips, no warning.
  warnings.length=0;
  const healthyEmail='healthy@example.test';
  await store.discover(healthyEmail,[{path:'INBOX',folder:'Inbox'}]);
  console.warn=(...args)=>warnings.push(args);
  const healthy=await store.commit(healthyEmail,(await store.folders(healthyEmail))[0],{uidValidity:'1',uidNext:3,newHigh:2,newLow:1,reachedStart:true,rows:[good(1),good(2)]},[]);
  console.warn=originalWarn;
  assert.equal(healthy.skipped,0);
  assert.deepEqual(warnings,[]);

  // 5. Index store JSON write path strips NUL before jsonb.
  const indexStore=postgresIndexStore({pool});
  await indexStore.write('idx@example.test','entry',{note:'x\u0000y',nested:{'k\u0000':['z\uD800']}},null);
  const idx=(await db.query('SELECT data::text AS data FROM a2z_private.mail_index')).rows[0].data;
  assert.ok(!idx.includes('\\u0000')&&!idx.includes('\\ud800'),'mail_index jsonb clean');
  assert.ok(idx.includes('"xy"')&&idx.includes('"k"'),'mail_index values kept without NUL');
 } finally {
  console.warn=originalWarn;
  await db.close();
 }
});
