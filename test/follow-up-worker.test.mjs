import test from 'node:test';
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {followUpDate} from '../src/follow-up-schedule.mjs';
import {createFollowUpStore} from '../server/follow-ups/store.mjs';
import {runFollowUpWorker} from '../server/follow-ups/worker.mjs';
import {applyMigration} from './migrations.mjs';
import {singlePool} from './campaign-fixture.mjs';
const path=process.env.A2Z_PGLITE_PATH;
test('Pacific business days respect weekends and DST',()=>{
 assert.equal(followUpDate('2026-03-06T18:00:00Z',1),'2026-03-09T16:00:00.000Z');
 assert.equal(followUpDate('2026-10-30T18:00:00Z',1),'2026-11-02T17:00:00.000Z');
});
test('proposal follow-ups reserve, enroll, send and stop on replies',{skip:!path},async()=>{
 const {PGlite}=await import(pathToFileURL(path+'/dist/index.js'));
 const pg=new PGlite();
 try {
  await pg.exec('CREATE SCHEMA a2z_private; CREATE TABLE a2z_private.campaign_suppressions(kind text,value text)');
  await applyMigration(pg,'009_proposal_follow_ups.sql');
  const pool=singlePool(pg),store=createFollowUpStore({},pool);
  const proposal={opportunityId:'opp1',gcEmail:'gc@example.test',projectName:'Project',firstName:'Sam',requestedBy:'owner@example.test'};
  const steps=[3,7].map(businessDays=>({businessDays,time:'09:00',templateId:'intro',templateVersion:1,body:'Hello'}));
  const input={mailbox:'owner@example.test',draftId:'draft',proposal,subject:'Proposal',messageId:'<original@example.test>',steps};
  await store.reserve(input);
  await assert.rejects(()=>store.reserve({...input,draftId:'other'}),e=>e.status===409);
  await store.enroll({...input,sentAt:'2026-01-05T17:00:00Z'});
  const [original]=await store.list(input.mailbox);
  const unchanged=await store.change({mailbox:input.mailbox,id:original.id,operation:'edit',steps});
  assert.equal(unchanged.steps[0].id,original.steps[0].id);
  await assert.rejects(()=>store.change({mailbox:input.mailbox,id:original.id,operation:'edit',steps:[{...steps[0],body:'Changed'},steps[1]]}),e=>e.status===409);
  let clock=Date.parse('2026-01-08T18:00:00Z'),replied=false,sends=0;
  const options={store,directory:{access:async()=>({allowed:true}),credential:async()=> 'test'},now:()=>clock,
   deliveries:{load:async()=>({})},stageCheck:async()=>({status:'eligible',authorized:true}),makeMailbox:()=>({
    threadActivity:async()=>({status:replied?'stop':'clear',replied}),send:async({id})=>{sends++;return {accepted:['gc@example.test'],messageId:'<'+id+'@example.test>'};}
   })};
  const env={PROPOSAL_FOLLOW_UPS_ENABLED:'true',A2Z_MODE:'live'};
  assert.equal((await runFollowUpWorker(env,options)).sent,1);
  clock=Date.parse('2026-01-14T18:00:00Z');replied=true;
  assert.equal((await runFollowUpWorker(env,options)).stopped,1);
  const [row]=await store.list(input.mailbox);
  assert.equal(row.status,'stopped');assert.equal(row.steps[0].acceptedVia,'smtp');assert.equal(sends,1);
  await store.reserve({...input,draftId:'new-draft'});
  await store.enroll({...input,draftId:'new-draft',sentAt:'2026-01-05T17:00:00Z'});
  const unsafe={...options,makeMailbox:()=>({threadActivity:async()=>({replied:false}),send:async()=>{throw new Error('Must not send');}})};
  assert.equal((await runFollowUpWorker(env,unsafe)).held,1);
  clock+=31*60000;
  const rejected={...options,makeMailbox:()=>({threadActivity:async()=>({status:'clear'}),send:async()=>({accepted:[],rejected:['gc@example.test']})})};
  assert.equal((await runFollowUpWorker(env,rejected)).stopped,1);
  const uncertainDraft={...input,draftId:'uncertain',messageId:'<uncertain@example.test>'};
  await store.reserve(uncertainDraft);
  const uncertain=await store.enroll({...uncertainDraft,sentAt:'2026-01-05T17:00:00Z'});
  const interrupted={...options,makeMailbox:()=>({threadActivity:async()=>({status:'clear'}),send:async()=>{throw new Error('Connection lost after DATA');}})};
  assert.equal((await runFollowUpWorker(env,interrupted)).held,1);
  const cancelled=await store.change({mailbox:input.mailbox,id:uncertain.id,operation:'cancel'});
  assert.equal(cancelled.status,'cancelled');
  assert.deepEqual(cancelled.steps.map(step=>step.state),['uncertain','skipped']);
 } finally {await pg.close();}
});
