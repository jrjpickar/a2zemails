import test from 'node:test';
import assert from 'node:assert/strict';
import {createHostedHandler} from '../netlify/functions/ionos.mjs';
test('ordinary sends do not depend on configured SQL availability',async()=>{
 const email='rep@example.com'; let sends=0,sql=0;
 class Imap {on(){} async connect(){} close(){}}
 const handler=createHostedHandler({A2Z_MODE:'live',SESSION_SECRET:'fixture-session-key-only-000000000000000000',
  IONOS_ALLOWED_MAILBOXES:email,MAIL_INDEX_DATABASE_URL:'postgres://unavailable.invalid/db'},{
  Imap,preferencesFactory:()=>({proposalSendMarker:async()=>null,loadDraft:async()=>null,deskOpportunity:async()=>''}),
  directoryFactory:()=>({access:async()=>({allowed:true,role:'user',name:'Rep'})}),
  adminFactory:()=>({record:async()=>{},keywords:async()=>[]}),labelsFactory:()=>({}),notesFactory:()=>({}),deliveriesFactory:()=>({}),
  mailboxFactory:()=>({send:async input=>{sends++;return {messageId:'<x>',accepted:[input.to],rejected:[],sentSaved:true};}}),
  followUpStoreFactory:()=>{sql++;throw Error('SQL unavailable');}
 });
 const post=(action,body,token)=>handler(new Request('https://inbox.example/.netlify/functions/ionos?action='+action,{
  method:'POST',headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},body:JSON.stringify(body)
 }));
 const {token}=await (await post('login',{email,password:'x'})).json();
 assert.ok(token);
 const response=await post('send',{id:'out-1269fce3-ae54-4d08-bd4c-618f4828ea13',to:'gc@example.com',subject:'Hello',body:'Hello',savedDraft:true},token);
 assert.equal(response.status,200);assert.equal(sends,1);assert.equal(sql,0);
});
