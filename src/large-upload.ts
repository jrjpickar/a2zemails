export type LargeFile={id:string;name:string;size:number};
type Api=(action:string,body:object)=>Promise<any>;
type StoredPart={number:number;size:number};

// Must match server/large-file-links.mjs. The server still enforces the real limit.
export const LARGE_UPLOAD_LIMIT=200*1024*1024*1024;
const CONCURRENCY=4;
const ATTEMPTS=6;
const SIGN_AHEAD=16;
const PART_TIMEOUT_MS=20*60*1000;

const wait=(ms:number,signal:AbortSignal)=>new Promise<void>(resolve=>{
 const timer=setTimeout(done,ms);
 function done(){clearTimeout(timer);signal.removeEventListener('abort',done);resolve();}
 signal.addEventListener('abort',done,{once:true});
});

function putPart(url:string,part:Blob,progress:(bytes:number)=>void,signal:AbortSignal):Promise<string> {
 return new Promise((resolve,reject)=>{
  if (signal.aborted) {reject(new Error('Upload canceled.'));return;}
  const request=new XMLHttpRequest();
  const cancel=()=>request.abort();
  const done=()=>signal.removeEventListener('abort',cancel);
  request.open('PUT',url);
  request.timeout=PART_TIMEOUT_MS;
  request.upload.onprogress=event=>progress(event.loaded);
  request.onload=()=>{
   done();
   const tag=request.getResponseHeader('ETag');
   if (request.status>=200&&request.status<300&&tag) resolve(tag);
   else reject(new Error('Storage did not accept the upload part (HTTP '+request.status+'). Check the bucket CORS settings.'));
  };
  request.onerror=request.ontimeout=()=>{
   done();reject(new Error('Connection interrupted while uploading a file part.'));
  };
  request.onabort=()=>{done();reject(new Error('Upload canceled.'));};
  signal.addEventListener('abort',cancel,{once:true});
  request.send(part);
 });
}

// An interrupted upload is resumable: the multipart session id is kept per draft and file,
// and storage reports which parts it already holds.
const resumeKey=(draftId:string,file:File)=>'a2z-large:'+draftId+':'+file.size+':'+file.lastModified+':'+file.name;
const store={
 read(key:string):{id:string;uploadId:string}|null {
  try {const value=JSON.parse(localStorage.getItem(key)||'null');return value?.id&&value?.uploadId?value:null;}
  catch {return null;}
 },
 write(key:string,value:{id:string;uploadId:string}) {try {localStorage.setItem(key,JSON.stringify(value));} catch {/* Resume is optional. */}},
 clear(key:string) {try {localStorage.removeItem(key);} catch {/* Resume is optional. */}},
};

export async function uploadLargeFile(
 draftId:string,file:File,request:Api,progress:(percentage:number)=>void,signal:AbortSignal,
):Promise<LargeFile> {
 const key=resumeKey(draftId,file);
 let session=store.read(key);
 let descriptor:LargeFile|undefined;
 let partBytes=0,partCount=0;
 const have=new Map<number,number>();
 if (session) {
  descriptor={id:session.id,name:file.name,size:file.size};
  try {
   const found=await request('large-parts',{draftId,file:descriptor,uploadId:session.uploadId});
   partBytes=found.partBytes;partCount=found.partCount;
   for (const part of found.parts as StoredPart[]) have.set(part.number,part.size);
  } catch {session=null;store.clear(key);}
 }
 if (!session) {
  descriptor={id:crypto.randomUUID(),name:file.name,size:file.size};
  const started=await request('large-start',{draftId,file:descriptor});
  session={id:descriptor.id,uploadId:started.uploadId};
  partBytes=started.partBytes;partCount=started.partCount;
  store.write(key,session);
 }
 const file_=descriptor as LargeFile;
 const uploadId=session.uploadId;
 const sizeOf=(number:number)=>number<partCount?partBytes:file.size-partBytes*(partCount-1);
 const pending:number[]=[];
 let finished=0;
 for (let number=1;number<=partCount;number++) {
  if (have.get(number)===sizeOf(number)) finished+=sizeOf(number);
  else pending.push(number);
 }
 const inFlight=new Map<number,number>();
 const report=()=>{
  let bytes=finished;
  for (const loaded of inFlight.values()) bytes+=loaded;
  progress(Math.min(100,Math.floor(100*bytes/file.size)));
 };
 report();

 const signed=new Map<number,Promise<string>>();
 let cursor=0;
 const urlFor=(number:number,fresh:boolean):Promise<string> => {
  if (fresh) signed.delete(number);
  const known=signed.get(number);
  if (known) return known;
  const start=Math.max(0,pending.indexOf(number));
  const batch=pending.slice(start,start+SIGN_AHEAD).filter(item=>fresh?item===number:!signed.has(item));
  const call=request('large-sign',{draftId,file:file_,uploadId,parts:batch}) as Promise<{urls:string[]}>;
  batch.forEach((item,index)=>signed.set(item,call.then(result=>result.urls[index])));
  call.catch(()=>batch.forEach(item=>signed.delete(item)));
  return signed.get(number) as Promise<string>;
 };

 async function uploadPart(number:number) {
  const offset=(number-1)*partBytes;
  const blob=file.slice(offset,offset+sizeOf(number));
  for (let attempt=0;;attempt++) {
   try {
    const url=await urlFor(number,attempt>0);
    await putPart(url,blob,loaded=>{inFlight.set(number,loaded);report();},signal);
    inFlight.delete(number);
    finished+=sizeOf(number);
    report();
    return;
   } catch (error) {
    inFlight.delete(number);
    if (signal.aborted||attempt+1>=ATTEMPTS) throw error;
    await wait(Math.min(30000,1000*2**attempt),signal);
   }
  }
 }

 const guard=(event:BeforeUnloadEvent)=>{event.preventDefault();event.returnValue='';};
 window.addEventListener('beforeunload',guard);
 try {
  const workers=Array.from({length:Math.min(CONCURRENCY,pending.length)},async()=>{
   while (!signal.aborted) {
    const number=pending[cursor++];
    if (number===undefined) return;
    await uploadPart(number);
   }
  });
  const results=await Promise.allSettled(workers);
  const failed=results.find((result):result is PromiseRejectedResult=>result.status==='rejected');
  if (signal.aborted) throw new Error('Upload canceled.');
  if (failed) throw failed.reason;
  await request('large-finish',{draftId,file:file_,uploadId});
  store.clear(key);
  return file_;
 } catch (error) {
  if (signal.aborted) {
   store.clear(key);
   await request('large-abort',{draftId,file:file_,uploadId}).catch(()=>{});
   throw error;
  }
  const reason=error instanceof Error?error.message:'Upload failed.';
  throw new Error(reason+' Attach the same file again to resume where it stopped.');
 } finally {
  window.removeEventListener('beforeunload',guard);
 }
}
