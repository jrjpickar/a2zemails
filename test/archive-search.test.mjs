import test from 'node:test';
import assert from 'node:assert/strict';
import {buildArchiveSearch,searchArchive} from '../server/archive-search.mjs';
const email='owner@example.test';
const at='2026-12-16T12:00:00.000Z';
const summary={folders:2,complete:2,messages:'40001',last_sync:at,body_incomplete:false};
const record=(id)=>({id,received_at:at,data:{id,folder:'Archive',date:at,subject:'Café plans',flags:[]}});
function database(rows,stats=summary){return async sql=>({rows:sql.startsWith('SELECT m.data')?rows:[stats]});}

test('SQL search uses parameterized folded literal predicates, negation and attachment-per-file matching',()=>{
 const plan=buildArchiveSearch(email,{query:'café -from:"bad%_sender" attachment:"plan set" is:unread subject:"O\'Brien"',scope:{folder:'Archive',fromDate:'2020-01-01'}});
 assert.ok(plan.params.includes('%cafe%'));
 assert.ok(plan.params.includes('%bad\\%\\_sender%'));
 assert.ok(plan.params.includes("%o'brien%"));
 assert.ok(!plan.sql.includes("o'brien"));
 assert.match(plan.sql,/NOT \(\(m.terms->>'from'\) LIKE/);
 assert.match(plan.sql,/jsonb_array_elements_text/);
 assert.match(plan.sql,/m.unread/);
 assert.match(plan.sql,/ORDER BY m.received_at DESC,m.id DESC LIMIT/);
 assert.ok(!/OFFSET/.test(plan.sql));
 assert.equal(plan.params[0].length,64);
 assert.notEqual(plan.params[0],buildArchiveSearch('other@example.test',{query:'plans'}).params[0]);
});

test('SQL search honors qualifiers, field scope, read flags and unknown is semantics',()=>{
 const plan=buildArchiveSearch(email,{query:'plans to:owner project:Harbor date:2026 is:read -is:unsupported',scope:{field:'body',toDate:'2026-12-16'}});
 assert.match(plan.sql,/terms->>'body'/);
 assert.match(plan.sql,/terms->>'to'/);
 assert.match(plan.sql,/terms->>'project'/);
 assert.match(plan.sql,/terms->>'date'/);
 assert.match(plan.sql,/NOT m.unread/);
 assert.match(plan.sql,/NOT \(TRUE\)/);
 assert.equal(plan.bodyQuery,true);
});

test('keyset pages remain bounded over 40k archives and bind cursor to mailbox/query/scope',async()=>{
 const input={query:'plans',pageSize:2,scope:{folder:'Archive'}};
 const first=await searchArchive({email,input,query:database([record('c'),record('b'),record('a')]),now:()=>Date.parse(at)});
 assert.deepEqual(first.mail.map(row=>row.id),['c','b']);
 assert.equal(first.coverage.messages,40001);
 assert.equal(first.needsFallback,false);
 const second=buildArchiveSearch(email,{...input,cursor:first.next});
 assert.match(second.sql,/\(m.received_at,m.id\) < /);
 assert.ok(second.params.includes('b'));
 for(const [mailbox,changed] of [['other@example.test',input],[email,{...input,query:'invoice'}],[email,{...input,scope:{folder:'Sent'}}]]){
  assert.throws(()=>buildArchiveSearch(mailbox,{...changed,cursor:first.next}),/Invalid search page/);
 }
 assert.throws(()=>buildArchiveSearch(email,{...input,cursor:'broken'}),/Invalid search page/);
 assert.equal((await searchArchive({email,input,query:database([record('a')]),now:()=>Date.parse(at)})).next,null);
});

test('coverage triggers fallback for incomplete, stale or truncated body archives',async()=>{
 for (const [stats,reason] of [[{...summary,complete:1},'index-incomplete'],[{...summary,last_sync:'2020-01-01'},'index-stale'],[{...summary,body_incomplete:true},'body-incomplete'],[{...summary,folders:0,complete:0},'index-incomplete']]) {
  const result=await searchArchive({email,input:{query:'plans'},query:database([],stats),now:()=>Date.parse(at)});
  assert.equal(result.reason,reason);assert.equal(result.needsFallback,true);
 }
 const subject=await searchArchive({email,input:{query:'subject:plans'},query:database([],{...summary,body_incomplete:true}),now:()=>Date.parse(at)});
 assert.equal(subject.needsFallback,false);
});

test('invalid filters/pages fail before SQL and database errors propagate for fallback',async()=>{
 for (const input of [{query:''},{query:'plans',pageSize:201},{query:'plans',scope:{fromDate:'2026-12-16',toDate:'2020-01-01'}}]) assert.throws(()=>buildArchiveSearch(email,input),TypeError);
 await assert.rejects(searchArchive({email,input:{query:'plans'},query:async()=>{throw new Error('offline');}}),/offline/);
});


test('date scope uses explicit UTC instants and cursors reject ambiguous date syntax',async()=>{
 const plan=buildArchiveSearch(email,{query:'plans',scope:{fromDate:'2026-01-01',toDate:'2026-12-16'}});
 assert.ok(plan.params.includes('2026-01-01T00:00:00.000Z'));
 assert.ok(plan.params.includes('2026-12-16T00:00:00.000Z'));
 assert.match(plan.sql,/::timestamptz/);
 assert.match(plan.sql,/interval '24 hours'/);
 const result=await searchArchive({email,input:{query:'plans',pageSize:1},query:database([record('b'),record('a')]),now:()=>Date.parse(at)});
 const cursor=JSON.parse(Buffer.from(result.next,'base64url'));
 for(const timestamp of ['12/16/2026','2026-02-31T00:00:00.000Z','+300000-01-01T00:00:00.000Z']){
  const forged=Buffer.from(JSON.stringify({...cursor,at:timestamp})).toString('base64url');
  assert.throws(()=>buildArchiveSearch(email,{query:'plans',cursor:forged}),/Invalid search page/);
 }
});


test('negated body/text terms exclude truncated rows pending live IONOS verification',async()=>{
 for(const input of [{query:'plans -invoice'},{query:'-body:invoice'},{query:'-invoice',scope:{field:'body'}}]){
  const plan=buildArchiveSearch(email,input);
  assert.match(plan.sql,/ AND m.body_complete/);
  const result=await searchArchive({email,input,query:database([],{...summary,body_incomplete:true}),now:()=>Date.parse(at)});
  assert.equal(result.reason,'body-incomplete');
  assert.equal(result.needsFallback,true);
 }
 for(const input of [{query:'plans'},{query:'-subject:invoice'},{query:'-invoice',scope:{field:'subject'}}]){
  assert.doesNotMatch(buildArchiveSearch(email,input).sql,/ AND m.body_complete/);
 }
});


test('body completeness uses selected UTC dates while coverage counts whole folders',async()=>{
 for(const folder of [undefined,'Archive']){
  const calls=[];
  await searchArchive({email,input:{query:'plans',scope:{folder,fromDate:'2026-01-01',toDate:'2026-12-16'}},now:()=>Date.parse(at),query:async(sql,params)=>{calls.push({sql,params});return {rows:sql.startsWith('SELECT m.data')?[]:[summary]};}});
  const coverage=calls.find(call=>!call.sql.startsWith('SELECT m.data'));
  const start=folder?3:2;
  assert.match(coverage.sql,new RegExp('bool_or\\(NOT m.body_complete\\) FILTER \\(WHERE m.received_at >= \\$'+start+'::timestamptz'));
  assert.ok(coverage.params.includes('2026-01-01T00:00:00.000Z'));
  assert.ok(coverage.params.includes('2026-12-16T00:00:00.000Z'));
  assert.match(coverage.sql,/SELECT count\(\*\) AS messages,min\(m.received_at\) AS oldest/);
  assert.match(coverage.sql,/m.path=f.path\) s ON true/);
 }
});

test('plain text ORs indexed fields with one bound parameter and no search_text copy',()=>{
 const plan=buildArchiveSearch(email,{query:'café'});
 assert.doesNotMatch(plan.sql,/search_text/);
 for (const column of ["(m.terms->>'subject')","(m.terms->>'from')","(m.terms->>'to')","(m.terms->>'body')","(m.terms->>'project')","((m.terms->'attachment')::text)"]) assert.ok(plan.sql.includes(column+' LIKE $'),column);
 assert.equal(plan.params.filter(value=>value==='%cafe%').length,1);
 assert.equal(plan.params.length,3);
 const negated=buildArchiveSearch(email,{query:'-café'});
 assert.match(negated.sql,/NOT \(\(\(m.terms->>'subject'\) LIKE \$2 ESCAPE/);
});
