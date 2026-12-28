import test from 'node:test';
import assert from 'node:assert/strict';
import {LEAD_FILE_LIMIT,leadFileIds,leadFileLinks,openLeadFiles} from '../server/lead-file-links.mjs';
import {createHostedHandler} from '../netlify/functions/ionos.mjs';

const email='rep@example.com';
const env={A2Z_MODE:'live',SESSION_SECRET:'fixture-session-key-only-000000000000000000',IONOS_ALLOWED_MAILBOXES:email,URL:'https://inbox.example',
 B2_KEY_ID:'k',B2_APPLICATION_KEY:'secret',B2_BUCKET:'fixture-bucket',B2_ENDPOINT:'https://s3.us-west-004.backblazeb2.com'};
function storage() {
 const objects=new Map(),puts=[],events=[];
 const uploads=new Map();
 const client={async send(command) {
  const {Key,Body,ContentDisposition,PartNumber,MultipartUpload}=command.input;
  const operation=command.constructor.name;
  if (operation==='CreateMultipartUploadCommand') {
   uploads.set(Key,{ContentDisposition,size:0});events.push('start');return {UploadId:Key};
  }
  if (operation==='UploadPartCommand') {
   assert.ok(Body.length<=8*1024*1024);uploads.get(Key).size+=Body.length;
   events.push(Body.length);return {ETag:String(PartNumber)};
  }
  if (operation==='CompleteMultipartUploadCommand') {
   assert.ok(MultipartUpload.Parts.every(({ETag,PartNumber})=>ETag===String(PartNumber)));
   const upload=uploads.get(Key);objects.set(Key,{ContentDisposition:upload.ContentDisposition,size:upload.size});
   events.push('complete');uploads.delete(Key);return {};
  }
  if (operation==='AbortMultipartUploadCommand') {events.push('abort');uploads.delete(Key);return {};}
  if (command.constructor.name==='PutObjectCommand') {puts.push(Key);objects.set(Key,{size:Body.length,ContentDisposition});return {};}
  if (!objects.has(Key)) throw Object.assign(new Error('missing'),{name:'NotFound',$metadata:{httpStatusCode:404}});
  const item=objects.get(Key);return {ContentDisposition:item.ContentDisposition,ContentLength:item.size};
 }};
 return {objects,puts,events,links:()=>leadFileLinks(env,{client,sign:async(_,command,{expiresIn})=>'https://b2.example/'+command.input.Key+'?a=1&e='+expiresIn})};
}
async function setup(extra={}) {
 const files={'2':{name:"Plans & <specs>.pdf",type:'application/pdf',content:Buffer.from('%PDF')},'3':{name:'Bid set.ZIP',type:'application/zip',content:Buffer.from('PK')},
  '4':{name:'run.exe',type:'x',content:Buffer.from('MZ')},...extra};
 const store=storage(),loads=[];
 class Imap {on(){} async connect(){} close(){}}
 const jobs=new Map();
 const leadFileJobsFactory=(email,id)=>({
  async start(message,part){jobs.set(email+id,{data:{state:'queued',message,part,startedAt:Date.now()},etag:'1'});},
  async get(){return jobs.get(email+id);},
  async save(data,etag) {
   if (jobs.get(email+id)?.etag!==etag) return {modified:false};
   const next=String(Number(etag)+1);jobs.set(email+id,{data,etag:next});return {modified:true,etag:next};
  },
  async remove(){jobs.delete(email+id);},
 });
 const deps={Imap,directoryFactory:()=>({access:async()=>({allowed:true,role:'user',name:'Rep'}),credential:async()=>null}),
  adminFactory:()=>({record:async()=>{},keywords:async()=>[]}),labelsFactory:()=>({}),notesFactory:()=>({}),deliveriesFactory:()=>({}),leadFilesFactory:store.links,leadFileJobsFactory,
  mailboxFactory:()=>({streamAttachment:async(id,part,limit,consume)=>{
   assert.equal(limit,LEAD_FILE_LIMIT);assert.equal(id,'INBOX:1:2');
   loads.push(part);
   const file=files[part];if (!file) return null;
   return consume({...file,content:Buffer.isBuffer(file.content)?[file.content]:file.content});
  }})};
 const pending=[];
 const worker=createHostedHandler(env,{...deps,leadFileWorker:true});
 const handler=createHostedHandler(env,{...deps,fetcher:async(url,options)=>{
  pending.push(()=>worker(new Request(url,options)));return new Response(null,{status:202});
 }});
 const call=(action,body,token)=>handler(new Request('https://preview.example/.netlify/functions/ionos?action='+action,{method:'POST',
  headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},body:JSON.stringify(body)}));
 const {token}=await (await call('login',{email,password:'x'})).json();
 const enqueue=(part,auth=token)=>call('lead-file-create',{id:'INBOX:1:2',part},auth);
 const status=id=>call('lead-file-status',{id},token);
 const run=()=>pending.shift()?.();
 return {...store,loads,handler,enqueue,status,run,async create(part,auth=token){
  const queued=await enqueue(part,auth);
  if (queued.status!==202) return queued;
  const {id}=await queued.json();
  await run();
  return status(id);
 },open:url=>handler(new Request(url))};
}

test('a received PDF gets a lasting link that opens without sign-in and signs a fresh URL',async()=>{
 const app=await setup();
 assert.equal((await app.create('2',null)).status,401,'creating a link needs sign-in');
 const {url,name}=await (await app.create('2')).json();
 assert.match(url,/^https:\/\/inbox\.example\/\.netlify\/functions\/ionos\?action=lead-file&id=[\w-]{43}$/);
 assert.equal(name,"Plans & <specs>.pdf");
 const again=await (await app.create('2')).json();
 assert.equal(again.url,url);assert.equal(again.name,name);
 assert.equal(app.puts.length,1);assert.deepEqual(app.loads,['2'],'a repeat click reuses the stored copy');
 const opened=await app.open(url);
 assert.equal(opened.status,302);
 assert.match(opened.headers.get('location'),/^https:\/\/b2\.example\/lead-files\/.*e=3600$/);
 const zip=await (await app.create('3')).json();
 const both=await app.open(url+','+zip.url.split('id=')[1]);
 assert.equal(both.status,200);
 const html=await both.text();
 assert.match(html,/Plans &amp; &lt;specs&gt;\.pdf/);assert.match(html,/Bid set\.ZIP/);assert.doesNotMatch(html,/<specs>/);
});

test('only PDF and ZIP files get links, and unknown links show not found',async()=>{
 const app=await setup();
 assert.equal((await app.create('4')).status,422);
 assert.equal((await app.create('9')).status,422);
 assert.equal(app.puts.length,0);
 for (const id of ['A'.repeat(43),'../../shared/x','']) assert.equal((await app.open('https://inbox.example/.netlify/functions/ionos?action=lead-file&id='+id)).status,404);
 assert.equal(leadFileIds(Array(11).fill('A'.repeat(43)).join(',')),null);
 assert.equal((await openLeadFiles(null,()=>assert.fail('no storage call'))).status,404);
});

test('large inbound PDF copies in background with bounded parts and opens only after completion',async()=>{
 const mib=1024*1024;
 const block=Buffer.alloc(mib,42);
 const content=(async function*(){for(let i=0;i<101;i++) yield block;})();
 const app=await setup({'5':{name:'Large plan set.pdf',content}});
 const queued=await app.enqueue('5');
 assert.equal(queued.status,202);
 const {id}=await queued.json();
 assert.equal((await app.status(id)).status,202);
 assert.deepEqual(app.loads,[]);
 await app.run();
 const {url}=await (await app.status(id)).json();
 assert.equal((await app.open(url)).status,302);
 assert.deepEqual(app.events,['start',...Array(12).fill(8*mib),5*mib,'complete']);
 assert.equal([...app.objects.values()][0].size,101*mib);
});

test('a failed IMAP stream aborts multipart storage and never publishes a file',async()=>{
 const content=(async function*(){
  yield Buffer.alloc(8*1024*1024);
  throw new Error('IMAP disconnected');
 })();
 const app=await setup({'5':{name:'Interrupted plans.pdf',content}});
 const failed=await app.create('5');
 assert.equal(failed.status,422);
 assert.match((await failed.json()).error,/Could not copy the attachment/);
 assert.deepEqual(app.events,['start',8*1024*1024,'abort']);
 assert.equal(app.objects.size,0);
});
