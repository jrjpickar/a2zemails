const POLL_LIMIT_MS=13*60*1000;
type Request=(action:string,body:object,signal?:AbortSignal)=>Promise<any>;

function pause(ms:number,signal:AbortSignal) {
 return new Promise<void>((resolve,reject)=>{
  signal.throwIfAborted();
  const stopped=()=>{clearTimeout(timer);reject(signal.reason);};
  const timer=setTimeout(()=>{signal.removeEventListener('abort',stopped);resolve();},ms);
  signal.addEventListener('abort',stopped,{once:true});
 });
}

export async function createLeadDownload(request:Request,message:string,part:string,signal:AbortSignal) {
 const {id}=await request('lead-file-create',{id:message,part},signal);
 const deadline=Date.now()+POLL_LIMIT_MS;
 while (Date.now()<deadline) {
  await pause(2500,signal);
  const result=await request('lead-file-status',{id},signal);
  if (result.url) return result.url as string;
 }
 throw new Error('The attachment transfer timed out. Create the link again.');
}
