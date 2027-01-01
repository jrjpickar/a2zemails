import test from 'node:test';
import assert from 'node:assert/strict';
import {handleProposalFollowUpReview,proposalReviewHint} from '../server/follow-ups/review.mjs';

const now=()=>Date.parse('2026-12-31T18:00:00Z');
const source={id:'Sent Items:42:100',subject:'A2Z Demolition Proposal - Main Street',date:'2026-12-01T18:00:00Z',
 sentAt:'2026-12-01T18:00:00Z',from:'estimator@example.com',to:'gc@example.com',messageId:'<original@example.com>',
 attachments:[{name:'A2Z Proposal Main Street.pdf'}],headers:'References: <earlier@example.com>\r\n'};
const opportunity={id:'opp1',source:'opportunity',projectName:'Main Street',reason:'same_project_name'};
function memory() {
 const map=new Map();let version=0;
 return {
  async getWithMetadata(key) {const row=map.get(key);return row?structuredClone(row):null;},
  async setJSON(key,data,condition) {
   const old=map.get(key);
   if((condition.onlyIfNew&&old)||(condition.onlyIfMatch&&old?.etag!==condition.onlyIfMatch)) return {modified:false};
   const etag=String(++version);map.set(key,{data:structuredClone(data),etag});return {modified:true,etag};
  },
 };
}
function fixture(overrides={}) {
 const drafts=new Map(),store=memory(),calls=[];
 const mailbox={
  async exportFolders(){return [{path:'Sent Items',folder:'Sent'}];},
  async messagePage(path,opts){calls.push(['page',path,opts]);return {uidValidity:'42',messages:[source],hasMore:false};},
  async messageInfo(id){return id===source.id?source:null;},
  async threadActivity(){return {status:'clear',replied:false};},
 };
 const preferences={
  async loadDraft(id){return drafts.get(id)||null;},
  async saveDraft(draft,opts){assert.equal(opts.createOnly,true);if(drafts.has(draft.id))return false;drafts.set(draft.id,structuredClone(draft));return true;},
 };
 const args={email:'estimator@example.com',actor:'actor@example.com',mailbox,preferences,store,now,
  async findMatches(args){calls.push(['matches',args]);return {status:200,matches:[opportunity]};},
  async stageCheck(args){calls.push(['stage',args]);return {authorized:true,status:'eligible',stageName:'Proposal Sent'};},...overrides};
 return {args,drafts,store,calls,mailbox,preferences,run:input=>handleProposalFollowUpReview({...args,input})};
}

test('requires a proposal signal and avoids replies or forwards',()=>{
 assert.equal(proposalReviewHint(source),'Main Street');
 assert.equal(proposalReviewHint({...source,subject:'Re: A2Z Demolition Proposal - Main Street'}),'');
 assert.equal(proposalReviewHint({...source,subject:'Lunch',attachments:[]}),'');
 assert.equal(proposalReviewHint({...source,subject:'A2Z Proposal',attachments:[{name:'Main Street A2Z Proposal.pdf'}]}),'Main Street');
});
test('scans the actual Sent path, checks actor permissions, and creates one ordinary editable draft',async()=>{
 const f=fixture(),list=await f.run();
 assert.equal(list.status,200);assert.equal(list.candidates.length,1);
 const item=list.candidates[0];assert.equal(item.activity,'unanswered');assert.equal(item.matches[0].stage,'Proposal Sent');
 assert.equal(f.calls[0][1],'Sent Items');assert.equal(f.calls[1][1].email,'actor@example.com');
 assert.equal(f.calls[2][1].requestedBy,'actor@example.com');
 const input={operation:'create-draft',id:item.id};
 const first=await f.run(input);assert.equal(first.status,200);
 const draft=f.drafts.get(first.draftId);
 assert.equal(draft.subject,source.subject);assert.equal(draft.parent.headers.messageId,source.messageId);
 assert.deepEqual(draft.parent.headers.references,['<earlier@example.com>']);
 assert.equal(draft.to,'gc@example.com');assert.match(draft.body,/^Hi,\n/);
 assert.equal(draft.includeSignature,false);assert.equal(draft.proposal,undefined);assert.equal(draft.followUps,undefined);
 draft.body='Edited by reviewer';
 const second=await f.run(input);assert.equal(second.draftId,first.draftId);
 assert.equal(f.drafts.size,1);assert.equal(f.drafts.get(first.draftId).body,'Edited by reviewer');
});
test('ambiguous matches require an explicit authorized eligible selection',async()=>{
 const f=fixture({async findMatches(){return {status:200,matches:[opportunity,{...opportunity,id:'opp2',projectName:'Other'}]};}});
 const item=(await f.run()).candidates[0];assert.equal(item.uncertain,true);
 assert.equal((await f.run({operation:'create-draft',id:item.id})).status,409);
 assert.equal((await f.run({operation:'create-draft',id:item.id,selection:'secret'})).status,409);
 assert.equal((await f.run({operation:'create-draft',id:item.id,selection:'opp2'})).status,200);
 assert.equal((await f.run({operation:'create-draft',id:item.id,selection:'opp1'})).status,409);
});
test('never exposes denied opportunity details or drafts without fresh clear checks',async()=>{
 const denied=fixture({async stageCheck(){return {authorized:false,status:'hold'};}});
 const item=(await denied.run()).candidates[0];assert.deepEqual(item.matches,[]);assert.equal(item.canDraft,false);
 assert.equal((await denied.run({operation:'create-draft',id:item.id})).status,409);
 const forbidden=fixture({async findMatches(){return {status:403,error:'denied'};}});
 assert.equal((await forbidden.run()).candidates.length,0);
 const f=fixture();const normal=(await f.run()).candidates[0];
 f.mailbox.threadActivity=async()=>({status:'hold',reason:'ambiguous'});
 assert.equal((await f.run()).candidates[0].activity,'unknown');
 assert.equal((await f.run({operation:'create-draft',id:normal.id})).status,409);
 f.mailbox.threadActivity=async()=>({status:'hold',replied:true,reason:'An automatic reply needs review.'});
 assert.equal((await f.run()).candidates[0].reason,'An automatic reply needs review.');
 assert.equal((await f.run({operation:'create-draft',id:normal.id})).status,409);
 f.mailbox.threadActivity=async()=>({status:'stop',manualFollowUp:true});
 assert.equal((await f.run()).candidates.length,0);
 assert.equal((await f.run({operation:'create-draft',id:normal.id})).status,409);
});
test('deferral, dismissal and restoration persist and do not create schedules',async()=>{
 const f=fixture();const item=(await f.run()).candidates[0];
 assert.equal((await f.run({operation:'defer',id:item.id})).item.disposition,'deferred');
 assert.equal((await f.run()).candidates[0].disposition,'deferred');
 assert.equal((await f.run({operation:'create-draft',id:item.id})).status,409);
 assert.equal((await f.run({operation:'dismiss',id:item.id})).item.disposition,'dismissed');
 assert.equal((await f.run({operation:'restore',id:item.id})).item.disposition,'');
 assert.equal(f.drafts.size,0);
});
test('rejects forged source locations and invalid cursors',async()=>{
 const f=fixture();
 const forged=Buffer.from(JSON.stringify(['Inbox:42:100','gc@example.com'])).toString('base64url');
 assert.equal((await f.run({operation:'create-draft',id:forged})).status,404);
 assert.equal((await f.run({operation:'scan',cursor:'bad'})).status,400);
 assert.equal((await f.run({operation:'create-draft',id:'!'})).status,400);
});
test('pagination resumes before the first unprocessed message',async()=>{
 const f=fixture();const rows=Array.from({length:8},(_,i)=>({...source,id:'Sent Items:42:'+(100-i)}));
 f.mailbox.messagePage=async(path,{before})=>({uidValidity:'42',messages:rows.filter(r=>!before||Number(r.id.split(':').at(-1))<before),hasMore:false});
 const first=await f.run();assert.equal(first.candidates.length,6);assert.equal(first.next,'42:95');
 const second=await f.run({operation:'scan',cursor:first.next});assert.equal(second.candidates.length,2);assert.equal(second.next,null);
});

test('does not recreate a draft after it leaves Drafts',async()=>{
 const f=fixture(),item=(await f.run()).candidates[0];
 const input={operation:'create-draft',id:item.id};
 const first=await f.run(input);f.drafts.delete(first.draftId);
 assert.equal((await f.run(input)).status,409);
 assert.equal((await f.run({...input,operation:'recover-draft'})).status,409);
 assert.equal(f.drafts.size,0);
});
test('interrupted creation can be explicitly recovered',async()=>{
 const f=fixture(),item=(await f.run()).candidates[0];
 const save=f.preferences.saveDraft;f.preferences.saveDraft=async()=>{throw new Error('storage unavailable');};
 await assert.rejects(f.run({operation:'create-draft',id:item.id}),/storage unavailable/);
 f.preferences.saveDraft=save;
 assert.equal((await f.run()).candidates[0].draftState,'creating');
 assert.equal((await f.run({operation:'create-draft',id:item.id})).status,409);
 assert.equal((await f.run({operation:'recover-draft',id:item.id})).status,200);
 assert.equal(f.drafts.size,1);
});
test('skips already managed proposals and only accepts thread header references',async()=>{
 const f=fixture({alreadyScheduled:async()=>true});
 assert.equal((await f.run()).candidates.length,0);
 const g=fixture();const item=(await g.run()).candidates[0];
 source.headers='From: <sender@example.com>\r\nReferences: <one@example.com>\r\n <two@example.com>\r\nTo: <other@example.com>';
 try {
  const result=await g.run({operation:'create-draft',id:item.id});
  assert.deepEqual(g.drafts.get(result.draftId).parent.headers.references,['<one@example.com>','<two@example.com>']);
 } finally {source.headers='References: <earlier@example.com>\r\n';}
});
