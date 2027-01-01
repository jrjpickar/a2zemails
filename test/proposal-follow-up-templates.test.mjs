import test from 'node:test';
import assert from 'node:assert/strict';
import {cleanFollowUpTemplate,defaultFollowUpSteps,normalizeFollowUps,renderFollowUpTemplate} from '../src/proposal-follow-up-templates.mjs';
import {createProposalFollowUpTemplates} from '../server/proposal-follow-up-templates.mjs';
import {proposalFollowUpStarters} from '../src/proposal-follow-up-starters.mjs';

function memoryStore() {
 let data=null,version=0;
 return {
  async getWithMetadata(){return data?{data:structuredClone(data),etag:String(version)}:null;},
  async setJSON(key,value,condition){
   if ((condition.onlyIfNew&&data)||(condition.onlyIfMatch&&condition.onlyIfMatch!==String(version))) return {modified:false};
   data=structuredClone(value);version++;return {modified:true,etag:String(version)};
  },
 };
}
const values={firstName:'Sam',projectName:'Main Street',requestedBy:'sam@example.com',senderName:'Alex'};
test('starter previews resolve variables and keep exact editable text',()=>{
 const steps=defaultFollowUpSteps(proposalFollowUpStarters,values);
 assert.deepEqual(steps.map(s=>s.businessDays),[3,7]);
 assert.match(steps[0].body,/Hi Sam,/);assert.match(steps[0].body,/Main Street/);assert.match(steps[0].body,/Alex/);
 assert.doesNotMatch(steps[0].body,/\{\{/);
 const edited={enabled:true,steps:[{...steps[0],body:'  Custom text\n'}]};
 assert.equal(normalizeFollowUps(edited).steps[0].body,'  Custom text\n');
 assert.equal(renderFollowUpTemplate('Hi {{first_name}},\n\nIs {{project_name}} still in review?',{}),'Hi,\n\nIs the project still in review?');
 assert.throws(()=>normalizeFollowUps({enabled:true,steps:[steps[1],steps[0]]}),/increasing/);
 assert.throws(()=>cleanFollowUpTemplate({name:'Bad',body:'{{unknown}}'}),/supported/);
});
test('template mutations require admin and preserve versions, archives and selection validation',async()=>{
 const service=createProposalFollowUpTemplates({store:memoryStore(),now:()=>0});
 const templates=await service.list();
 const step=defaultFollowUpSteps(templates,values)[0];
 const change={op:'update',id:step.templateId,name:'Revised',body:'Hi {{first_name}}'};
 assert.equal((await service.handle({method:'POST',input:change,isAdmin:false})).status,403);
 assert.equal((await service.handle({method:'POST',input:change,isAdmin:true})).body.templates[0].version,2);
 await assert.rejects(service.validate({enabled:true,steps:[step]}),/changed/);
 const updated={...step,templateVersion:2,body:'Edited approved text'};
 assert.equal((await service.validate({enabled:true,steps:[updated]})).steps[0].body,updated.body);
 await service.handle({method:'POST',input:{op:'archive',id:step.templateId},isAdmin:true});
 await assert.rejects(service.validate({enabled:true,steps:[updated]}),/archived/);
 assert.equal((await service.handle({method:'GET',isAdmin:false})).body.templates.length,1);
 assert.equal((await service.handle({method:'GET',isAdmin:true})).body.templates.length,2);
 await service.handle({method:'POST',input:{op:'restore',id:step.templateId},isAdmin:true});
 assert.equal((await service.validate({enabled:true,steps:[updated]})).enabled,true);
 const created=await service.handle({method:'POST',input:{op:'create',name:'Custom',body:'Hello'},isAdmin:true});
 assert.equal(created.body.templates.length,templates.length+1);
 assert.match(created.body.templates.at(-1).id,/^[0-9a-f-]+$/);
});

test('a switched-off schedule with a half-edited step is dropped, not rejected', async () => {
 const {normalizeFollowUps}=await import('../src/proposal-follow-up-templates.mjs');
 const steps=[{businessDays:null,templateId:'first-follow-up',templateVersion:1,body:'x',time:'09:00'}];
 assert.deepEqual(normalizeFollowUps({enabled:false,steps}),{enabled:false,steps:[]});
 assert.throws(()=>normalizeFollowUps({enabled:true,steps}),/business days/);
});
