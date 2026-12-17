import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {searchArchive,buildArchiveSearch} from '../server/archive-search.mjs';
import {archiveStore,mailboxKey} from '../server/archive-index.mjs';
import {resetSearchModeCache,searchMode} from '../server/search-mode.mjs';
import {prepareBody} from '../server/search-tokens.mjs';
import {fold} from '../src/mail-search-scope.mjs';
import {applyMigration} from './migrations.mjs';

// Search v2 against the local PostgreSQL WASM engine. Synthetic data only.
// A2Z_PGLITE_PATH=<pglite package dir> node --test test/archive-v2-search.test.mjs
const engine=process.env.A2Z_PGLITE_PATH;
const OWNER='owner@example.test',OTHER='other@example.test';
const FILLER=3000;
const FILLER_ROUTINE=FILLER;

// Row shape mirrors archive-index.mjs INSERT_V2 (folded text columns, meta for display).
function v2Row({email,path,folder,id,uid,subject,from,to,body,when,unread=true,starred=false,cap}) {
 const prepared=prepareBody(body,cap?{cap}:{});
 return {
  mailbox_key:mailboxKey(email),path,id,uid,uid_validity:'1',received_at:when,starred,unread,
  body_complete:!prepared.truncated,body_truncated:prepared.truncated,
  subject:fold(subject),sender:fold(from),recipients:fold(to),project:'',attachments:'',
  meta:{id,uid,folder,date:when,messageId:'<'+id+'@example.test>',from,fromName:'',to,cc:'',bcc:'',category:'General',flags:[],preview:body.slice(0,80),attachments:[]},
  body:prepared.text,
 };
}

function fixtures() {
 const owner=[
  v2Row({email:OWNER,path:'INBOX',folder:'Inbox',id:'Inbox:1:1',uid:1,subject:'Invoice 4411',from:'vendor@example.test',to:OWNER,body:'Please see the invoice for site work.',when:'2026-03-01T10:00:00.000Z'}),
  v2Row({email:OWNER,path:'INBOX',folder:'Inbox',id:'Inbox:1:2',uid:2,subject:'Site note',from:'crew@example.test',to:OWNER,body:'Check in tomorrow. Call (555) 123-4567 about the pour.',when:'2026-03-02T10:00:00.000Z',starred:true,unread:false}),
  v2Row({email:OWNER,path:'INBOX',folder:'Inbox',id:'Inbox:1:3',uid:3,subject:'Access',from:'office@example.test',to:OWNER,body:'Send details to jane.doe@example.test today.',when:'2026-03-03T10:00:00.000Z'}),
  v2Row({email:OWNER,path:'INBOX',folder:'Inbox',id:'Inbox:1:4',uid:4,subject:'Parts',from:'supply@example.test',to:OWNER,body:'Order part AB-1234-X for the unit.',when:'2026-03-04T10:00:00.000Z'}),
  v2Row({email:OWNER,path:'INBOX',folder:'Inbox',id:'Inbox:1:5',uid:5,subject:'Phone list',from:'crew@example.test',to:OWNER,body:'Reach me at 5551234567 after five.',when:'2026-03-05T10:00:00.000Z'}),
  v2Row({email:OWNER,path:'Sent',folder:'Sent',id:'Sent:1:6',uid:6,subject:'Sent memo',from:OWNER,to:'client@example.test',body:'scopemarker memo for the client.',when:'2026-03-06T10:00:00.000Z'}),
  v2Row({email:OWNER,path:'INBOX',folder:'Inbox',id:'Inbox:1:7',uid:7,subject:'Long thread',from:'crew@example.test',to:OWNER,body:'long needle routine '+'padding words '.repeat(20)+'tail unique',when:'2026-03-07T10:00:00.000Z',cap:60}),
  v2Row({email:OWNER,path:'INBOX',folder:'Inbox',id:'Inbox:1:9',uid:9,subject:'Notes',from:'crew@example.test',to:OWNER,body:'routine notes only.',when:'2026-03-09T10:00:00.000Z'}),
 ];
 for (let n=1;n<=FILLER;n++) owner.push(v2Row({email:OWNER,path:'INBOX',folder:'Inbox',id:'Inbox:2:'+n,uid:1000+n,subject:'Routine report '+n,from:'crew@example.test',to:OWNER,body:'routine daily report number '+n+' for the crew',when:new Date(Date.parse('2026-01-01T00:00:00.000Z')+n*60000).toISOString()}));
 const other=[
  v2Row({email:OTHER,path:'INBOX',folder:'Inbox',id:'Other:1:1',uid:1,subject:'Bid',from:'bids@example.test',to:OTHER,body:'Call (555) 123-4567 and jane.doe@example.test about the bid.',when:'2026-03-02T10:00:00.000Z'}),
  ...Array.from({length:50},(_,index)=>v2Row({email:OTHER,path:'INBOX',folder:'Inbox',id:'Other:2:'+index,uid:2000+index,subject:'Other '+index,from:'bids@example.test',to:OTHER,body:'routine other report '+index,when:'2026-02-01T00:00:00.000Z'})),
 ];
 return [...owner,...other];
}

let context=null;
async function setup() {
 const {PGlite}=await import(pathToFileURL(engine+'/dist/index.js'));
 const {pg_trgm}=await import(pathToFileURL(engine+'/dist/contrib/pg_trgm.js'));
 const db=new PGlite({extensions:{pg_trgm}});
 for (const migration of ['002_mail_index.sql','003_archive_search.sql','004_itb_mailboxes.sql','005a_drop_text_trgm.sql','005a2_attachment_trgm.sql','005b_search_v2.sql']) await applyMigration(db,migration);
 const query=async(sql,params)=>{const result=await db.query(sql,params);return {...result,rowCount:result.affectedRows};};
 const pool={query,async connect(){return {query,release(){}};}};
 const store=archiveStore({pool});
 for (const email of [OWNER,OTHER]) await store.discover(email,[{path:'INBOX',folder:'Inbox'},{path:'Sent',folder:'Sent'}]);
 await db.query("UPDATE a2z_private.mail_search_folders SET history_complete=true,fresh_complete=true,synced_at=now(),uid_validity='1'");
 await db.query(`INSERT INTO a2z_private.mail_search_v2 (mailbox_key,path,id,uid,uid_validity,received_at,starred,unread,body_complete,body_truncated,subject,sender,recipients,project,attachments,meta,body)
  SELECT mailbox_key,path,id,uid,uid_validity,received_at,starred,unread,body_complete,body_truncated,subject,sender,recipients,project,attachments,meta,body FROM jsonb_to_recordset($1::jsonb)
  AS r(mailbox_key text,path text,id text,uid bigint,uid_validity text,received_at timestamptz,starred boolean,unread boolean,body_complete boolean,body_truncated boolean,
   subject text,sender text,recipients text,project text,attachments text,meta jsonb,body text)`,[JSON.stringify(fixtures())]);
 await db.exec('ANALYZE a2z_private.mail_search_v2');
 await db.query("UPDATE a2z_private.mail_search_config SET value='v2' WHERE key='search_mode'");
 resetSearchModeCache();
 return {db,query};
}
async function ctx() {context??=setup();return context;}
test.after(async()=>{if (context) (await context).db.close();});

const search=async(email,input)=>{const {query}=await ctx();return searchArchive({email,input,query,now:()=>Date.now()});};
const ids=async(email,input)=>(await search(email,input)).mail.map(message=>message.id).sort();
const bodyOf=query=>({query,scope:{field:'body'}});
const skipReason=engine?undefined:'set A2Z_PGLITE_PATH';

test('v2 prefix and exact word rules: "inv" prefix-matches invoice, 2-character terms are exact only',{skip:skipReason,timeout:240000},async()=>{
 assert.deepEqual(await ids(OWNER,bodyOf('inv')),['Inbox:1:1']);
 assert.deepEqual(await ids(OWNER,bodyOf('invoice')),['Inbox:1:1']);
 assert.deepEqual(await ids(OWNER,bodyOf('in')),['Inbox:1:2'],'"in" matches the word "in" only, not "invoice"');
 assert.deepEqual(await ids(OWNER,bodyOf('inv')).then(list=>list.includes('Inbox:1:2')),false);
});

test('v2 phone, email, domain and part-number forms match normalized tokens',{skip:skipReason,timeout:240000},async()=>{
 for (const query of ['555-123-4567','(555) 123-4567','5551234567','+1 555.123.4567']) assert.deepEqual(await ids(OWNER,bodyOf(query)),['Inbox:1:2','Inbox:1:5'],query);
 assert.deepEqual(await ids(OWNER,bodyOf('jane.doe@example.test')),['Inbox:1:3']);
 assert.deepEqual(await ids(OWNER,bodyOf('example.test')),['Inbox:1:3'],'domain finds the body containing the address');
 assert.deepEqual(await ids(OWNER,bodyOf('AB-1234-X')),['Inbox:1:4']);
 assert.deepEqual(await ids(OWNER,bodyOf('AB1234X')),['Inbox:1:4']);
});

test('v2 mailbox isolation, folder and date scope',{skip:skipReason,timeout:240000},async()=>{
 assert.deepEqual(await ids(OTHER,bodyOf('jane.doe@example.test')),['Other:1:1']);
 assert.deepEqual(await ids(OWNER,bodyOf('jane.doe@example.test')),['Inbox:1:3']);
 assert.deepEqual(await ids(OWNER,{query:'scopemarker',scope:{field:'body',folder:'Sent'}}),['Sent:1:6']);
 assert.deepEqual(await ids(OWNER,{query:'scopemarker',scope:{field:'body',folder:'Inbox'}}),[]);
 assert.deepEqual(await ids(OWNER,{query:'scopemarker',scope:{field:'body',fromDate:'2026-03-06'}}),['Sent:1:6']);
 assert.deepEqual(await ids(OWNER,{query:'scopemarker',scope:{field:'body',toDate:'2026-03-05'}}),[]);
});

test('v2 negation requires complete bodies; truncated bodies mark coverage body-incomplete',{skip:skipReason,timeout:240000},async()=>{
 const negated=await search(OWNER,{query:'routine -invoice',scope:{field:'body'},pageSize:200});
 assert.equal(negated.mail.some(message=>message.id==='Inbox:1:7'),false,'truncated body excluded from negation');
 assert.equal(negated.needsFallback,true);
 assert.equal(negated.reason,'body-incomplete');
 const needle=await search(OWNER,bodyOf('needle'));
 assert.deepEqual(needle.mail.map(message=>message.id),['Inbox:1:7']);
 assert.equal(needle.reason,'body-incomplete');
 assert.deepEqual(await ids(OWNER,bodyOf('tail')),[],'text past the 60-character cap is not searchable');
 const subject=await search(OWNER,{query:'subject:long'});
 assert.equal(subject.needsFallback,false,'metadata search is not degraded by a truncated body');
});

test('v2 paging returns every match once with no gaps, matching the table count',{skip:skipReason,timeout:240000},async()=>{
 const {db}=await ctx();
 const [{count}]=(await db.query("SELECT count(*)::int AS count FROM a2z_private.mail_search_v2 WHERE mailbox_key=$1 AND to_tsvector('simple',body) @@ to_tsquery('simple','routine:*')",[mailboxKey(OWNER)])).rows;
 assert.equal(count,FILLER_ROUTINE+2,'fixture: filler + truncated + notes rows');
 const seen=[];let cursor;
 do {
  const page=await search(OWNER,{...bodyOf('routine'),pageSize:200,...(cursor?{cursor}:{})});
  seen.push(...page.mail.map(message=>message.id));
  cursor=page.next;
 } while (cursor);
 assert.equal(seen.length,count);
 assert.equal(new Set(seen).size,count,'no duplicates');
});

test('v2 hostile query text is bound, never injected, and never errors',{skip:skipReason,timeout:240000},async()=>{
 const {db}=await ctx();
 const hostile=['a&b','x|y','!z','q:*','(p','back\\slash',"o'brien","'); DROP TABLE a2z_private.mail_search_v2; --",'"quoted \\"x\\""','!!!','&|!():*','%_\\','"unterminated'];
 for (const value of hostile) {
  for (const input of [bodyOf(value),{query:value}]) await assert.doesNotReject(search(OWNER,input),value);
 }
 await assert.rejects(search(OWNER,{query:'bad\u0000x'}),TypeError,'NUL is rejected by shared validation');
 const [{count}]=(await db.query('SELECT count(*)::int AS count FROM a2z_private.mail_search_v2')).rows;
 assert.equal(count,FILLER+8+51,'table intact after hostile input');
});

test('v2 body search uses the GIN tsvector index (seq scan disabled for this statement only)',{skip:skipReason,timeout:240000},async()=>{
 const {db}=await ctx();
 const plan=buildArchiveSearch(OWNER,{query:'inv',scope:{field:'body'}},{mode:'v2'});
 assert.doesNotMatch(plan.sql,/mail_search_messages/);
 // Planner may pick a seq scan at this size. Disable it only for EXPLAIN, then reset.
 await db.query('SET enable_seqscan = off');
 const explain=(await db.query('EXPLAIN '+plan.sql,plan.params)).rows.map(row=>row['QUERY PLAN']).join('\n');
 await db.query('RESET enable_seqscan');
 assert.match(explain,/mail_search_v2_body_fts/);
 assert.match(explain,/Bitmap (Heap|Index) Scan/);
 assert.doesNotMatch(explain,/Seq Scan on mail_search_v2/);
});

test('v2 cursor binding is mode-independent and rejects a changed query',{skip:skipReason,timeout:240000},async()=>{
 const page=await search(OWNER,{...bodyOf('routine'),pageSize:1});
 assert.ok(page.next);
 assert.doesNotThrow(()=>buildArchiveSearch(OWNER,{...bodyOf('routine'),pageSize:1,cursor:page.next},{mode:'v2'}));
 assert.doesNotThrow(()=>buildArchiveSearch(OWNER,{...bodyOf('routine'),pageSize:1,cursor:page.next}));
 assert.throws(()=>buildArchiveSearch(OWNER,{...bodyOf('report'),pageSize:1,cursor:page.next},{mode:'v2'}),/Invalid search page/);
});

test('v2 result rows keep the UI message shape from starred/unread columns and meta',{skip:skipReason,timeout:240000},async()=>{
 const result=await search(OWNER,bodyOf('check'));
 const [message]=result.mail;
 assert.equal(message.id,'Inbox:1:2');
 assert.equal(message.folder,'Inbox');
 assert.equal(message.star,true);
 assert.equal(message.unread,false);
 assert.equal(message.from,'crew@example.test');
 assert.equal(message.headers.messageId,'<Inbox:1:2@example.test>');
 assert.deepEqual(message.files,[]);
});

test('search mode keeps the last successful value when a later read fails, even after the cache expires',async()=>{
 resetSearchModeCache();
 let clock=1000,fail=false;
 const query=async()=>{if (fail) throw new Error('connection reset');return {rows:[{value:'v2'}]};};
 assert.equal(await searchMode({query,now:()=>clock}),'v2');
 fail=true;
 clock+=60_000;
 assert.equal(await searchMode({query,now:()=>clock}),'v2','failed read after TTL keeps v2');
 clock+=60_000;
 assert.equal(await searchMode({query,now:()=>clock}),'v2','still v2 on repeated failure');
 resetSearchModeCache();
 await assert.rejects(searchMode({query,now:()=>clock}),/connection reset/,'never read successfully and not 42P01 throws');
});
