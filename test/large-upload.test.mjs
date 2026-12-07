import test from 'node:test';
import assert from 'node:assert/strict';

const PART=4;
function install({failFirstPut=new Set(),forbidFirst=new Set()}={}) {
 const puts=[];
 const storage=new Map();
 globalThis.localStorage={getItem:key=>storage.get(key)??null,setItem:(key,value)=>storage.set(key,value),removeItem:key=>storage.delete(key)};
 globalThis.window={addEventListener(){},removeEventListener(){}};
 globalThis.XMLHttpRequest=class {
  constructor(){this.upload={};}
  open(method,url){this.url=url;}
  getResponseHeader(){return '"'+'a'.repeat(32)+'"';}
  abort(){this.onabort?.();}
  send(blob){
   const part=Number(this.url.split('/').pop());
   puts.push({part,size:blob.size});
   queueMicrotask(()=>{
    if (failFirstPut.has(part)) {failFirstPut.delete(part);this.onerror();return;}
    if (forbidFirst.has(part)) {forbidFirst.delete(part);this.status=403;this.onload();return;}
    this.upload.onprogress?.({loaded:blob.size});
    this.status=200;this.onload();
   });
  }
 };
 return {puts,storage};
}

function api(held,calls) {
 return async (action,body)=>{
  calls.push(action);
  if (action==='large-start') return {uploadId:'u1',partBytes:PART,partCount:Math.ceil(body.file.size/PART)};
  if (action==='large-sign') return {urls:body.parts.map(number=>'https://r2.example/'+number)};
  if (action==='large-parts') return {partBytes:PART,partCount:Math.ceil(body.file.size/PART),parts:[...held].map(([number,size])=>({number,size}))};
  return {ok:true};
 };
}
const makeFile=(size)=>{const file=new Blob([new Uint8Array(size)]);file.name='plans.zip';file.lastModified=1;return file;};

test('large upload sends every part, retries a dropped part and reports 100%', async () => {
 const {uploadLargeFile}=await import('../src/large-upload.ts');
 const env=install({failFirstPut:new Set([2])});
 const calls=[],percents=[];
 const file=makeFile(PART*5+1);
 const result=await uploadLargeFile('draft',file,api(new Map(),calls),value=>percents.push(value),new AbortController().signal);
 assert.equal(result.size,file.size);
 assert.deepEqual([...new Set(env.puts.map(put=>put.part))].sort(),[1,2,3,4,5,6]);
 assert.equal(env.puts.filter(put=>put.part===2).length,2);
 assert.equal(env.puts.find(put=>put.part===6).size,1);
 assert.equal(percents.at(-1),100);
 assert.equal(calls.at(-1),'large-finish');
 assert.equal(env.storage.size,0);
 // A dropped connection reuses the signed URL: one signing call covers all six parts and the retry.
 assert.equal(calls.filter(call=>call==='large-sign').length,1);
});

test('large upload resumes and skips parts storage already holds', async () => {
 const {uploadLargeFile}=await import('../src/large-upload.ts');
 const env=install();
 const file=makeFile(PART*4);
 env.storage.set('a2z-large:draft:'+file.size+':1:plans.zip',JSON.stringify({id:'12345678-1234-4321-8999-123456789012',uploadId:'u1'}));
 const calls=[];
 await uploadLargeFile('draft',file,api(new Map([[1,PART],[2,PART]]),calls),()=>{},new AbortController().signal);
 assert.deepEqual(env.puts.map(put=>put.part).sort(),[3,4]);
 assert.equal(calls.includes('large-start'),false);
});

test('large upload keeps its resume record after a failure and aborts on cancel', async () => {
 const {uploadLargeFile}=await import('../src/large-upload.ts');
 const env=install({failFirstPut:new Set([1])});
 const retries=new Set();
 // Fail part 1 on every attempt.
 const OriginalSend=globalThis.XMLHttpRequest.prototype.send;
 globalThis.XMLHttpRequest.prototype.send=function(blob){
  if (this.url.endsWith('/1')) {queueMicrotask(()=>this.onerror());return;}
  return OriginalSend.call(this,blob);
 };
 const file=makeFile(PART*2);
 const timers=globalThis.setTimeout;
 globalThis.setTimeout=(fn)=>timers(fn,0);
 try {
  await assert.rejects(uploadLargeFile('draft',file,api(new Map(),[]),()=>{},new AbortController().signal),/resume where it stopped/);
 } finally {globalThis.setTimeout=timers;}
 assert.equal(env.storage.size,1);
 const controller=new AbortController();controller.abort();
 const calls=[];
 await assert.rejects(uploadLargeFile('draft',file,api(new Map(),calls),()=>{},controller.signal),/canceled/);
 assert.ok(calls.includes('large-abort'));
 assert.equal(env.storage.size,0);
});

test('an expired or rejected URL is signed again, but only for that part',async ()=>{
 const {uploadLargeFile}=await import('../src/large-upload.ts');
 const env=install({forbidFirst:new Set([2])});
 const calls=[];
 await uploadLargeFile('draft',makeFile(PART*3),api(new Map(),calls),()=>{},new AbortController().signal);
 assert.equal(env.puts.filter(put=>put.part===2).length,2);
 assert.equal(calls.filter(call=>call==='large-sign').length,2);
});

test('uploads that are blocked at once stop early with a CORS hint instead of retrying for minutes',async ()=>{
 const {uploadLargeFile}=await import('../src/large-upload.ts');
 const env=install();
 globalThis.XMLHttpRequest.prototype.send=function(blob){
  env.puts.push({part:Number(this.url.split('/').pop()),size:blob.size});
  queueMicrotask(()=>this.onerror());
 };
 const calls=[];
 const timers=globalThis.setTimeout;
 globalThis.setTimeout=(fn)=>timers(fn,0);
 try {
  await assert.rejects(uploadLargeFile('draft',makeFile(PART*10),api(new Map(),calls),()=>{},new AbortController().signal),/CORS rules.*resume where it stopped/s);
 } finally {globalThis.setTimeout=timers;}
 assert.ok(env.puts.length<=6,'stopped after '+env.puts.length+' attempts');
 assert.ok(calls.filter(call=>call==='large-sign').length<=2);
 assert.equal(env.storage.size,1);
});
