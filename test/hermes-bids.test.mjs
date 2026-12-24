import assert from 'node:assert/strict';
import {test} from 'node:test';
import {hermesQueue} from '../server/hermes-bids.mjs';
import {createHermesHandler} from '../netlify/functions/hermes-bids.mjs';
import {createBidDryRunHandler} from '../netlify/functions/bid-dry-run-background.mjs';
import {scanAllMailboxes} from '../server/bid-scan-all.mjs';
import {bidLeadConfig,dryRunBidLeads} from '../server/bid-leads.mjs';
import {bidScanStatus} from '../server/intel/tools.mjs';
import {createServer} from 'node:http';
import {askHermes,createWorker,settings} from '../hermes/worker.mjs';

function memoryStore() {
 const data=new Map();let tag=0;
 return {data,
  async get(key){return data.has(key)?structuredClone(data.get(key).value):null;},
  async getWithMetadata(key){const row=data.get(key);return row?{data:structuredClone(row.value),etag:row.etag}:null;},
  async setJSON(key,value,when={}) {
   const row=data.get(key);
   if (when.onlyIfNew&&row||when.onlyIfMatch&&row?.etag!==when.onlyIfMatch) return {modified:false};
   const etag=String(++tag);data.set(key,{value:structuredClone(value),etag});return {modified:true,etag};
  },
  async delete(key){data.delete(key);},
  async list({prefix}){return {blobs:[...data.keys()].filter(key=>key.startsWith(prefix)).map(key=>({key}))};},
 };
}
const token='h'.repeat(40);
const env={A2Z_MODE:'live',HERMES_WORKER_TOKEN:token};
const invite={project_name:'Bristol TI',street:'100 Main St',city:'Costa Mesa',state:'CA',zip:'92626',due_date:'2026-12-20',gc_company:'Alpha Builders',
 first_name:'Ann',last_name:null,email:'ann@alpha.test',phone:null,scope_text:null,demo_scope_evidence:'interior demo of partitions',owner_name:'Bristol LLC',planhub_link:null,photos_link:null,
 is_addendum_or_reminder:false,is_bid_results:false,contact_locked:false,owner_type:'private',lead_type:'commercial_ti',contact_type:'general_contractor',size_sf:2400,public_work_flags:[]};
const body='Invitation to bid from Alpha Builders. 100 Main St, Costa Mesa. Scope: interior demo of partitions, 2,400 SF. Bid due 12/20/2026. ann@alpha.test';
const call=(handler,input,bearer=token)=>handler(new Request('https://inbox.test/api/hermes-bids',{method:'POST',headers:{Authorization:'Bearer '+bearer},body:JSON.stringify(input)}));
const deskFetch=async url=>{
 assert.match(String(url),/^https:\/\/services\.leadconnectorhq\.com\//,'Hermes mode must not call a cloud model');
 return Response.json(String(url).includes('/pipelines')?{pipelines:[{id:'a'}]}:{opportunities:[]});
};
const scan=(queue,store,extra={})=>dryRunBidLeads({email:'mail@example.test',store,fetcher:deskFetch,now:new Date('2026-12-10T18:00:00Z'),
 mailbox:{async recentInbox(){return [{id:'INBOX:42:2',uid:2,date:'2026-12-09T20:00:00Z',subject:'Demo bid invite',from:'ann@alpha.test'}];},async body(){return {body};}},
 config:{desk:{token:'x',locationId:'loc',projectNameId:'p'},ai:{gemini:'must-not-be-used'},hermes:queue,terms:['demo'],domains:[],scope:'global'},...extra});

test('A scan queues mail for Hermes, the worker answers, and the next scan uses the answer once',async()=>{
 const jobs=memoryStore(),reports=memoryStore(),queue=hermesQueue(jobs);
 const first=await scan(queue,reports);
 assert.equal(first.complete,true);
 assert.equal(first.retryable,1);
 assert.equal(first.review[0].reason,'waiting_for_hermes');

 const scans=[];
 const handler=createHermesHandler(env,{queueFactory:()=>queue,scan:async(_env,options)=>{scans.push(options);return true;}});
 let asked=0;
 const config=settings({HERMES_WORKER_TOKEN:token,HERMES_MODEL:'hermes3:8b',HERMES_URL:'https://ai-box.tail0.ts.net'});
 const worker=createWorker(config,{log(){},fetcher:async(url,init)=>handler(new Request(url,init)),model:async(url,init)=>{
  asked++;
  const sent=JSON.parse(init.body);
  assert.equal(new URL(url).href,'https://ai-box.tail0.ts.net/api/chat');
  assert.ok(sent.options.num_ctx>=8192);
  assert.equal(sent.format.required[0],'invites');
  assert.match(sent.messages[1].content,/Alpha Builders/);
  return Response.json({done_reason:'stop',message:{content:JSON.stringify({invites:[invite]})}});
 }});
 await worker.step();await worker.step();await worker.step();
 assert.deepEqual(scans,[{fresh:true},{fresh:false}]);
 assert.equal(JSON.stringify([...jobs.data.keys()]).includes('queue/'),false,'the email text is removed once answered');

 const second=await scan(queue,reports);
 assert.equal(second.retryable,0);
 assert.deepEqual(second.providers,{Hermes:1});
 assert.equal(second.leads[0].lead.gc_company,'Alpha Builders');
 assert.equal((await scan(queue,reports,{fresh:true})).retryable,0);
 assert.equal(asked,1);
});

test('The worker door needs its token and refuses answers that fail the checks',async()=>{
 const store=memoryStore(),queue=hermesQueue(store),handler=createHermesHandler(env,{queueFactory:()=>queue});
 assert.equal((await call(handler,{action:'claim'},'x'.repeat(40))).status,401);
 assert.equal((await call(createHermesHandler({A2Z_MODE:'live'}),{action:'claim'})).status,503);
 await queue.extract({receivedDate:new Date().toISOString().slice(0,10),email:'Demo bid'});
 for (let attempt=1;attempt<=3;attempt++) {
  const {job}=await (await call(handler,{action:'claim',model:'m'})).json();
  assert.equal((await (await call(handler,{action:'claim'})).json()).job,null,'one worker per email');
  assert.equal((await call(handler,{action:'complete',key:job.key,lease:'wrong',answer:'{"invites":[]}'})).status,409);
  const refused=await call(handler,{action:'complete',key:job.key,lease:job.lease,answer:'{"invites":[{"project_name":"x"}]}'});
  assert.equal(refused.status,422);
  assert.equal((await refused.json()).state,attempt<3?'queued':'failed');
 }
 assert.deepEqual(await queue.extract({receivedDate:new Date().toISOString().slice(0,10),email:'Demo bid'}),{failed:true});
 assert.equal((await call(handler,{action:'complete',key:'../worker',lease:'a',answer:'{"invites":[]}'})).status,409);
});

test('A lost lease is taken again, old mail is dropped and failures are retried after a day',async()=>{
 let time=Date.parse('2026-12-10T12:00:00Z');
 const store=memoryStore(),queue=hermesQueue(store,()=>time),job={receivedDate:'2026-12-10',email:'Demo'};
 await queue.extract(job);
 const first=await queue.claim();
 time+=16*60000;
 const second=await queue.claim();
 assert.equal(second.key,first.key);
 assert.equal(await queue.complete({key:first.key,lease:first.lease,invites:[]}),false);
 await queue.fail({key:second.key,lease:second.lease,reason:'x'});
 const third=await queue.claim();
 await queue.fail({key:third.key,lease:third.lease,reason:'x'});
 assert.deepEqual(await queue.extract(job),{failed:true});
 time+=25*3600000;
 assert.deepEqual(await queue.extract(job),{pending:true});
 assert.equal((await queue.status()).online,false);
 time+=40*86400000;
 assert.equal(await queue.claim(),null);
 assert.equal((await queue.status()).waiting,0);
});

test('Hermes settings keep mail on this computer or the tailnet',()=>{
 const base={HERMES_WORKER_TOKEN:token,HERMES_MODEL:'hermes3:8b'};
 for (const HERMES_URL of ['http://127.0.0.1:11434','http://100.89.67.50:11434','https://ai.tail0.ts.net']) assert.ok(settings({...base,HERMES_URL}));
 for (const HERMES_URL of ['https://api.example.com','http://100.200.1.1:11434','http://192.168.1.4:11434','https://ts.net.evil.test']) assert.throws(()=>settings({...base,HERMES_URL}),/Tailscale/);
 assert.throws(()=>settings({...base,INBOX_URL:'http://inbox.test'}),/https/);
});

test('A cut-off answer is an error, and an OpenAI style server works',async()=>{
 const job={prompt:'p',schema:{},receivedDate:'2026-12-10',email:'x'};
 const ollama=settings({HERMES_WORKER_TOKEN:token,HERMES_MODEL:'m'}),open=settings({HERMES_WORKER_TOKEN:token,HERMES_MODEL:'m',HERMES_API:'openai'});
 await assert.rejects(askHermes(ollama,job,async()=>Response.json({done_reason:'length',message:{content:'{"inv'}})),/cut_off/);
 assert.equal(await askHermes(open,job,async url=>{assert.equal(new URL(url).pathname,'/v1/chat/completions');
  return Response.json({choices:[{finish_reason:'stop',message:{content:'<think>hm</think>```json\n{"invites":[]}\n```'}}]});}),'{"invites":[]}');
});

test('A scan that cannot start does not stop the reading',async()=>{
 const actions=[];
 const worker=createWorker(settings({HERMES_WORKER_TOKEN:token,HERMES_MODEL:'m'}),{log(){},fetcher:async(_url,init)=>{
  const {action}=JSON.parse(init.body);actions.push(action);
  return action==='scan'?Response.json({},{status:502}):Response.json({job:null});
 }});
 await worker.step();
 assert.deepEqual(actions,['scan','claim']);
});

test('Without the worker token the scan setup is unchanged',()=>{
 const queueFactory=()=>assert.fail('no queue');
 assert.equal(bidLeadConfig({},{queueFactory}).hermes,null);
 assert.equal(bidLeadConfig({HERMES_WORKER_TOKEN:'short'},{queueFactory}).hermes,null);
});

test('Scan all needs the scan token, and one bad mailbox does not stop the rest',async()=>{
 const live={A2Z_MODE:'live',BID_DRY_RUN_TOKEN:'b'.repeat(32)},seen=[];
 const handler=createBidDryRunHandler(live,undefined,undefined,undefined,{directoryFactory:()=>({}),scanAll:async(_env,{fresh})=>{seen.push(fresh);return [];}});
 const post=bearer=>handler(new Request('https://inbox.test',{method:'POST',headers:{Authorization:'Bearer '+bearer,'Content-Type':'application/json'},body:'{"all":true,"fresh":true}'}));
 assert.equal((await post('c'.repeat(32))).status,401);
 assert.equal((await post(live.BID_DRY_RUN_TOKEN)).status,204);
 assert.deepEqual(seen,[true]);
 const directory={list:async()=>['a@x.test','b@x.test','c@x.test'].map(email=>({email,status:'active'})),credential:async email=>email==='c@x.test'?null:'pw'};
 const results=await scanAllMailboxes(env,{directory,config:{hermes:{prune:async()=>{}}},makeMailbox:()=>({}),activity:(_email,run)=>run(),
  run:async({email})=>{if (email==='a@x.test') throw new Error('highlevel_http_401');return {retryable:2};}});
 assert.deepEqual(results,[{email:'a@x.test',status:'failed',detail:'highlevel_http_401'},{email:'b@x.test',status:'ok',waiting:2},{email:'c@x.test',status:'skipped'}]);
});

test('Scan status for Jose says unknown, never zero, when nothing was scanned',async()=>{
 const none=await bidScanStatus({email:'a@x.test',env:{}},{report:async()=>null,activity:async()=>null});
 assert.equal(none.scanned,false);assert.equal(none.counts,null);assert.equal(none.waitingForAi,null);
 assert.deepEqual(none.hermes,{configured:false,online:null,lastSeen:null,waiting:null,model:null});
});

test('The worker talks to a real local server and stops at its own time limit',async()=>{
 const server=createServer((request,response)=>{
  if (request.url==='/api/chat') {let text='';request.on('data',chunk=>{text+=chunk;}).on('end',()=>{if (JSON.parse(text).model==='slow') return;response.end(JSON.stringify({done_reason:'stop',message:{content:'{"invites":[]}'}}));});}
 }).listen(0,'127.0.0.1');
 await new Promise(resolve=>server.once('listening',resolve));
 try {
  const base={HERMES_WORKER_TOKEN:token,HERMES_URL:'http://127.0.0.1:'+server.address().port},job={prompt:'p',schema:{},receivedDate:'2026-12-10',email:'é'};
  assert.equal(await askHermes(settings({...base,HERMES_MODEL:'m'}),job),'{"invites":[]}');
  await assert.rejects(askHermes({...settings({...base,HERMES_MODEL:'slow'}),timeoutMs:150},job),error=>error.name==='TimeoutError');
 } finally {server.closeAllConnections();server.close();}
});
