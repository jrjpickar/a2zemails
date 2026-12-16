import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

const files=new URL('../integrations/estimating-desk/netlify/functions/',import.meta.url);
const json=(statusCode,data)=>({statusCode,body:JSON.stringify(data)});
const base=()=>({id:'a'.repeat(64),dueDate:'2026-12-30',address:'1 Test St',projectName:'Test',companyName:'GC',firstName:'Alex',lastName:'Smith',email:'alex@example.test',phone:'2125551234',contactType:'General Contractor',planhubLink:'',photosLink:'',requestedBy:'self@example.test',locationId:'location'});
async function fixture(file='inbox-lead-booking.js'){
 const state={booking:base(),users:[{email:'self@example.test',name:'Self',userId:'u-self'},{email:'other@example.test',name:'Other',userId:'u-other'},{email:'unlinked@example.test',name:'Unlinked'}],booked:[],reads:[],verified:[],matches:[],error:null};
 const auth={authJson:json,withHealth:(_name,handler)=>handler,signSession:user=>{state.session=user;return 'signed';},
  readAccess:async(_event,options)=>{state.reads.push({...options});if(state.readError)throw Error('private token');return state.users;},
  findAccess:(users,{email})=>users.find(user=>user.email===email)};
 const bridge={verifyInboxRequest:async(_event,options)=>{state.verified.push(options);return state.error?{error:state.error}:{booking:state.booking,access:state.users[0],headers:{authorization:'redacted'}};},respond:(code,error,extra={})=>json(code,{error,...extra})};
 const cleaner=gc=>{const phone=String(gc.phone||'').replace(/\D/g,'');return phone.length===10||gc.contactId?{companyName:gc.companyName||'',contactId:gc.contactId||'',phone:phone?'+1'+phone:'',email:(gc.email||'').toLowerCase(),assignedUserId:'',status:'waiting'}:null;};
 const deps={'../lib/auth':auth,'../lib/inbox-bridge':bridge,'../lib/due-dates':{cleanOtherGc:cleaner},'../lib/lead-duplicates':{deskCandidates:async()=>[],findLeadDuplicates:()=>state.matches,publicMatch:match=>match},'./ghl-job':{handler:async event=>{state.booked.push(JSON.parse(event.body));return json(200,{ok:true});}}};
 const exports={};
 vm.runInNewContext(await readFile(new URL(file,files),'utf8'),{exports,require:name=>{if(!deps[name])throw Error(name);return deps[name];},console});
 state.call=()=>exports.handler({httpMethod:'POST',body:JSON.stringify(state.booking),headers:{}},{});
 return state;
}

test('Desk booking defaults to current requester and forwards existing idempotent workflow',async()=>{
 const f=await fixture();assert.equal((await f.call()).statusCode,200);
 assert.equal(f.booked[0].selectedAssignedUserId,'u-self');
 assert.equal(f.booked[0].action,'create_job');
 assert.equal(f.booked[0].opportunity_id,'booking-inbox-'+f.booking.id.slice(0,32));
 assert.equal(f.session.id,'u-self');
 assert.deepEqual(f.reads[0],{fresh:true,strict:true});
 assert.equal(f.verified[0].maxBody,36000);
});

test('Desk booking resolves assignment by email and normalizes other GCs',async()=>{
 const f=await fixture();Object.assign(f.booking,{assignedUserEmail:'other@example.test',multipleGcs:true,other_gcs:[{companyName:'Second GC',phone:'212-555-2345',email:'PM@EXAMPLE.TEST',temperature:'Warm'}]});
 assert.equal((await f.call()).statusCode,200);
 assert.equal(f.booked[0].selectedAssignedUserId,'u-other');
 assert.equal(f.booked[0].other_gcs[0].phone,'+12125552345');
 assert.equal(f.booked[0].other_gcs[0].email,'pm@example.test');
 assert.equal(f.booked[0].multipleGcs,true);
});

test('Desk rejects forged assignments, malformed GC data and excessive arrays',async()=>{
 const bad=[{selectedAssignedUserId:'arbitrary'},{sessionUserId:'arbitrary'},{assignedUserEmail:'missing@example.test'},{assignedUserEmail:'unlinked@example.test'},{multipleGcs:'yes'},{other_gcs:{}},{multipleGcs:false,other_gcs:[{companyName:'GC',phone:'2125551111'}]},
  {multipleGcs:true,other_gcs:Array(21).fill({companyName:'GC',phone:'2125551111'})},
  ...[{companyName:'GC',email:'pm@example.test'},{companyName:'GC',phone:'2125551111',assignedUserId:'forged'},{companyName:'x'.repeat(121),phone:'2125551111'},{companyName:'GC',phone:'2125551111',email:'bad'}].map(gc=>({multipleGcs:true,other_gcs:[gc]}))];
 for(const input of bad){const f=await fixture();Object.assign(f.booking,input);assert.equal((await f.call()).statusCode,400,JSON.stringify(input));assert.equal(f.booked.length,0);}
});

test('Desk duplicate/auth/access failures prevent booking',async()=>{
 const f=await fixture();f.matches=[{reason:'same_address_company'}];assert.equal((await f.call()).statusCode,409);assert.equal(f.booked.length,0);
 f.booking.allowDuplicate=true;assert.equal((await f.call()).statusCode,200);
 const denied=await fixture();denied.error=json(401,{error:'Unauthorized'});assert.equal((await denied.call()).statusCode,401);assert.equal(denied.reads.length,0);
 const unavailable=await fixture();unavailable.readError=true;assert.equal((await unavailable.call()).statusCode,503);assert.equal(unavailable.booked.length,0);
 const revoked=await fixture();revoked.users=[];assert.equal((await revoked.call()).statusCode,403);
});

test('Desk options returns email/name only for current linked users and self',async()=>{
 const f=await fixture('inbox-lead-options.js');const response=await f.call();assert.equal(response.statusCode,200);
 assert.deepEqual(JSON.parse(response.body),{users:[{email:'self@example.test',name:'Self'},{email:'other@example.test',name:'Other'}],self:{email:'self@example.test',name:'Self'}});
 assert.deepEqual(f.reads[0],{fresh:true,strict:true});
 f.readError=true;assert.equal((await f.call()).statusCode,503);
});
