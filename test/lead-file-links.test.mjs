import test from 'node:test';
import assert from 'node:assert/strict';
import {leadFileIds,leadFileLinks,openLeadFiles} from '../server/lead-file-links.mjs';
import {createHostedHandler} from '../netlify/functions/ionos.mjs';

const email='rep@example.com';
const env={A2Z_MODE:'live',SESSION_SECRET:'fixture-session-key-only-000000000000000000',IONOS_ALLOWED_MAILBOXES:email,URL:'https://inbox.example',
 B2_KEY_ID:'k',B2_APPLICATION_KEY:'secret',B2_BUCKET:'fixture-bucket',B2_ENDPOINT:'https://s3.us-west-004.backblazeb2.com'};
function storage() {
 const objects=new Map(),puts=[];
 const client={async send(command) {
  const {Key,Body,ContentDisposition}=command.input;
  if (command.constructor.name==='PutObjectCommand') {puts.push(Key);objects.set(Key,{Body,ContentDisposition});return {};}
  if (!objects.has(Key)) throw Object.assign(new Error('missing'),{name:'NotFound',$metadata:{httpStatusCode:404}});
  const item=objects.get(Key);return {ContentDisposition:item.ContentDisposition,ContentLength:item.Body.length};
 }};
 return {objects,puts,links:()=>leadFileLinks(env,{client,sign:async(_,command,{expiresIn})=>'https://b2.example/'+command.input.Key+'?a=1&e='+expiresIn})};
}
async function setup() {
 const files={'2':{name:"Plans & <specs>.pdf",type:'application/pdf',content:Buffer.from('%PDF')},'3':{name:'Bid set.ZIP',type:'application/zip',content:Buffer.from('PK')},
  '4':{name:'run.exe',type:'x',content:Buffer.from('MZ')}};
 const store=storage(),loads=[];
 class Imap {on(){} async connect(){} close(){}}
 const handler=createHostedHandler(env,{Imap,directoryFactory:()=>({access:async()=>({allowed:true,role:'user',name:'Rep'}),credential:async()=>null}),
  adminFactory:()=>({record:async()=>{},keywords:async()=>[]}),labelsFactory:()=>({}),notesFactory:()=>({}),deliveriesFactory:()=>({}),leadFilesFactory:store.links,
  mailboxFactory:()=>({attachment:async(id,part)=>{loads.push(part);return files[part]||null;}})});
 const call=(action,body,token)=>handler(new Request('https://preview.example/.netlify/functions/ionos?action='+action,{method:'POST',
  headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},body:JSON.stringify(body)}));
 const {token}=await (await call('login',{email,password:'x'})).json();
 return {...store,loads,handler,create:(part,auth=token)=>call('lead-file-create',{id:'INBOX:1:2',part},auth),open:url=>handler(new Request(url))};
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
 assert.equal((await app.create('4')).status,400);
 assert.equal((await app.create('9')).status,404);
 assert.equal(app.puts.length,0);
 for (const id of ['A'.repeat(43),'../../shared/x','']) assert.equal((await app.open('https://inbox.example/.netlify/functions/ionos?action=lead-file&id='+id)).status,404);
 assert.equal(leadFileIds(Array(11).fill('A'.repeat(43)).join(',')),null);
 assert.equal((await openLeadFiles(null,()=>assert.fail('no storage call'))).status,404);
});
