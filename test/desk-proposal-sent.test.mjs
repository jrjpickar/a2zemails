import test from 'node:test';
import assert from 'node:assert/strict';
import {mailboxPreferences} from '../server/mail-preferences.mjs';
import {createMailFeedHandler} from '../netlify/functions/mail-feed.mjs';
import {createHostedHandler} from '../netlify/functions/ionos.mjs';

const id='1269fce3-ae54-4d08-bd4c-618f4828ea13',email='rep@example.com';
const pdf=Buffer.from('%PDF-1.4 fixture').toString('base64');
const env={A2Z_MODE:'live',SESSION_SECRET:'fixture-session-key-only-000000000000000000',IONOS_ALLOWED_MAILBOXES:email,
 MCP_MAIL_DRAFT_TOKEN:'fixture-mail-draft-token-at-least-32-characters',MCP_IONOS_EMAIL:email,MCP_IONOS_PASSWORD:'test',
 ESTIMATING_DESK_URL:'https://desk.example',ESTIMATING_DESK_IMPORT_SECRET:'s'.repeat(40),GHL_CONTACTS_PIT_TOKEN:'pit-fixture',GHL_CONTACTS_LOCATION_ID:'QUcu2PEAxPV1sQm1GQCq'};
function memory() {
 const records=new Map();
 return {
  async get(key) {return records.get(key)?.data??null;},
  async getMetadata(key) {return records.get(key)||null;},
  async list({prefix}) {return {blobs:[...records.keys()].filter(key=>key.startsWith(prefix)).map(key=>({key}))};},
  async setJSON(key,data,{metadata,onlyIfNew}={}) {if (onlyIfNew&&records.has(key)) return {modified:false};records.set(key,{data,metadata});return {modified:true};},
  async delete(key) {records.delete(key);},
 };
}
async function setup({desk,sendFails=false}={}) {
 const store=memory(),calls=[],sent=[];
 const preferences=address=>mailboxPreferences(address,store);
 const feed=createMailFeedHandler(env,{preferences,makeMailbox:()=>assert.fail('no IMAP'),directoryFactory:()=>({access:async()=>({allowed:true})})});
 const draft=extra=>feed(new Request('https://inbox.example/api/mcp/mail/proposal-draft',{method:'POST',headers:{Authorization:'Bearer '+env.MCP_MAIL_DRAFT_TOKEN},
  body:JSON.stringify({id,to:'gc@example.com',subject:'Proposal',body:'Hello',attachments:[{name:'p.pdf',data:pdf}],...extra})}));
 class Imap {on(){} async connect(){} close(){}}
 const handler=createHostedHandler(env,{Imap,preferencesFactory:preferences,
  uploadsFactory:()=>({clean:async()=>{}}),
  directoryFactory:()=>({access:async()=>({allowed:true,role:'user',name:'Rep'}),credential:async()=>null}),
  adminFactory:()=>({record:async()=>{},keywords:async()=>[]}),labelsFactory:()=>({}),notesFactory:()=>({}),deliveriesFactory:()=>({}),
  mailboxFactory:()=>({send:async input=>{if (sendFails) throw new Error('smtp');sent.push(input.id);return {messageId:'<x>',accepted:[input.to],rejected:[],sentSaved:true};}}),
  fetcher:async(url,options)=>{calls.push({url:String(url),authorization:options.headers.Authorization,body:JSON.parse(options.body)});return desk(calls.length);}});
 const post=(action,body,token)=>handler(new Request('https://inbox.example/.netlify/functions/ionos?action='+action,{method:'POST',
  headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},body:JSON.stringify(body)}));
 const {token}=await (await post('login',{email,password:'x'})).json();
 assert.ok(token);
 return {store,calls,sent,draft,preferences,post:(action,body)=>post(action,body,token),
  send:()=>post('send',{id:'out-'+id,to:'gc@example.com',subject:'Proposal',body:'Hello',savedDraft:true},token)};
}
const ok=body=>()=>Response.json(body);

test('sending a Desk proposal draft moves its opportunity, even after the draft is edited',async()=>{
 const app=await setup({desk:ok({ok:true,moved:true})});
 assert.equal((await app.draft({deskOpportunityId:'opp_1'})).status,200);
 const edited=await app.post('draft',{id,to:'gc@example.com',cc:'',subject:'Proposal v2',body:'Edited',deskOpportunityId:'someone-else'});
 assert.equal(edited.status,200);
 assert.equal(await app.preferences(email).deskOpportunity(id),'opp_1','the browser cannot change or drop the job');
 const data=await (await app.send()).json();
 assert.deepEqual(data.desk,{status:'moved'});
 assert.deepEqual(app.calls,[{url:'https://desk.example/.netlify/functions/inbox-proposal-sent',authorization:'Bearer '+env.ESTIMATING_DESK_IMPORT_SECRET,
  body:{requestedBy:email,locationId:env.GHL_CONTACTS_LOCATION_ID,opportunityId:'opp_1'}}]);
});

test('ordinary mail never calls the Desk, and the browser cannot attach a job',async()=>{
 const app=await setup({desk:()=>assert.fail('no Desk call')});
 await app.post('draft',{id,to:'gc@example.com',cc:'',subject:'Hi',body:'Hi',deskOpportunityId:'opp_1'});
 const data=await (await app.send()).json();
 assert.equal(app.sent.length,1);assert.equal(data.desk,undefined);
});

test('a failed email does not move the job',async()=>{
 const app=await setup({desk:()=>assert.fail('no Desk call'),sendFails:true});
 await app.draft({deskOpportunityId:'opp_1'});
 assert.equal((await app.send()).status,502);
 assert.equal(await app.preferences(email).deskOpportunity(id),'opp_1','a retry can still move it');
});

test('a Desk failure retries once and is reported without failing the email',async()=>{
 const app=await setup({desk:()=>Response.json({error:'x'},{status:502})});
 await app.draft({deskOpportunityId:'opp_1'});
 const response=await app.send();
 assert.equal(response.status,200);
 assert.equal((await response.json()).desk.status,'failed');
 assert.equal(app.calls.length,2);assert.equal(app.sent.length,1);
 const recovered=await setup({desk:count=>count===1?new Response('',{status:503}):Response.json({ok:true,moved:false})});
 await recovered.draft({deskOpportunityId:'opp_1'});
 assert.deepEqual((await (await recovered.send()).json()).desk,{status:'unchanged'});
});

test('an invalid Desk opportunity is refused',async()=>{
 const app=await setup({desk:ok({})});
 assert.equal((await app.draft({deskOpportunityId:'../x'})).status,400);
});
