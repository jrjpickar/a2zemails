// Hermes bid worker. Runs on an A2Z tailnet computer, beside or near the Hermes model.
// It calls out to the Inbox over HTTPS for one email at a time, asks Hermes, and posts the answer back.
// It opens no port, keeps nothing on disk and never logs mail.
// Settings: hermes/worker.env.example. Setup: docs/hermes-bid-scan.md.
import http from 'node:http';
import https from 'node:https';
import {pathToFileURL} from 'node:url';

const tailnetV4=/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/;
const localHost=host=>['localhost','127.0.0.1','[::1]'].includes(host)||tailnetV4.test(host)||host.endsWith('.ts.net')||host.startsWith('[fd7a:115c:a1e0:');

export function settings(env) {
 const inbox=new URL('/api/hermes-bids',env.INBOX_URL||'https://a2zemails.netlify.app');
 if (inbox.protocol!=='https:'&&!['localhost','127.0.0.1'].includes(inbox.hostname)) throw new Error('INBOX_URL must use https.');
 const token=env.HERMES_WORKER_TOKEN?.trim()||'';
 if (token.length<32) throw new Error('HERMES_WORKER_TOKEN must have 32 or more characters.');
 const hermes=new URL(env.HERMES_URL||'http://127.0.0.1:11434');
 // Mail must stay on this computer or the tailnet.
 if (!localHost(hermes.hostname)) throw new Error('HERMES_URL must be this computer or a Tailscale address.');
 const model=env.HERMES_MODEL?.trim();
 if (!model) throw new Error('Set HERMES_MODEL to the model name on the Hermes computer.');
 const api=env.HERMES_API?.trim()||'ollama';
 if (!['ollama','openai'].includes(api)) throw new Error('HERMES_API must be ollama or openai.');
 const number=(value,fallback)=>Number(value)>0?Number(value):fallback;
 return {inbox:inbox.href,token,hermes,model,api,key:env.HERMES_API_KEY?.trim()||'',
  timeoutMs:Math.min(number(env.HERMES_TIMEOUT_SECONDS,600),840)*1000,idleMs:number(env.HERMES_IDLE_SECONDS,120)*1000,
  scanMs:number(env.HERMES_SCAN_MINUTES,60)*60000};
}

// fetch() gives up after five minutes without an answer. A slow computer can need longer, so this has only our own limit.
export function slowPost(url,{headers,body,signal}) {
 return new Promise((resolve,reject)=>{
  const target=new URL(url);
  const request=(target.protocol==='https:'?https:http).request(target,{method:'POST',signal,headers:{...headers,'Content-Length':Buffer.byteLength(body)}},response=>{
   const chunks=[];
   response.on('data',chunk=>chunks.push(chunk));
   response.on('error',reject);
   response.on('end',()=>resolve({ok:response.statusCode>=200&&response.statusCode<300,status:response.statusCode,json:async()=>JSON.parse(Buffer.concat(chunks).toString('utf8'))}));
  });
  request.on('error',error=>reject(signal?.aborted?signal.reason:error));
  request.end(body);
 });
}

export async function askHermes(config,job,fetcher=slowPost) {
 const messages=[{role:'system',content:job.prompt+'\nReturn only valid JSON.'},{role:'user',content:JSON.stringify({receivedDate:job.receivedDate,email:job.email})}];
 // Room for the whole email. Ollama cuts long input without a warning when num_ctx is small.
 const context=Math.min(32768,Math.max(8192,Math.ceil(JSON.stringify(messages).length/3)+4096));
 const ollama=config.api==='ollama';
 const response=await fetcher(new URL(ollama?'/api/chat':'/v1/chat/completions',config.hermes),{
  method:'POST',redirect:'error',signal:AbortSignal.timeout(config.timeoutMs),
  headers:{'Content-Type':'application/json',...(config.key?{Authorization:'Bearer '+config.key}:{})},
  body:JSON.stringify(ollama?{model:config.model,messages,stream:false,format:job.schema,keep_alive:'15m',options:{temperature:0,num_ctx:context,num_predict:4096}}:
   {model:config.model,messages,stream:false,temperature:0,max_tokens:4096,response_format:{type:'json_schema',json_schema:{name:'bid_invites',strict:true,schema:job.schema}}}),
 });
 if (!response.ok) throw new Error('hermes_http_'+response.status);
 const data=await response.json();
 const text=ollama?data?.message?.content:data?.choices?.[0]?.message?.content;
 if ((ollama?data?.done_reason:data?.choices?.[0]?.finish_reason)==='length') throw new Error('hermes_answer_cut_off');
 if (typeof text!=='string'||!text.trim()) throw new Error('hermes_empty_answer');
 return text.replace(/<think>[\s\S]*?<\/think>/gi,'').trim().replace(/^```(?:json)?\s*|\s*```$/g,'');
}

const reasonOf=error=>error?.name==='TimeoutError'?'hermes_timeout':/^hermes_\w+$/.test(error?.message)?error.message:'hermes_unreachable';

export function createWorker(config,{fetcher=fetch,model=slowPost,log=console.log,now=Date.now}={}) {
 let answered=0,lastScan=-Infinity;
 async function inbox(action,body={}) {
  const response=await fetcher(config.inbox,{method:'POST',redirect:'error',signal:AbortSignal.timeout(30000),
   headers:{Authorization:'Bearer '+config.token,'Content-Type':'application/json'},body:JSON.stringify({action,...body})});
  const data=await response.json().catch(()=>null);
  // 409: the lease ended. 422: the answer did not pass the checks. Both are already handled by the Inbox.
  if (!response.ok&&![409,422].includes(response.status)) throw new Error('inbox_http_'+response.status);
  return {status:response.status,data};
 }
 async function requestScan(fresh) {
  try {await inbox('scan',{fresh});log(fresh?'New scan requested.':'Answers handed to the scan.');return true;}
  catch(error) {log('The scan could not start: '+(/^inbox_http_\d+$/.test(error?.message)?error.message:'unreachable'));return false;}
 }
 // One step. Returns how long to rest before the next one.
 async function step() {
  if (now()-lastScan>=config.scanMs) {
   lastScan=now();
   // A scan that cannot start must not stop Hermes from reading mail already in line.
   if (await requestScan(true)) return 20000;
  }
  const {data}=await inbox('claim',{model:config.model});
  const job=data?.job;
  if (!job) {
   // The line is empty: let the scan pick up the new answers.
   if (answered&&await requestScan(false)) answered=0;
   return config.idleMs;
  }
  const started=now();
  let answer;
  try {answer=await askHermes(config,job,model);}
  catch(error) {
   const reason=reasonOf(error);
   await inbox('fail',{key:job.key,lease:job.lease,reason});
   log('Email not read: '+reason);
   return reason==='hermes_unreachable'||/^hermes_http/.test(reason)?config.idleMs:0;
  }
  const {status}=await inbox('complete',{key:job.key,lease:job.lease,model:config.model,answer});
  if (status===200) answered++;
  log((status===200?'Email read':status===422?'Answer refused by the checks':'Answer came too late')+' in '+Math.round((now()-started)/1000)+' s.');
  return 0;
 }
 return {step};
}

// Checks each link once and changes nothing in the Inbox.
export async function check(config,{fetcher=fetch,model:ask=slowPost}={}) {
 const fixture={receivedDate:'2026-12-01',prompt:'Reply with the JSON object {"ok":true}.',email:'test',
  schema:{type:'object',additionalProperties:false,required:['ok'],properties:{ok:{type:'boolean'}}}};
 const started=Date.now();
 const model=await askHermes(config,fixture,ask).then(text=>typeof JSON.parse(text).ok==='boolean'?'ok':'wrong answer',reasonOf);
 const seconds=Math.round((Date.now()-started)/1000);
 // An unknown action proves the address and the token without taking a job.
 const inbox=await fetcher(config.inbox,{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),
  headers:{Authorization:'Bearer '+config.token,'Content-Type':'application/json'},body:'{"action":"check"}'})
  .then(response=>response.status===400?'ok':response.status===401?'token refused':'http '+response.status,()=>'unreachable');
 return {hermes:model,hermesSeconds:seconds,inbox,ok:model==='ok'&&inbox==='ok'};
}

if (process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
 const config=settings(process.env);
 if (process.argv.includes('--check')) {
  const result=await check(config);
  console.log(JSON.stringify(result));
  process.exit(result.ok?0:1);
 }
 let stopping=false,wake=()=>{};
 for (const name of ['SIGINT','SIGTERM']) process.on(name,()=>{if (stopping) process.exit(0);stopping=true;wake();});
 const worker=createWorker(config,{log:line=>console.log(new Date().toISOString()+' '+line)});
 let failures=0;
 while (!stopping) {
  let rest;
  try {rest=await worker.step();failures=0;}
  catch(error) {
   failures++;
   rest=Math.min(30000*2**Math.min(failures,5),900000);
   console.error(new Date().toISOString()+' Inbox problem: '+(/^inbox_http_\d+$/.test(error?.message)?error.message:'unreachable'));
  }
  if (rest&&!stopping) await new Promise(resolve=>{const timer=setTimeout(resolve,rest);wake=()=>{clearTimeout(timer);resolve();};});
 }
}
