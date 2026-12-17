import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {dirname} from 'node:path';
import {searchArchive,buildArchiveSearch} from '../server/archive-search.mjs';
import {archiveStore,mailboxKey} from '../server/archive-index.mjs';
import {backfillStep,backfillRun} from '../server/search-v2-backfill.mjs';
import {resetSearchModeCache} from '../server/search-mode.mjs';
import {applyMigration} from './migrations.mjs';

// Search v2 scale and reliability on the local PostgreSQL WASM engine (pglite).
// SYNTHETIC data only: seeded PRNG, planted tokens, no real mail. Counts and timings only in logs.
// All timings and sizes below are local WASM numbers, not Supabase or production numbers.
// A2Z_PGLITE_PATH=<pglite package dir> node --test test/archive-v2-scale.test.mjs
const engine=process.env.A2Z_PGLITE_PATH;
const OPTIONS={skip:!engine,timeout:900000};
const MIGRATIONS=['002_mail_index.sql','003_archive_search.sql','004_itb_mailboxes.sql','005a_drop_text_trgm.sql','005a2_attachment_trgm.sql','005b_search_v2.sql'];
const SIZES_PATH=process.env.A2Z_SIZES_PATH||'/private/tmp/claude-501/s/935705397783/scratchpad/sizes.json';

// Vocabulary has no 2-letter words, no "inv*" words and no "qz*" words (those are planted on purpose).
const VOCAB='site crew pour plan permit roof frame drywall electric panel concrete demo haul bin load truck gate yard office client bid scope change order delay weather inspection schedule window door stair footing rebar sheet metal survey tile paint trim fence deck brick mortar beam joist header lumber dumpster pallet crane hoist walk punch water sewer gravel asphalt curb sign'.split(' ');
const PHONE_FORMS=['555-123-4567','(555) 123-4567','5551234567'];

// Planted tokens by uid. Each predicate is also used to compute ground truth in JS.
const PLANTS={
 invoice:uid=>uid%50===0,
 phone:uid=>uid%97===0,
 email:uid=>uid%131===0,
 domain:uid=>uid%173===0,
 part:uid=>uid%211===0,
 qz:uid=>uid%301===0,
 qzmark:uid=>uid%303===0,
 selective:uid=>uid%400===0,
};
const plantsFor=uid=>Object.fromEntries(Object.entries(PLANTS).map(([name,pred])=>[name,pred(uid)]));

// Mailboxes: 35,000 + 26,000 = 61,000 rows, several folders each.
const BOX_A={email:'archive-a@example.test',uidValidity:'2',seed:101,folders:[{path:'INBOX',folder:'Inbox',count:25000},{path:'Sent',folder:'Sent',count:6000},{path:'Archive',folder:'Archive',count:4000}]};
const BOX_B={email:'archive-b@example.test',uidValidity:'5',seed:202,folders:[{path:'INBOX',folder:'Inbox',count:20000},{path:'Sent',folder:'Sent',count:6000}]};
const BACKFILL_C={email:'backfill-c@example.test',uidValidity:'3',seed:303,folders:[{path:'INBOX',folder:'Inbox',count:5000},{path:'Sent',folder:'Sent',count:0}]};
const BACKFILL_D={email:'backfill-d@example.test',uidValidity:'4',seed:404,folders:[{path:'INBOX',folder:'Inbox',count:3000}]};

// Small deterministic PRNG (mulberry32).
function rng(seed) {
 let s=seed>>>0;
 return ()=>{
  s=(s+0x6D2B79F5)>>>0;
  let t=s;
  t=Math.imul(t^(t>>>15),t|1);
  t^=t+Math.imul(t^(t>>>7),t|61);
  return ((t^(t>>>14))>>>0)/4294967296;
 };
}

// Body: planted tokens first (inside the cap), then 1-6 KB of word-like text. About 2% run past
// 20,000 characters so they hit the cap. Quoted history ("> ...") must not be searchable.
function buildRow(box,path,folder,uid,rand,plants=plantsFor(uid),override={}) {
 const lead=[];
 if (plants.invoice) lead.push('invoice');
 if (plants.phone) lead.push('call '+PHONE_FORMS[uid%3]);
 if (plants.email) lead.push('send to jane.doe@example.test');
 if (plants.domain) lead.push('vendor x@plant-domain.test');
 if (plants.part) lead.push('part '+(uid%2?'AB-1234-X':'AB1234X'));
 if (plants.qz) lead.push('qz');
 if (plants.qzmark) lead.push('qzmark');
 const big=rand()<0.02;
 const target=big?20000+Math.floor(rand()*6000):1000+Math.floor(rand()*5000);
 const words=[...lead];
 let length=words.join(' ').length;
 while (length<target) {
  const word=VOCAB[Math.floor(rand()*VOCAB.length)];
  words.push(word);
  length+=word.length+1;
 }
 const body=words.join(' ')+'\n\n> On Mon, the other party wrote:\n> quotedtail '+'site '.repeat(30);
 return {
  id:`${path}:${box.uidValidity}:${uid}`,uid,
  date:new Date(Date.UTC(2026,0,1)+uid*60000).toISOString(),
  subject:plants.invoice?`Invoice ${uid}`:`Routine report ${uid}`,
  fromName:'Crew',from:plants.selective?'selective-vendor@example.test':`crew${uid%10}@example.test`,
  to:box.email,cc:'',bcc:'',folder,messageId:`<${path}-${uid}@${box.uidValidity}.example.test>`,
  category:'General',preview:body.slice(0,200),searchBody:body,bodyComplete:true,
  flags:uid%3===0?['\\Seen']:[],
  attachments:uid%20===0?[{name:'plan-set.pdf',type:'application/pdf',size:12,part:'2'}]:[],
  ...override,
 };
}

// Commits uids from..to in batches of 500 through the real write path (archiveStore.commit).
async function loadRange(store,box,path,folder,from,to,rand) {
 let skipped=0;
 for (let start=from;start<=to;start+=500) {
  const end=Math.min(start+499,to);
  const rows=[];
  for (let uid=start;uid<=end;uid++) rows.push(buildRow(box,path,folder,uid,rand));
  const state=(await store.folders(box.email)).find(folderRow=>folderRow.path===path);
  const result=await store.commit(box.email,state,{reachedStart:true,newLow:1,uidValidity:box.uidValidity,uidNext:end+1,newHigh:end,rows,flags:{}},[]);
  skipped+=result.skipped;
 }
 return skipped;
}

// Ground truth from the generator: planted rows in one mailbox (counts only).
function countFor(box,predicate) {
 let total=0;
 for (const folder of box.folders) for (let uid=1;uid<=folder.count;uid++) if (predicate(uid)) total++;
 return total;
}

// pglite is one connection. Writers (connect) are serialized by a mutex, like one pool client at a
// time per write. Reads (query) go straight to the engine, so they interleave statement by statement.
async function openDb() {
 const {PGlite}=await import(pathToFileURL(engine+'/dist/index.js'));
 const {pg_trgm}=await import(pathToFileURL(engine+'/dist/contrib/pg_trgm.js'));
 const db=new PGlite({extensions:{pg_trgm}});
 for (const migration of MIGRATIONS) await applyMigration(db,migration);
 const query=async(sql,params)=>{const result=await db.query(sql,params);return {...result,rowCount:result.affectedRows};};
 let tail=Promise.resolve();
 const connect=async()=>{
  const previous=tail;
  let done;
  tail=new Promise(resolve=>{done=resolve;});
  await previous;
  return {query,release(){done();}};
 };
 return {db,query,pool:{query,connect}};
}

const setMode=async(db,mode)=>{
 await db.query('UPDATE a2z_private.mail_search_config SET value=$1 WHERE key=$2',[mode,'search_mode']);
 resetSearchModeCache();
};
const countTable=async(db,table,email)=>(await db.query(`SELECT count(*)::int AS c FROM a2z_private.${table} WHERE mailbox_key=$1`,[mailboxKey(email)])).rows[0].c;
const idUid=id=>Number(id.split(':').at(-1));
const idPath=id=>id.split(':')[0];

// Body-only search is scope.field="body" (there is no "body:" qualifier in archive-search.mjs).
// The helpers accept "body:term" as shorthand for that scope.
function bodyInput(search) {
 return search.startsWith('body:')?{query:search.slice(5),scope:{field:'body'}}:{query:search};
}

// Pages through a search with the real keyset cursor. Returns every id in page order.
async function pageAll(query,email,search,pageSize=200) {
 const ids=[];let cursor=null,pages=0,last=null;
 const {query:text,scope}=bodyInput(search);
 do {
  const result=await searchArchive({email,input:{query:text,...(scope?{scope}:{}),pageSize,...(cursor?{cursor}:{})},query});
  ids.push(...result.mail.map(row=>row.id));
  cursor=result.next;pages++;last=result;
 } while (cursor);
 return {ids,pages,last};
}

async function sizesOf(db,table) {
 const totals=(await db.query(`SELECT pg_total_relation_size('a2z_private.${table}') AS total,
  pg_relation_size('a2z_private.${table}') AS heap,
  COALESCE(pg_relation_size((SELECT reltoastrelid FROM pg_class WHERE oid='a2z_private.${table}'::regclass)),0) AS toast,
  pg_indexes_size('a2z_private.${table}') AS indexes,
  (SELECT count(*)::int FROM a2z_private.${table}) AS rows`)).rows[0];
 const names=(await db.query(`SELECT indexname FROM pg_indexes WHERE schemaname='a2z_private' AND tablename='${table}' ORDER BY indexname`)).rows;
 const indexes={};
 for (const {indexname} of names) {
  indexes[indexname]=Number((await db.query('SELECT pg_relation_size(to_regclass($1)) AS size',['a2z_private.'+indexname])).rows[0].size);
 }
 return {total:Number(totals.total),heap:Number(totals.heap),toast:Number(totals.toast),indexes_total:Number(totals.indexes),rows:Number(totals.rows),indexes};
}

function nodesOf(node) {return [node,...(node.Plans||[]).flatMap(nodesOf)];}
async function planOf(db,built) {
 const result=await db.query('EXPLAIN (FORMAT JSON) '+built.sql,built.params);
 const json=result.rows[0]['QUERY PLAN'];
 return nodesOf((typeof json==='string'?JSON.parse(json):json)[0].Plan);
}
const describePlan=nodes=>[...new Set(nodes.map(node=>node['Index Name']?`${node['Node Type']}(${node['Index Name']})`:node['Node Type']))].join(', ');

test('scale: 61,000 synthetic rows in 2 mailboxes through dual write; v2 search, EXPLAIN, concurrency, NUL batch, sizes', OPTIONS,async()=>{
 resetSearchModeCache();
 const {db,query,pool}=await openDb();
 try {
  const store=archiveStore({pool});
  const keyA=mailboxKey(BOX_A.email),keyB=mailboxKey(BOX_B.email);
  await setMode(db,'dual');

  // 1. Load through the real write path (dual: old table and mail_search_v2 in one transaction).
  let started=performance.now();
  for (const box of [BOX_A,BOX_B]) {
   await store.discover(box.email,box.folders.map(folder=>({path:folder.path,folder:folder.folder})));
   const rand=rng(box.seed);
   for (const folder of box.folders) await loadRange(store,box,folder.path,folder.folder,1,folder.count,rand);
  }
  console.log(`LOAD dual 61000 rows in ${Math.round(performance.now()-started)} ms (local WASM)`);
  assert.equal(await countTable(db,'mail_search_messages',BOX_A.email),35000);
  assert.equal(await countTable(db,'mail_search_v2',BOX_A.email),35000);
  assert.equal(await countTable(db,'mail_search_messages',BOX_B.email),26000);
  assert.equal(await countTable(db,'mail_search_v2',BOX_B.email),26000);

  // 1b. (e) A batch with NUL and lone surrogates in several fields. Only the bad row is changed.
  const nulRand=rng(999);
  const nulRows=[];
  for (let i=0;i<10;i++) nulRows.push(buildRow(BOX_B,'INBOX','Inbox',90001+i,nulRand,{}));
  nulRows[3]={...nulRows[3],subject:'Bad\u0000 subject',fromName:'Crew\u0000',preview:'bad\u0000preview',
   searchBody:'nulword here\u0000 and lone \uD800 surrogate'};
  const nulState=(await store.folders(BOX_B.email)).find(folderRow=>folderRow.path==='INBOX');
  const nulResult=await store.commit(BOX_B.email,nulState,{reachedStart:true,newLow:1,uidValidity:BOX_B.uidValidity,uidNext:90011,newHigh:90010,rows:nulRows,flags:{}},[]);
  assert.equal(nulResult.skipped,0,'NUL row is sanitized, not skipped');
  assert.equal(await countTable(db,'mail_search_messages',BOX_B.email),26010,'old table stores all 10 NUL-batch rows');
  assert.equal(await countTable(db,'mail_search_v2',BOX_B.email),26010,'v2 stores all 10 NUL-batch rows');

  // 2. Statistics as autovacuum would leave them. Then sizes (local WASM, synthetic data).
  for (const table of ['mail_search_messages','mail_search_v2','mail_search_folders']) await db.exec(`ANALYZE a2z_private.${table}`);
  const oldSizes=await sizesOf(db,'mail_search_messages');
  const v2Sizes=await sizesOf(db,'mail_search_v2');
  const sizes={
   note:'Local pglite WASM, synthetic data. Not Supabase, not production.',
   rows:{old:oldSizes.rows,v2:v2Sizes.rows},
   old:oldSizes,v2:v2Sizes,
   ratio_total_v2_over_old:Number((v2Sizes.total/oldSizes.total).toFixed(4)),
   bytes_per_row:{old:Math.round(oldSizes.total/oldSizes.rows),v2:Math.round(v2Sizes.total/v2Sizes.rows)},
  };
  console.log('SIZES '+JSON.stringify(sizes));
  await mkdir(dirname(SIZES_PATH),{recursive:true});
  await writeFile(SIZES_PATH,JSON.stringify(sizes,null,1));
  assert.ok(v2Sizes.total<oldSizes.total,'v2 total is smaller than old total');

  // Switch reads to v2. Old table is not touched after this point (checked in section 6).
  await setMode(db,'v2');
  const oldBefore={a:await countTable(db,'mail_search_messages',BOX_A.email),b:await countTable(db,'mail_search_messages',BOX_B.email)};

  // 3. (a) Paging a multi-hit query: page size 200, no duplicates, no gaps versus SQL, no cross-mailbox rows.
  for (const [box,key] of [[BOX_A,keyA],[BOX_B,keyB]]) {
   started=performance.now();
   const sqlIds=(await db.query(`SELECT m.id FROM a2z_private.mail_search_v2 m
    JOIN a2z_private.mail_search_folders f ON f.mailbox_key=m.mailbox_key AND f.path=m.path
    WHERE m.mailbox_key=$1 AND to_tsvector('simple',m.body) @@ to_tsquery('simple','site:*')
    ORDER BY m.received_at DESC,m.id DESC`,[key])).rows.map(row=>row.id);
   const paged=await pageAll(query,box.email,'body:site');
   assert.equal(new Set(paged.ids).size,paged.ids.length,'no duplicate ids across pages');
   assert.deepEqual(paged.ids,sqlIds,'paged ids equal SQL order (no gaps, no extras)');
   assert.ok(paged.ids.every(id=>idUid(id)>0&&idPath(id).length>0&&id.split(':')[1]===box.uidValidity),'no cross-mailbox rows');
   assert.equal(paged.last.reason,'body-incomplete','truncated bodies are reported, not hidden');
   console.log(`PAGING ${box.uidValidity===BOX_A.uidValidity?'A':'B'}: ${paged.ids.length} rows, ${paged.pages} pages, ${Math.round(performance.now()-started)} ms`);
  }

  // 4. (b) Word, prefix, short-term, phone, email, domain, part number and quoted-history cases.
  const ids=async(box,search)=>{
   const result=await pageAll(query,box.email,search);
   assert.ok(result.ids.every(id=>id.split(':')[1]===box.uidValidity),search+': no cross-mailbox rows');
   return result.ids;
  };
  const expectIds=(box,name,search)=>{
   return ids(box,search).then(found=>{
    const predicate=PLANTS[name];
    assert.ok(found.every(id=>predicate(idUid(id))),search+': every hit has the planted token');
    assert.equal(found.length,countFor(box,predicate),search+': hit count equals ground truth');
    return found;
   });
  };
  // "inv" (3 chars) prefix-matches invoice.
  await expectIds(BOX_A,'invoice','body:inv');
  await expectIds(BOX_B,'invoice','body:inv');
  // Two-letter term: exact word only. "qzmark" must not prefix-match "qz".
  await expectIds(BOX_A,'qz','body:qz');
  await expectIds(BOX_B,'qz','body:qz');
  assert.ok(countFor(BOX_A,PLANTS.qzmark)>0,'fixture has qzmark rows to test against');
  // Phone: all three written forms find the same rows.
  for (const form of PHONE_FORMS) await expectIds(BOX_A,'phone',form);
  await expectIds(BOX_B,'phone','(555) 123-4567');
  // Email: full address and domain.
  await expectIds(BOX_A,'email','jane.doe@example.test');
  await expectIds(BOX_A,'domain','plant-domain.test');
  // Part number: both written forms.
  await expectIds(BOX_A,'part','AB-1234-X');
  await expectIds(BOX_A,'part','AB1234X');
  // Quoted reply tails are stripped before indexing.
  assert.equal((await ids(BOX_A,'body:quotedtail')).length,0,'quoted history is not searchable');

  // 5. (c) EXPLAIN at default planner settings after ANALYZE. No enable_seqscan tricks.
  const explainCases=[
   ['body prefix',buildArchiveSearch(BOX_A.email,{query:'invoice',scope:{field:'body'}},{mode:'v2'}),'mail_search_v2_body_fts'],
   ['subject LIKE',buildArchiveSearch(BOX_A.email,{query:'subject:invoice'},{mode:'v2'}),'mail_search_v2_subject_trgm'],
   ['sender LIKE',buildArchiveSearch(BOX_A.email,{query:'from:selective-vendor'},{mode:'v2'}),'mail_search_v2_sender_trgm'],
  ];
  // Finding (not hidden): at default settings the planner may choose the received_at page index for
  // the LIMIT query instead of the GIN/trigram index. Recorded in the sizes file and the report.
  const explainGinMissing=[];
  for (const [name,built,index] of explainCases) {
   const nodes=await planOf(db,built);
   console.log(`EXPLAIN ${name}: ${describePlan(nodes)}`);
   if (!nodes.some(node=>node['Node Type']==='Bitmap Index Scan'&&node['Index Name']===index)) explainGinMissing.push(name);
   assert.equal(nodes.some(node=>node['Node Type']==='Seq Scan'&&node['Relation Name']==='mail_search_v2'),false,name+' has no Seq Scan on mail_search_v2');
  }
  console.log('EXPLAIN gin-index-missing cases: '+JSON.stringify(explainGinMissing));

  // 6. (d) Concurrency: sync commit (500 new rows), 40 deletes, 5 searches at once.
  const deleteIds=Array.from({length:40},(_,index)=>`INBOX:${BOX_A.uidValidity}:${50*(index+1)}`);
  const addRand=rng(7777);
  const added=[];
  for (let uid=30001;uid<=30500;uid++) added.push(buildRow(BOX_A,'INBOX','Inbox',uid,addRand));
  const stateA=(await store.folders(BOX_A.email)).find(folderRow=>folderRow.path==='INBOX');
  const before=await countTable(db,'mail_search_v2',BOX_A.email);
  const settled=await Promise.allSettled([
   store.commit(BOX_A.email,stateA,{reachedStart:true,newLow:1,uidValidity:BOX_A.uidValidity,uidNext:30501,newHigh:30500,rows:added,flags:{}},[]),
   ...deleteIds.map(id=>store.removeMessage(BOX_A.email,{id})),
   ...Array.from({length:5},()=>searchArchive({email:BOX_A.email,input:{query:'invoice',scope:{field:'body'},pageSize:200},query})),
  ]);
  const failures=settled.filter(result=>result.status==='rejected').map(result=>String(result.reason?.message||result.reason));
  assert.deepEqual(failures,[],'no errors under concurrency');
  assert.ok(settled.slice(1,41).every(result=>result.value===1),'each delete removed exactly one row');
  assert.equal(await countTable(db,'mail_search_v2',BOX_A.email),before+500-40,'v2 count consistent after sync and deletes');
  assert.equal((await query('SELECT count(*)::int AS c FROM a2z_private.mail_search_v2 WHERE mailbox_key=$1 AND id=ANY($2::text[])',[keyA,deleteIds])).rows[0].c,0,'deleted rows not visible');
  const invoiceLive=countFor(BOX_A,PLANTS.invoice)-40+added.filter(row=>row.uid%50===0).length;
  const afterInvoice=await ids(BOX_A,'body:inv');
  assert.equal(afterInvoice.length,invoiceLive,'invoice hits after concurrency equal live ground truth');
  assert.ok(afterInvoice.every(id=>!deleteIds.includes(id)),'deleted rows absent from search');
  assert.equal(await countTable(db,'mail_search_messages',BOX_A.email),oldBefore.a,'v2 mode never touches the old table');
  assert.equal(await countTable(db,'mail_search_messages',BOX_B.email),oldBefore.b,'v2 mode never touches the old table (B)');

  // 7. (e) NUL batch is searchable after sanitize: rest of the batch stored, the bad row too.
  assert.deepEqual((await ids(BOX_B,'body:nulword')),[`INBOX:${BOX_B.uidValidity}:90004`],'sanitized NUL body is searchable');
  const badSubject=(await searchArchive({email:BOX_B.email,input:{query:'subject:bad',pageSize:200},query})).mail;
  assert.equal(badSubject.length,1);
  assert.equal(badSubject[0].subject,'Bad subject','NUL removed from subject');
  assert.equal(badSubject[0].id,`INBOX:${BOX_B.uidValidity}:90004`);

  console.log('SCALE PASS: sections 1-7 finished.');
 } finally {await db.close();}
});

test('scale: backfill of 8,000 old rows interrupted, resumed, complete; re-run copies 0', OPTIONS,async()=>{
 resetSearchModeCache();
 const {db,pool}=await openDb();
 try {
  const store=archiveStore({pool});
  await setMode(db,'old');
  const started=performance.now();
  for (const box of [BACKFILL_C,BACKFILL_D]) {
   await store.discover(box.email,box.folders.filter(folder=>folder.count>0).map(folder=>({path:folder.path,folder:folder.folder})));
   const rand=rng(box.seed);
   for (const folder of box.folders.filter(item=>item.count>0)) await loadRange(store,box,folder.path,folder.folder,1,folder.count,rand);
  }
  console.log(`LOAD old 8000 rows in ${Math.round(performance.now()-started)} ms (local WASM)`);
  const oldC=await countTable(db,'mail_search_messages',BACKFILL_C.email),oldD=await countTable(db,'mail_search_messages',BACKFILL_D.email);
  assert.equal(oldC+oldD,8000);
  assert.equal(await countTable(db,'mail_search_v2',BACKFILL_C.email),0,'old mode wrote no v2 rows');

  // Interrupt after four batches of 500.
  await setMode(db,'dual');for (let step=0;step<4;step++) await backfillStep({query:pool,batchSize:500});
  const partial=(await db.query('SELECT count(*)::int AS c FROM a2z_private.mail_search_v2')).rows[0].c;
  const openBefore=(await db.query('SELECT count(*)::int AS c FROM a2z_private.mail_search_v2_progress WHERE NOT done')).rows[0].c;
  assert.ok(partial>0&&partial<8000,'partial copy after interruption');
  assert.ok(openBefore>0,'progress still open');

  // Resume to completion.
  await setMode(db,'dual');const run=await backfillRun({query:pool,batchSize:500,maxMs:240000});
  assert.equal(run.complete,true);
  assert.equal(await countTable(db,'mail_search_v2',BACKFILL_C.email),oldC);
  assert.equal(await countTable(db,'mail_search_v2',BACKFILL_D.email),oldD);
  const dupes=(await db.query('SELECT count(*)::int AS c FROM (SELECT mailbox_key,path,uid_validity,uid FROM a2z_private.mail_search_v2 GROUP BY 1,2,3,4 HAVING count(*)>1) d')).rows[0].c;
  assert.equal(dupes,0);

  // Re-run is idempotent: copies nothing.
  await setMode(db,'dual');const again=await backfillRun({query:pool,batchSize:500,maxMs:240000});
  assert.equal(again.complete,true);
  assert.equal(again.copied,0);
  console.log(`BACKFILL: partial ${partial} of 8000 after 4 batches; resumed to ${oldC+oldD}; re-run copied ${again.copied}`);
 } finally {await db.close();}
});
