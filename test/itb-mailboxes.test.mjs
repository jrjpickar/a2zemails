import test from 'node:test';
import assert from 'node:assert/strict';
import {findItbMailboxes,findItbMailboxBatch} from '../server/itb-mailboxes.mjs';
import {mailboxKey} from '../server/archive-index.mjs';
const users=[{email:'rep@example.test',name:'Rep',role:'user',status:'active'},
 {email:'other@example.test',name:'Other rep',role:'user',status:'active'},
 {email:'senior@example.test',name:'Senior',role:'senior',status:'active'},
 {email:'former@example.test',name:'Former',role:'user',status:'offboarded'}];
const directory=(role='admin')=>({async access(){return {allowed:true,role};},async list(){return users;}});
// The mode read (mail_search_config) runs before lookups; select lookups by SQL text, not call index.
const lookupCalls=calls=>calls.filter(call=>!call.sql.includes('mail_search_config'));
const base={actorEmail:'admin@example.test',email:'rep@example.test',id:'INBOX:3:12',directory:directory()};
function queryFor(message={category:'Bid Invitations',messageId:'<itb.123@gc.example>'}){
 const calls=[];
 return {calls,query:async(sql,params)=>{calls.push({sql,params});return {rows:sql.startsWith('SELECT data')?[{data:message}]:[
  {mailbox_key:mailboxKey('other@example.test')},{mailbox_key:mailboxKey('senior@example.test')},{mailbox_key:mailboxKey('former@example.test')} ]};}};
}

test('admin ITB duplicate lookup returns only active allowed mailbox identities',async()=>{
 const {query,calls}=queryFor();
 const result=await findItbMailboxes({...base,query});
 assert.deepEqual(result,{available:true,mailboxes:[{email:'other@example.test',name:'Other rep'}],match:'message-id'});
 assert.deepEqual(lookupCalls(calls)[0].params,[mailboxKey(base.email),base.id]);
 assert.deepEqual(lookupCalls(calls)[1].params,[[mailboxKey('other@example.test')],'<itb.123@gc.example>']);
 assert.ok(!JSON.stringify(result).includes('itb.123'));
});

test('senior can see active senior matches; ordinary users cannot run cross-mailbox SQL',async()=>{
 const result=await findItbMailboxes({...base,directory:directory('senior'),query:queryFor().query});
 assert.deepEqual(result.mailboxes.map(user=>user.email),['other@example.test','senior@example.test']);
 await assert.rejects(findItbMailboxes({...base,directory:directory('user'),query:()=>assert.fail('queried')}),{status:403});
 await assert.rejects(findItbMailboxes({...base,email:'senior@example.test',query:()=>assert.fail('queried')}),{status:403});
});

test('non-ITB, missing Message-ID and missing index never create subject-only matches',async()=>{
 let fixture=queryFor({category:'Invoices',messageId:'<id@example.test>'});
 assert.equal((await findItbMailboxes({...base,query:fixture.query})).mailboxes.length,0);
 assert.equal(fixture.calls.length,1);
 for (const messageId of ['', 'bad', '<bad\n@id>', '<one@two> <three@four>']){
  fixture=queryFor({category:'Bid Invitations',messageId,subject:'Identical project ITB'});
  assert.equal((await findItbMailboxes({...base,query:fixture.query})).available,false);
  assert.equal(fixture.calls.length,1);
 }
 assert.equal((await findItbMailboxes(base)).available,false);
 assert.equal((await findItbMailboxes({...base,query:async()=>({rows:[]})})).available,false);
 assert.equal((await findItbMailboxes({...base,query:async()=>{throw new Error('secret connection detail');}})).available,false);
});


test('batch lookup uses two SQL queries for 60 sources, deduplicates target identities and omits unknown rows',async()=>{
 const ids=Array.from({length:60},(_,index)=>'INBOX:3:'+index),calls=[];
 const query=async(sql,params)=>{
  calls.push({sql,params});
  return {rows:sql.startsWith('SELECT id,data')?ids.slice(0,59).map(id=>({id,data:{category:'Bid Invitations',messageId:'<itb.'+id.split(':').at(-1)+'@gc.example>'}})):[
   {mailbox_key:mailboxKey('other@example.test'),message_id:'<itb.0@gc.example>'},
   {mailbox_key:mailboxKey('other@example.test'),message_id:'<itb.0@gc.example>'},
   {mailbox_key:mailboxKey('senior@example.test'),message_id:'<itb.0@gc.example>'},
   {mailbox_key:mailboxKey('former@example.test'),message_id:'<itb.0@gc.example>'}]};
 };
 const result=await findItbMailboxBatch({...base,ids,query});
 assert.equal(lookupCalls(calls).length,2);
 assert.equal(result.available,true);
 assert.deepEqual(result.matches[ids[0]],[{email:'other@example.test',name:'Other rep'}]);
 assert.deepEqual(result.matches[ids[1]],[]);
 assert.equal(Object.hasOwn(result.matches,ids[59]),false);
 assert.deepEqual(lookupCalls(calls)[0].params,[mailboxKey(base.email),ids]);
 assert.deepEqual(lookupCalls(calls)[1].params[0],[mailboxKey('other@example.test')]);
 assert.equal(lookupCalls(calls)[1].params[1].length,59);
});

test('batch lookup enforces authorization and bounds before SQL, handles unavailable/partial indexes quietly',async()=>{
 await assert.rejects(findItbMailboxBatch({...base,ids:['x'],directory:directory('user'),query:()=>assert.fail('queried')}),{status:403});
 await assert.rejects(findItbMailboxBatch({...base,ids:Array(61).fill('x'),query:()=>assert.fail('queried')}),TypeError);
 await assert.rejects(findItbMailboxBatch({...base,ids:['bad\n'],query:()=>assert.fail('queried')}),TypeError);
 assert.deepEqual(await findItbMailboxBatch({...base,ids:['x']}),{available:false,matches:{}});
 assert.deepEqual(await findItbMailboxBatch({...base,ids:['x'],query:async()=>({rows:[]})}),{available:true,matches:{}});
 assert.deepEqual(await findItbMailboxBatch({...base,ids:['x'],query:async()=>{throw new Error('secret');}}),{available:false,matches:{}});
});
