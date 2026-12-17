import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {searchArchive,buildArchiveSearch} from '../server/archive-search.mjs';
import {archiveStore,mailboxKey,syncArchive,archiveTerms,archiveRunState} from '../server/archive-index.mjs';
import {findItbMailboxBatch} from '../server/itb-mailboxes.mjs';
import {applyMigration} from './migrations.mjs';

// Optional local PostgreSQL WASM harness. No dependency added to the application.
// A2Z_PGLITE_PATH=/tmp/a2z-postgres-validation/node_modules/@electric-sql/pglite node --test test/archive-scale.test.mjs
const engine=process.env.A2Z_PGLITE_PATH;
test('real PostgreSQL: 40,050 archive messages, SQL paging, tenant isolation, sync transactions and RLS',{skip:!engine,timeout:240000},async()=>{
 const {PGlite}=await import(pathToFileURL(engine+'/dist/index.js'));
 const {pg_trgm}=await import(pathToFileURL(engine+'/dist/contrib/pg_trgm.js'));
 const db=new PGlite({extensions:{pg_trgm}});
 try {
  for (const migration of ['002_mail_index.sql','003_archive_search.sql','004_itb_mailboxes.sql','005a_drop_text_trgm.sql','005a2_attachment_trgm.sql']) await applyMigration(db,migration);
  const indexes=await db.query("SELECT indexname FROM pg_indexes WHERE schemaname='a2z_private' AND tablename='mail_search_messages'");
  assert.equal(indexes.rows.some(row=>row.indexname==='mail_search_text_trgm'),false,'005a drops the 115 MB text index');
  assert.equal(indexes.rows.some(row=>row.indexname==='mail_search_attachment_trgm'),true,'005a2 adds attachment trigram index');
  const email='archive@example.test',other='other@example.test',key=mailboxKey(email);
  const query=async(sql,params)=>{
   const result=await db.query(sql,params);
   return {...result,rowCount:result.affectedRows};
  };
  const pool={query,async connect(){return {query,release(){}};}};
  const store=archiveStore({pool});
  const lease1=archiveRunState({pool}),lease2=archiveRunState({pool});
  assert.equal((await lease1.claim()).acquired,true);
  assert.equal((await lease2.claim()).acquired,false);
  await lease1.checkpoint(email);await lease1.release();
  assert.equal((await lease2.claim()).cursor,key);await lease2.release();
  await store.discover(email,[{path:'Archive',folder:'Archive'}]);
  await store.discover(other,[{path:'Archive',folder:'Archive'}]);
  await store.discover('fair@example.test',[{path:'a',folder:'A'},{path:'b',folder:'B'}]);
  const firstAttempt=(await store.folders('fair@example.test'))[0];
  await store.attempt('fair@example.test',firstAttempt);
  assert.notEqual((await store.folders('fair@example.test'))[0].path,firstAttempt.path);
  await db.query(`UPDATE a2z_private.mail_search_folders SET history_complete=true,fresh_complete=true,synced_at=now(),uid_validity='1'`);
  console.log('Loading 40,050 rows into PostgreSQL with real trigram indexes...');
  await db.query(`INSERT INTO a2z_private.mail_search_messages (mailbox_key,path,id,uid,uid_validity,received_at,data,terms,starred,unread,body_complete)
   SELECT $1,'Archive','Archive:1:'||n,n,'1','2026-01-01Z'::timestamptz+(n/10)*interval '1 millisecond',
    jsonb_build_object('id','Archive:1:'||n,'uid',n,'folder','Archive','subject','Archive plans','date','2026-01-01T00:00:00.000Z','flags','[]'::jsonb,'preview','short preview'),
    jsonb_build_object('subject','archive plans','from','cafe@example.test','to','owner@example.test','project','','date','2026-01-01','body',repeat('readable archive body ',80)||CASE WHEN n=40050 THEN 'unique needle after preview' ELSE '' END,
     'text','archive plans '||repeat('readable archive body ',80)||CASE WHEN n=40050 THEN 'unique needle after preview' ELSE '' END,'attachment',jsonb_build_array('plan set.pdf')),false,true,true
   FROM generate_series(1,40050) n`,[key]);
  await db.query(`INSERT INTO a2z_private.mail_search_messages (mailbox_key,path,id,uid,uid_validity,received_at,data,terms,body_complete)
   VALUES($1,'Archive','other:1:1',1,'1',now(),'{}','{"text":"archive plans unique needle"}',true)`,[mailboxKey(other)]);
  await db.exec('ANALYZE a2z_private.mail_search_messages');
  let cursor=null,count=0,pages=0;const ids=new Set();
  const started=performance.now();
  do {
   const result=await searchArchive({email,input:{query:'subject:archive',pageSize:200,...(cursor?{cursor}:{})},query});
   assert.equal(result.needsFallback,false);
   assert.equal(result.coverage.messages,40050);
   for (const row of result.mail) {assert.ok(!ids.has(row.id),'no duplicate page boundary');ids.add(row.id);}
   count+=result.mail.length;cursor=result.next;pages++;
  } while(cursor);
  assert.equal(count,40050);assert.equal(pages,201);
  console.log(`Paged ${count} rows over ${pages} pages in ${Math.round(performance.now()-started)} ms (local WASM; not production latency).`);
  const deep=await searchArchive({email,input:{query:'"unique needle"',scope:{field:'body'}},query});
  assert.deepEqual(deep.mail.map(row=>row.id),['Archive:1:40050']);
  assert.equal((await searchArchive({email,input:{query:'from:café attachment:"plan set" -subject:invoice',pageSize:1},query})).mail.length,1);
  assert.equal((await searchArchive({email,input:{query:'subject:%'},query})).mail.length,0,'LIKE wildcard stays literal');
  await db.exec("SET timezone='America/Los_Angeles'");
  assert.equal((await searchArchive({email,input:{query:'archive',scope:{fromDate:'2026-01-01',toDate:'2026-01-01'},pageSize:1},query})).mail.length,1);
  await db.exec("SET timezone='UTC'");
  // Selective rows so the planner has a real choice; the 40k-row fixture alone is not selective.
  await db.query(`INSERT INTO a2z_private.mail_search_messages (mailbox_key,path,id,uid,uid_validity,received_at,data,terms,starred,unread,body_complete)
   SELECT $1,'Archive','Archive:1:'||n,n,'1',now(),'{}',
    jsonb_build_object('subject','invoice 9931 selective','from','vendor-selective@example.test','to','owner@example.test','project','','date','2026-01-01','body','selective invoice body','attachment',jsonb_build_array('selective-scan.pdf')),false,true,true
   FROM generate_series(40051,40052) n`,[key]);
  await db.exec('ANALYZE a2z_private.mail_search_messages');
  const seqScanOnMessages=node=>(node['Node Type']==='Seq Scan'&&node['Relation Name']==='mail_search_messages')||(node.Plans||[]).some(seqScanOnMessages);
  const explainPlan=async sql=>{
   const explained=await db.query('EXPLAIN (FORMAT JSON) '+sql.sql,sql.params);
   const json=explained.rows[0]['QUERY PLAN'];
   const root=(typeof json==='string'?JSON.parse(json):json)[0].Plan;
   return {text:JSON.stringify(root),seq:seqScanOnMessages(root)};
  };
  const cases={
   plainText:buildArchiveSearch(email,{query:'"unique needle"'}),
   subject:buildArchiveSearch(email,{query:'subject:9931'}),
   from:buildArchiveSearch(email,{query:'from:vendor-selective'}),
   negated:buildArchiveSearch(email,{query:'"unique needle" -subject:9931'})
  };
  for (const [name,sql] of Object.entries(cases)) {
   const result=await explainPlan(sql);
   assert.match(result.text,/Bitmap Index Scan/,name+' uses a bitmap index scan');
   assert.match(result.text,/_trgm/,name+' uses a trigram index');
   assert.equal(result.seq,false,name+' has no Seq Scan on mail_search_messages');
   console.log(`EXPLAIN ${name}: no Seq Scan on messages; index node types: ${[...new Set(result.text.match(/"Node Type":"[^"]+"/g))].join(', ')}`);
  }
  assert.equal((await searchArchive({email,input:{query:'subject:9931'},query})).mail.length,2);
  assert.equal((await searchArchive({email,input:{query:'from:vendor-selective'},query})).mail.length,2);
  assert.equal((await searchArchive({email,input:{query:'"selective invoice"'},query})).mail.length,2,'plain text matches body');
  assert.equal((await searchArchive({email,input:{query:'"selective-scan"'},query})).mail.length,2,'plain text matches attachment name');
  await db.query(`UPDATE a2z_private.mail_search_messages SET body_complete=false WHERE mailbox_key=$1 AND uid=40050`,[key]);
  assert.equal((await searchArchive({email,input:{query:'archive'},query})).reason,'body-incomplete');
  assert.equal((await searchArchive({email,input:{query:'subject:archive -missing'},query})).mail.some(row=>row.id==='Archive:1:40050'),false);
  assert.equal((await searchArchive({email,input:{query:'archive',scope:{fromDate:'2026-02-01'}},query})).needsFallback,false,'missing bodies outside date scope do not degrade search');
  assert.equal((await searchArchive({email,input:{query:'subject:archive'},query})).needsFallback,false,'metadata search unaffected by missing body');
  await db.query(`UPDATE a2z_private.mail_search_folders SET synced_at=now()-interval '2 hours' WHERE mailbox_key=$1`,[key]);
  assert.equal((await searchArchive({email,input:{query:'subject:archive'},query})).reason,'index-stale');
  await db.query(`UPDATE a2z_private.mail_search_folders SET history_complete=false WHERE mailbox_key=$1`,[key]);
  assert.equal((await searchArchive({email,input:{query:'subject:archive'},query})).reason,'index-incomplete');

  // Exercise actual transactional sync SQL, resets, flag/delete reconciliation and CAS.
  const syncEmail='sync@example.test';
  const fixtures={async indexFolders(){return [{path:'INBOX',folder:'Inbox'}];},async indexFolder(){return {uidValidity:'2',uidNext:4,newHigh:3,newLow:1,reachedStart:true,rows:[1,2,3].map(uid=>({id:'INBOX:2:'+uid,uid,date:'2026-01-01T00:00:00Z',subject:'Synced',preview:'short',searchBody:'deep full text',bodyComplete:true,flags:[]}))};}};
  const synced=await syncArchive({email:syncEmail,mailbox:fixtures,store});
  assert.equal(synced.status.messages,3);assert.equal(synced.status.syncErrors.length,0);
  const state=(await store.folders(syncEmail))[0];
  await db.query('UPDATE a2z_private.mail_search_messages SET body_complete=false WHERE mailbox_key=$1 AND uid=1',[mailboxKey(syncEmail)]);
  assert.deepEqual(await store.repairs(syncEmail,state),[1]);
  assert.equal('searchBody' in (await db.query('SELECT data FROM a2z_private.mail_search_messages WHERE mailbox_key=$1 LIMIT 1',[mailboxKey(syncEmail)])).rows[0].data,false);
  const delta={uidValidity:'2',uidNext:4,newHigh:3,newLow:1,reachedStart:true,rows:[],flags:{1:['\\Seen'],3:['\\Flagged']}};
  await store.commit(syncEmail,state,delta,[1,2,3]);
  assert.equal((await searchArchive({email:syncEmail,input:{query:'is:read'},query})).mail.length,1);
  assert.equal((await searchArchive({email:syncEmail,input:{query:'is:starred'},query})).mail.length,1);
  await assert.rejects(store.commit(syncEmail,state,delta,[1,2,3]),/changed/);
  const beforeReset=(await store.folders(syncEmail))[0];
  await store.commit(syncEmail,beforeReset,{...delta,reset:true,uidValidity:'3',rows:[]},[]);
  assert.equal((await searchArchive({email:syncEmail,input:{query:'synced'},query})).mail.length,0);
  await store.discover(syncEmail,[]);
  assert.equal((await store.folders(syncEmail)).length,0);
  assert.equal(archiveTerms({id:'x',folder:'Sent',bcc:'hidden@example.test',searchBody:'CAFÉ deep',subject:'x'}).body,'cafe deep');
  const reps=['itb-one@example.test','itb-two@example.test','itb-three@example.test'];
  for (const [index,rep] of reps.entries()) {
   await store.discover(rep,[{path:'INBOX',folder:'Inbox'}]);
   const state=(await store.folders(rep))[0];
   await store.commit(rep,state,{uidValidity:'1',uidNext:2,newHigh:1,newLow:1,reachedStart:true,rows:[{id:'INBOX:1:1',uid:1,date:'2026-12-01T00:00:00.000Z',subject:'Synthetic ITB',
    category:'Bid Invitations',messageId:index===2?'<different@example.test>':'<same-itb@example.test>',preview:'private excerpt',bodyComplete:true}]},[]);
  }
  const labels=await findItbMailboxBatch({actorEmail:'senior@example.test',email:reps[0],ids:['INBOX:1:1'],env:{},query,
   directory:{async access(){return {allowed:true,role:'senior'};},async list(){return reps.map((email,index)=>({email,name:'Rep '+(index+1),role:'user',status:'active'}));}}});
  assert.deepEqual(labels.matches['INBOX:1:1'],[{email:reps[1],name:'Rep 2'}]);
  assert.ok(!JSON.stringify(labels).includes('private excerpt'));
  await db.exec('CREATE ROLE a2z_test_anon; SET ROLE a2z_test_anon');
  await assert.rejects(db.query('SELECT * FROM a2z_private.mail_search_messages'),/permission denied/);
  await db.exec('RESET ROLE');
 } finally {await db.close();}
});
