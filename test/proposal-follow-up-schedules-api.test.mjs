import test from 'node:test';
import assert from 'node:assert/strict';
import {proposalFollowUpSchedulesRequest} from '../server/follow-ups/schedules-api.mjs';

const mailbox='estimates@example.test';
const actor='reviewer@example.test';
const id='17212227-976b-4d97-a377-4e19c027e5f3';
const other='9246380a-aae7-4b1e-b46c-d283150cc80c';
const visible={id,proposal:{opportunityId:'permitted'}};
const hidden={id:other,proposal:{opportunityId:'private'}};

function fixture() {
 const changes=[];
 const store={
  list:async email=>email===mailbox?[visible,hidden]:[],
  get:async ({mailbox:email,id:requested})=>email===mailbox?[visible,hidden].find(item=>item.id===requested):null,
  change:async update=>{changes.push(update);return {...visible,status:'paused'};},
 };
 const checkStage=async (proposal,requestedBy)=>({authorized:requestedBy===actor&&proposal.opportunityId==='permitted'});
 const call=(method,input)=>proposalFollowUpSchedulesRequest({method,input,mailbox,actor,store,checkStage});
 return {call,changes};
}

test('the schedule list requires both mailbox access and current Desk access',async()=>{
 const {call}=fixture();
 assert.deepEqual(await call('GET'),{status:200,body:{items:[visible]}});
});

test('schedule changes enforce opportunity scope and record the authenticated actor',async()=>{
 const {call,changes}=fixture();
 assert.equal((await call('POST',{id:other,operation:'pause',actor:mailbox})).status,404);
 assert.equal((await call('POST',{id,operation:'undocumented'})).status,400);
 assert.equal(changes.length,0);
 assert.equal((await call('POST',{id,operation:'pause',actor:mailbox})).body.item.status,'paused');
 assert.deepEqual(changes,[{mailbox,id,operation:'pause',steps:undefined,actor}]);
});
