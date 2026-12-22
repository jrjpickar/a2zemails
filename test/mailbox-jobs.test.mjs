import test from 'node:test';
import assert from 'node:assert/strict';
import {runScheduledSort} from '../server/ai-sort.mjs';
import {runIndexSync} from '../server/index-sync.mjs';
import {unreachedFirst,withDeadline} from '../server/mailbox-jobs.mjs';

const people=['a','b','c','d'].map(name=>({email:name+'@example.test',status:'active'}));
const env={CLOUDFLARE_ACCOUNT_ID:'d'.repeat(32),CLOUDFLARE_API_TOKEN:'k'};
const labelStore=(overrides={})=>({async load(){return new Map();},async save(){return 1;},async lastRun(){return null;},async saveRun(){},...overrides});
const sortOptions=overrides=>({admin:{keywords:async()=>[]},notes:{settings:async()=>({enabled:false})},labels:labelStore(),...overrides});
const goodMail=config=>({async mail(){return {aiLabels:{x:'General'},mail:[{id:'x',date:'2026-12-01T00:00:00Z',owner:config.email}]};}});

test('AI sort: a lookup error, a read error and a hang on three mailboxes do not stop the fourth',async()=>{
 const directory={list:async()=>people,credential:async email=>{if(email[0]==='a')throw new Error('store down');return 'fixture';}};
 const summary=await runScheduledSort(env,sortOptions({directory,mailboxMs:60,makeMailbox:config=>config.email[0]==='b'?{async mail(){throw Object.assign(new Error('no'),{authenticationFailed:true});}}:
  config.email[0]==='c'?{mail:()=>new Promise(()=>{})}:goodMail(config)}));
 assert.deepEqual(summary.results.map(item=>item.status),['failed','failed','failed','ok']);
 assert.equal(summary.results[1].detail,'IONOS rejected the saved password');
 assert.match(summary.results[2].detail,/timed out/);
});

test('AI sort: failing shared settings and a failing run summary do not stop the mailboxes',async()=>{
 const directory={list:async()=>people,credential:async()=>'fixture'};
 const summary=await runScheduledSort(env,sortOptions({directory,makeMailbox:goodMail,
  admin:{keywords:async()=>{throw new Error('blobs down');}},notes:{settings:async()=>{throw new Error('blobs down');}},
  labels:labelStore({async saveRun(){throw new Error('blobs down');}})}));
 assert.ok(summary.results.every(item=>item.status==='ok'));
});

test('AI sort: mailboxes left over when time runs out are reported and go first next run',async()=>{
 const directory={list:async()=>people,credential:async()=>'fixture'};
 let time=0;
 const first=await runScheduledSort(env,sortOptions({directory,jobBudget:100,now:()=>time,makeMailbox:config=>{time+=60;return goodMail(config);}}));
 assert.deepEqual(first.results.map(item=>item.status),['ok','ok','deferred','deferred']);
 const order=[];
 await runScheduledSort(env,sortOptions({directory,labels:labelStore({async lastRun(){return first;}}),makeMailbox:config=>{order.push(config.email[0]);return goodMail(config);}}));
 assert.deepEqual(order,['c','d','a','b']);
});

test('index sync: a hang and a failing incident store do not stop later mailboxes',async()=>{
 const directory={list:async()=>people.slice(0,3),credential:async()=>'fixture'};
 const seen=[];
 const results=await runIndexSync({MAIL_INDEX_DATABASE_URL:'postgresql://fixture.invalid/x'},{directory,makeMailbox:()=>({}),roundMs:50,
  runStateFactory:()=>({async claim(){return {acquired:true,cursor:null};},async checkpoint(){},async release(){}}),
  health:{async record(){throw new Error('incident store down');}},
  indexer:async({email})=>{seen.push(email[0]);if(email[0]==='a')return new Promise(()=>{});if(email[0]==='b')throw new Error('bad mailbox');
   return {status:{folders:[],syncErrors:[],messages:3},rows:[]};}});
 assert.deepEqual(seen,['a','b','c']);
 assert.deepEqual(results.map(item=>item.status),['failed','failed','ok']);
});

test('helpers: deadline passes results through, and only deferred mailboxes move up',async()=>{
 assert.equal(await withDeadline(async()=>7,50),7);
 assert.deepEqual(unreachedFirst(people,[{email:'c@example.test',status:'deferred'},{email:'d@example.test',status:'failed'}]).map(user=>user.email[0]),['c','a','b','d']);
});
