import test from 'node:test';
import assert from 'node:assert/strict';
import {createHostedHandler} from '../netlify/functions/ionos.mjs';

const actor='admin@example.test',rep='rep@example.test';
const env={A2Z_MODE:'live',SESSION_SECRET:'fixture-session-secret-32-characters-long',IONOS_ALLOWED_MAILBOXES:actor+','+rep,ADMIN_EMAILS:actor,
 ESTIMATING_DESK_URL:'https://desk.example.test',ESTIMATING_DESK_IMPORT_SECRET:'x'.repeat(32),GHL_CONTACTS_PIT_TOKEN:'fixture',GHL_CONTACTS_LOCATION_ID:'loc-fixture',MAIL_INDEX_DATABASE_URL:'postgresql://fixture.invalid/db'};
async function app() {
 const bookings=[],proxies=[];
 class Imap {on(){} async connect(){} close(){}}
 const handler=createHostedHandler(env,{Imap,
  directoryFactory:()=>({async access(email){return {allowed:true,name:email,role:email===actor?'admin':'user',admin:false};},async credential(){return 'fixture-password';},async list(){return [actor,rep].map(email=>({email,name:email,status:'active',role:email===actor?'admin':'user'}));}}),
  adminFactory:()=>({async record(){}}),
  bookLead:async input=>{bookings.push(input);return {status:202,accepted:true};},
  fetcher:async(url,options)=>{proxies.push({url,body:JSON.parse(options.body)});return Response.json({users:[{email:actor,name:'Admin'},{email:rep,name:'Rep'}],self:{email:actor,name:'Admin'}});},
  archiveFactory:()=>({async query(sql){return {rows:[]};}}),
 });
 const call=(action,body,token,mailbox)=>handler(new Request('https://inbox.example.test/.netlify/functions/ionos?action='+action,{method:body?'POST':'GET',headers:{...(body?{'Content-Type':'application/json'}:{}),...(token?{Authorization:'Bearer '+token}:{}),...(mailbox?{'X-A2Z-Mailbox':mailbox}:{})},body:body?JSON.stringify(body):undefined}));
 return {call,bookings,proxies};
}

test('lead options and booking use signed-in actor while admin views another rep mailbox',async()=>{
 const instance=await app();
 assert.equal((await instance.call('lead-options')).status,401);
 const token=(await (await instance.call('login',{email:actor,password:'fixture-password'})).json()).token;
 const options=await instance.call('lead-options',undefined,token,rep);
 assert.equal(options.status,200);assert.equal((await options.json()).self.email,actor);
 assert.equal(instance.proxies[0].body.requestedBy,actor);
 const response=await instance.call('lead-create',{address:'123 Example Ave',companyName:'GC',dueDate:'2026-12-20',assignedUserEmail:rep,multipleGcs:true,other_gcs:[{companyName:'Beta',contactId:'gc-beta'}]},token,rep);
 assert.equal(response.status,202);assert.equal(instance.bookings[0].email,actor);assert.equal(instance.bookings[0].input.assignedUserEmail,rep);
});

test('ordinary mailbox users cannot probe cross-mailbox ITB indicators',async()=>{
 const instance=await app();
 const token=(await (await instance.call('login',{email:rep,password:'fixture-password'})).json()).token;
 assert.equal((await instance.call('itb-mailboxes',{ids:['INBOX:1:1']},token)).status,403);
 const adminToken=(await (await instance.call('login',{email:actor,password:'fixture-password'})).json()).token;
 assert.equal((await instance.call('itb-mailboxes',{ids:'invalid'},adminToken)).status,400);
 assert.equal((await instance.call('itb-mailboxes',{ids:['INBOX:1:1']},adminToken)).status,200);
});
