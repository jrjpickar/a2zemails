import test from 'node:test';
import assert from 'node:assert/strict';
import {canOpenMailbox,roleOf,resolveMailboxSwitch,switchableMailboxes,MailboxSwitchError} from '../server/mailbox-roles.mjs';
import {teamDirectory} from '../server/team-directory.mjs';
import {createIonosMailbox,ionosConfig} from '../server/ionos.mjs';

function memoryStore() {
 let value=null, version=0;
 return {
  async get() {return value&&structuredClone(value);},
  async getWithMetadata() {return value?{data:structuredClone(value),etag:'v'+version}:null;},
  async setJSON(_key,data,options={}) {
   if (options.onlyIfNew&&value) return {modified:false};
   if (options.onlyIfMatch&&options.onlyIfMatch!=='v'+version) return {modified:false};
   value=structuredClone(data);version++;
   return {modified:true,etag:'v'+version};
  },
 };
}

const secret='fixture-session-key-only-000000000000000000000000000000';
const senior='boss@a2z.example', otherSenior='owner@a2z.example', admin='office@a2z.example', crew='crew@a2z.example', field='field@a2z.example';
const env={
 A2Z_MODE:'live',SESSION_SECRET:secret,IONOS_ALLOWED_MAILBOXES:crew+','+field,
 SENIOR_ADMIN_EMAILS:senior+','+otherSenior,ADMIN_EMAILS:admin+','+senior,
 GHL_IONOS_MAILBOX_PASSWORDS:JSON.stringify({[crew]:'fixture-crew',[admin]:'fixture-admin',[otherSenior]:'fixture-owner'}),
};

test('roles come from env and senior wins over admin', () => {
 assert.equal(roleOf(env,senior),'senior','listed in both: senior');
 assert.equal(roleOf(env,'Office@A2Z.example'),'admin');
 assert.equal(roleOf(env,crew),'user');
 assert.equal(roleOf({ADMIN_EMAIL:'solo@a2z.example'},'solo@a2z.example'),'admin','single ADMIN_EMAIL works');
});

test('admins open non-senior mailboxes, senior admins open any, members only their own', () => {
 assert.equal(canOpenMailbox(env,admin,crew),true);
 assert.equal(canOpenMailbox(env,admin,'office2@a2z.example'),true);
 assert.equal(canOpenMailbox(env,admin,senior),false);
 assert.equal(canOpenMailbox(env,admin,otherSenior),false);
 assert.equal(canOpenMailbox(env,senior,otherSenior),true);
 assert.equal(canOpenMailbox(env,senior,admin),true);
 assert.equal(canOpenMailbox(env,crew,field),false);
 assert.equal(canOpenMailbox(env,crew,crew),true);
});

test('switch resolves stored passwords and refuses without one', async () => {
 const directory=teamDirectory(env,{storeFactory:memoryStore,ttl:0});
 assert.deepEqual(await resolveMailboxSwitch(env,directory,{email:admin,password:'x'},crew),{email:crew,password:'fixture-crew'});
 await assert.rejects(resolveMailboxSwitch(env,directory,{email:admin,password:'x'},otherSenior),error=>error instanceof MailboxSwitchError&&error.status===403);
 await assert.rejects(resolveMailboxSwitch(env,directory,{email:crew,password:'x'},field),error=>error.status===403);
 await assert.rejects(resolveMailboxSwitch(env,directory,{email:senior,password:'x'},field),error=>error.status===409,'no saved password');
 await assert.rejects(resolveMailboxSwitch(env,directory,{email:senior,password:'x'},'stranger@a2z.example'),error=>error.status===403,'not in team');
 const list=await switchableMailboxes(env,directory,admin);
 assert.equal(list[0].email,admin,'self first');
 assert.equal(list.some(item=>item.role==='senior'),false,'admin never sees seniors');
 assert.equal(list.find(item=>item.email===field).ready,false);
 assert.equal((await switchableMailboxes(env,directory,senior)).some(item=>item.email===otherSenior),true);
});

test('hosted handler switches mailboxes by role and keeps admin actions on the signed-in person', async () => {
 const {createHostedHandler}=await import('../netlify/functions/ionos.mjs');
 const store=memoryStore();
 const opened=[];
 const records=[];
 class FakeImap {on(){} async connect(){} close(){}}
 const handler=createHostedHandler(env,{
  Imap:FakeImap,
  directoryFactory:value=>teamDirectory(value,{storeFactory:()=>store,ttl:0}),
  adminFactory:()=>({keywords:async()=>[],record:async(email,action)=>{records.push(email+':'+action);}}),
  mailboxFactory:config=>({mail:async()=>{opened.push(config.email+'|'+config.imap.auth.pass);return {email:config.email,mail:[],contacts:[]};}}),
 });
 const call=(action,{body,token,mailbox}={})=>handler(new Request('https://test.example/.netlify/functions/ionos?action='+action,{
  method:body?'POST':'GET',
  headers:{...(body?{'Content-Type':'application/json'}:{}),...(token?{Authorization:'Bearer '+token}:{}),...(mailbox?{'X-A2Z-Mailbox':mailbox}:{})},
  body:body?JSON.stringify(body):undefined,
 }));
 const signIn=async email=>(await (await call('login',{body:{email,password:'fixture-only'}})).json()).token;
 const adminToken=await signIn(admin), seniorToken=await signIn(senior), crewToken=await signIn(crew);
 assert.ok(adminToken&&seniorToken&&crewToken,'admins from ADMIN_EMAILS can sign in');

 const own=await (await call('mail',{token:adminToken})).json();
 assert.deepEqual(own.profile,{email:admin,admin:false,role:'admin',name:'Office'});

 const viewing=await (await call('mail',{token:adminToken,mailbox:crew})).json();
 assert.equal(viewing.email,crew);
 assert.deepEqual(viewing.profile.actor,{email:admin,name:'Office'});
 assert.equal(opened.at(-1),crew+'|fixture-crew','opens with the stored mailbox password');
 assert.ok(records.includes(admin+':switch'),'switch is audited under the actor');

 const blocked=await call('mail',{token:adminToken,mailbox:otherSenior});
 assert.equal(blocked.status,403);
 assert.equal((await blocked.json()).reason,'mailbox_switch');
 assert.equal((await call('mail',{token:crewToken,mailbox:field})).status,403,'members cannot switch');
 assert.equal((await call('mail',{token:seniorToken,mailbox:otherSenior})).status,200,'senior opens another senior');
 assert.equal((await call('mail',{token:seniorToken,mailbox:field})).status,409,'no password saved');

 const menu=await (await call('mailboxes',{token:adminToken})).json();
 assert.equal(menu.role,'admin');
 assert.equal(menu.mailboxes.some(item=>item.email===senior||item.email===otherSenior),false);
 assert.deepEqual((await (await call('mailboxes',{token:crewToken})).json()).mailboxes,[]);

 // Admin console stays with the signed-in senior admin even while viewing another mailbox.
 assert.equal((await call('team',{token:adminToken,mailbox:crew})).status,403,'admin is not a senior admin');
 assert.equal((await call('team',{token:seniorToken,mailbox:crew})).status,200);
 const team=await (await call('team',{token:seniorToken,mailbox:otherSenior,body:{op:'onboard',email:'hire@a2z.example'}})).json();
 assert.equal(team.users.find(user=>user.email==='hire@a2z.example').addedBy,senior,'recorded as the actor');
 assert.equal(team.users.find(user=>user.email===admin).role,'admin');
 assert.equal((await call('team',{token:seniorToken,body:{op:'offboard',email:admin}})).status,400,'admins are env managed');
 assert.equal((await call('team',{token:adminToken,body:{op:'promote-admin',email:crew}})).status,403,'admins cannot promote users');
 assert.equal((await call('team',{token:seniorToken,body:{op:'promote-admin',email:crew}})).status,200);
 assert.equal((await call('team',{token:crewToken})).status,403,'promoted admins cannot manage team access');
 const promoted=await (await call('mail',{token:crewToken})).json();
 assert.equal(promoted.profile.role,'admin');
 assert.equal(promoted.profile.admin,false,'senior privileges remain env only');
 assert.equal((await call('mail',{token:crewToken,mailbox:admin})).status,200,'promoted admins can open non-senior mailboxes');
 assert.equal((await call('mail',{token:crewToken,mailbox:otherSenior})).status,403,'promoted admins cannot open senior mailboxes');
 assert.equal((await call('team',{token:seniorToken,body:{op:'promote-senior',email:admin}})).status,400,'senior promotion is unavailable in the app');
});

test('MCP lists mailboxes by role and runs tools on a requested mailbox', async () => {
 const {createEmailMcp}=await import('../netlify/functions/email-mcp.mjs');
 const {mcpMailbox}=await import('../server/intel/mcp-auth.mjs');
 const store=memoryStore();
 const directoryFactory=value=>teamDirectory(value,{storeFactory:()=>store,ttl:0});
 const seen=[];
 const mcpEnv={...env,MCP_API_KEY:'r'.repeat(40),MCP_IONOS_EMAIL:admin,MCP_IONOS_PASSWORD:'fixture-admin'};
 const handler=createEmailMcp(mcpEnv,{
  makeMailbox:config=>({email:config.email}),
  mailbox:(value,options)=>mcpMailbox(value,options),directoryFactory,
  admin:{record:async()=>{}},preferences:()=>({}),
  contextFor:options=>{seen.push(options.email);return {llm:null,email:options.email};},
 });
 const rpc=async(method,params,headers={})=>(await handler(new Request('https://mail.example/mcp',{method:'POST',
  headers:{Authorization:'Bearer '+'r'.repeat(40),'Content-Type':'application/json',...headers},
  body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})}))).json();
 const list=await rpc('tools/list');
 assert.ok(list.result.tools.some(tool=>tool.name==='email_list_mailboxes'));
 assert.ok(list.result.tools.filter(tool=>tool.name!=='email_list_mailboxes').every(tool=>tool.inputSchema.properties.mailbox));
 const boxes=await rpc('tools/call',{name:'email_list_mailboxes',arguments:{}});
 assert.equal(boxes.result.structuredContent.role,'admin');
 assert.equal(boxes.result.structuredContent.mailboxes.some(item=>item.role==='senior'),false);

 await rpc('tools/call',{name:'email_get_health',arguments:{mailbox:crew}});
 assert.equal(seen.at(-1),crew,'tool context opened the requested mailbox');
 const denied=await rpc('tools/call',{name:'email_get_health',arguments:{mailbox:otherSenior}});
 assert.equal(denied.result.isError,true);
 assert.equal(denied.result.structuredContent.error,'mailbox_not_allowed');
 await rpc('tools/call',{name:'email_get_health',arguments:{}},{'X-A2Z-Mailbox':crew});
 assert.equal(seen.at(-1),crew,'header also selects the mailbox');
});

test('moving mail out of Spam tags it NotJunk for the server filter', async () => {
 const calls=[];
 class FakeImap {
  constructor(){this.capabilities=new Set();}
  on(){} async connect(){} close(){}
  async list(){return [{path:'INBOX',flags:new Set(['\\Inbox'])},{path:'Junk',flags:new Set(['\\Junk']),specialUse:'\\Junk'}];}
  async getMailboxLock(path){this.mailbox={uidValidity:5n,path};return {release(){}};}
  async messageFlagsRemove(uid,flags){calls.push('remove:'+flags.join(','));}
  async messageFlagsAdd(uid,flags){calls.push('add:'+flags.join(','));}
  async messageMove(uid,path){calls.push('move:'+path);return true;}
 }
 const mailbox=createIonosMailbox(ionosConfig({A2Z_MODE:'live',A2Z_ENABLE_LIVE:'true',IONOS_EMAIL:crew,IONOS_PASSWORD:'fixture-only'}),{Imap:FakeImap,transport:()=>({})});
 assert.deepEqual(await mailbox.update({id:'Junk:5:9',action:'move',destination:'Inbox'}),{ok:true});
 assert.deepEqual(calls,['remove:$Junk,Junk','add:$NotJunk,NotJunk','move:INBOX']);
});


test('a spam folder without the Junk marker still counts as Spam', async () => {
 const calls=[];
 class FakeImap {
  constructor(){this.capabilities=new Set();}
  on(){} async connect(){} close(){}
  async list(){return [{path:'INBOX',flags:new Set(['\\Inbox'])},{path:'INBOX.Spam',flags:new Set()}];}
  async getMailboxLock(path){this.mailbox={uidValidity:5n,path};return {release(){}};}
  async messageFlagsRemove(){throw new Error('no keywords');}
  async messageFlagsAdd(){}
  async messageMove(uid,path){calls.push('move:'+path);return true;}
 }
 const mailbox=createIonosMailbox(ionosConfig({A2Z_MODE:'live',A2Z_ENABLE_LIVE:'true',IONOS_EMAIL:crew,IONOS_PASSWORD:'fixture-only'}),{Imap:FakeImap,transport:()=>({})});
 assert.deepEqual(await mailbox.update({id:'INBOX.Spam:5:9',action:'move',destination:'Inbox'}),{ok:true});
 assert.deepEqual(await mailbox.update({id:'INBOX:5:9',action:'move',destination:'Spam'}),{ok:true});
 assert.deepEqual(calls,['move:INBOX','move:INBOX.Spam']);
});

test('user promotion persists as admin while senior roles stay environment-only', async () => {
 const store=memoryStore();
 const directory=teamDirectory(env,{storeFactory:()=>store,ttl:0});
 await assert.rejects(directory.update(admin,{op:'promote-admin',email:crew}),/Only a senior admin/);
 await assert.rejects(directory.update(crew,{op:'promote-admin',email:crew}),/Only a senior admin/);
 await assert.rejects(directory.update(senior,{op:'promote-admin',email:admin}),/active user/);
 await assert.rejects(directory.update(senior,{op:'promote-admin',email:'missing@a2z.example'}),/active user/);
 await directory.update(senior,{op:'offboard',email:field});
 await assert.rejects(directory.update(senior,{op:'promote-admin',email:field}),/active user/);
 await directory.update(senior,{op:'promote-admin',email:crew});
 const fresh=teamDirectory(env,{storeFactory:()=>store,ttl:0});
 assert.equal((await fresh.access(crew)).role,'admin');
 assert.equal((await fresh.access(crew)).admin,false);
 assert.equal((await fresh.list()).find(user=>user.email===crew).role,'admin');
 await assert.rejects(resolveMailboxSwitch(env,fresh,{email:crew,password:'own'},senior),error=>error.status===403);
 assert.equal((await resolveMailboxSwitch(env,fresh,{email:crew,password:'own'},admin)).email,admin);
 assert.equal((await switchableMailboxes(env,fresh,crew)).some(user=>user.role==='senior'),false);
 await assert.rejects(fresh.update(crew,{op:'promote-admin',email:field}),/Only a senior admin/);
 await assert.rejects(fresh.update(senior,{op:'promote-senior',email:crew}),/Unknown team action/);
 // Even a legacy senior value in stored data must never grant senior permissions.
 const raw=await store.get();
 raw.users[crew].role='senior';
 await store.setJSON('directory',raw);
 const envOnly=teamDirectory(env,{storeFactory:()=>store,ttl:0});
 assert.equal((await envOnly.access(crew)).role,'user');
 assert.equal((await envOnly.access(crew)).admin,false);
 assert.equal((await envOnly.access(senior)).role,'senior');
});
