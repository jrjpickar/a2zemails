import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
 MAX_BULK_SELECTION,
 bulkForeverConfirmText,
 bulkResultMessage,
 bulkToolbarState,
 clipBulkSelection,
 runBulk,
} from '../src/bulk-actions.ts';

const ids=count=>Array.from({length:count},(_,index)=>`m-${index}`);
const tick=()=>new Promise(resolve=>setTimeout(resolve,1));

test('runBulk never runs more than the concurrency bound at once',async()=>{
 let inFlight=0;
 let peak=0;
 const result=await runBulk(ids(25),async()=>{
  inFlight++;
  peak=Math.max(peak,inFlight);
  await tick();
  inFlight--;
 },{concurrency:4});
 assert.equal(peak,4);
 assert.equal(result.ok.length,25);
 assert.equal(result.failed.length,0);
});

test('runBulk default concurrency is 4',async()=>{
 let inFlight=0;
 let peak=0;
 await runBulk(ids(12),async()=>{inFlight++;peak=Math.max(peak,inFlight);await tick();inFlight--;});
 assert.equal(peak,4);
});

test('runBulk isolates partial failures and keeps input order',async()=>{
 const result=await runBulk(ids(6),async id=>{
  await tick();
  if (id==='m-1'||id==='m-4') throw new Error('server said no');
 },{concurrency:3});
 assert.deepEqual(result.ok,['m-0','m-2','m-3','m-5']);
 assert.deepEqual(result.failed,['m-1','m-4']);
});

test('runBulk treats a synchronous throw as a failure',async()=>{
 const result=await runBulk(['a','b'],id=>{
  if (id==='a') throw new Error('sync');
  return 'ok';
 });
 assert.deepEqual(result,{ok:['b'],failed:['a']});
});

test('runBulk handles an empty list without calling perId',async()=>{
 let calls=0;
 let progressCalls=0;
 const result=await runBulk([],()=>{calls++;},{onProgress:()=>progressCalls++});
 assert.deepEqual(result,{ok:[],failed:[]});
 assert.equal(calls,0);
 assert.equal(progressCalls,0);
});

test('runBulk dedupes ids so one message is only sent once',async()=>{
 const seen=[];
 const result=await runBulk(['a','a','b'],id=>{seen.push(id);});
 assert.deepEqual(seen.sort(),['a','b']);
 assert.deepEqual(result.ok,['a','b']);
});

test('runBulk reports monotonic progress and ends at total',async()=>{
 const reports=[];
 await runBulk(ids(5),async id=>{await tick();if(id==='m-2')throw new Error('x');},{
  concurrency:2,
  onProgress:progress=>reports.push(progress),
 });
 assert.equal(reports.length,5);
 reports.forEach((progress,index)=>{
  assert.equal(progress.total,5);
  assert.equal(progress.done,index+1);
  assert.equal(progress.ok+progress.failed,progress.done);
 });
 assert.deepEqual(reports.at(-1),{done:5,total:5,ok:4,failed:1});
});

test('runBulk never throws, even when onProgress throws',async()=>{
 const result=await runBulk(['a','b'],()=>{},{onProgress:()=>{throw new Error('ui broke');}});
 assert.deepEqual(result,{ok:['a','b'],failed:[]});
});

test('runBulk clamps a bad concurrency value to at least one request',async()=>{
 let inFlight=0;
 let peak=0;
 const result=await runBulk(ids(3),async()=>{inFlight++;peak=Math.max(peak,inFlight);await tick();inFlight--;},{concurrency:0});
 assert.equal(peak,1);
 assert.equal(result.ok.length,3);
});

test('clipBulkSelection caps a run at 200 and returns the rest as skipped',()=>{
 assert.equal(MAX_BULK_SELECTION,200);
 const {chosen,skipped}=clipBulkSelection(ids(203));
 assert.equal(chosen.length,200);
 assert.deepEqual(skipped,['m-200','m-201','m-202']);
 const small=clipBulkSelection(ids(2));
 assert.deepEqual(small,{chosen:['m-0','m-1'],skipped:[]});
});

test('bulkToolbarState shows Delete in normal folders and Delete forever in Trash',()=>{
 const inbox=bulkToolbarState({count:3,folder:'Inbox'});
 assert.equal(inbox.visible,true);
 assert.equal(inbox.label,'3 selected');
 assert.equal(inbox.deleteMode,'trash');
 assert.equal(inbox.deleteLabel,'Delete');
 const trash=bulkToolbarState({count:1,folder:'Trash'});
 assert.equal(trash.deleteMode,'forever');
 assert.equal(trash.deleteLabel,'Delete forever');
});

test('bulkToolbarState hidden with no selection and flags a full selection',()=>{
 assert.equal(bulkToolbarState({count:0,folder:'Inbox'}).visible,false);
 assert.equal(bulkToolbarState({count:199,folder:'Inbox'}).selectionFull,false);
 assert.equal(bulkToolbarState({count:200,folder:'Inbox'}).selectionFull,true);
});

test('bulkResultMessage gives counts for mixed, all-ok and all-failed runs',()=>{
 assert.equal(bulkResultMessage({verb:'deleted',ok:12,failed:2}),'12 deleted, 2 failed');
 assert.equal(bulkResultMessage({verb:'marked read',ok:4,failed:0}),'4 marked read');
 assert.equal(bulkResultMessage({verb:'moved',ok:0,failed:2}),'2 failed');
 assert.equal(bulkResultMessage({verb:'moved',ok:0,failed:0}),'0 moved');
});

test('bulkForeverConfirmText names the count and warns it cannot be undone',()=>{
 assert.match(bulkForeverConfirmText(1),/^Delete 1 message forever\?/);
 assert.match(bulkForeverConfirmText(5),/^Delete 5 messages forever\?.*cannot be undone/);
});
