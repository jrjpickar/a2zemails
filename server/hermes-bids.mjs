import {createHash,randomUUID,timingSafeEqual} from 'node:crypto';
import {getStore} from '@netlify/blobs';

// Job queue between the bid scan and the Hermes worker on the A2Z tailnet.
// Netlify cannot reach a tailnet address, so the worker asks for work over HTTPS and posts answers back.
//   queue/<key>  one email waiting for Hermes (has the email text; removed as soon as it is answered)
//   done/<key>   the checked answer, reused by every later scan of the same email
//   worker       when the worker last called, and its model
// The key names the received day and a hash of the text, so the same email is read once.

const version='1';
const leaseMs=15*60000;
const maxAttempts=3;
const retryFailedMs=24*3600000;
const keepDays=35;
const onlineMs=20*60000; // one slow email can keep the worker busy for ten minutes
const digest=value=>createHash('sha256').update(String(value)).digest();
const keyPattern=/^\d{4}-\d{2}-\d{2}-[a-f0-9]{64}$/;

export function hermesToken(env) {
 const token=env.HERMES_WORKER_TOKEN?.trim();
 return token&&token.length>=32?token:null;
}
export function hermesWorkerMatches(env,request) {
 const token=hermesToken(env);
 return Boolean(token&&timingSafeEqual(digest(request.headers.get('authorization')||''),digest('Bearer '+token)));
}

export const hermesStore=()=>getStore({name:'hermes-bids',consistency:'strong'});

export function hermesQueue(store=hermesStore(),now=Date.now) {
 const jobKey=({receivedDate,email})=>receivedDate+'-'+digest(JSON.stringify([version,receivedDate,email])).toString('hex');
 async function finish(key,data) {
  await store.setJSON('done/'+key,{...data,at:new Date(now()).toISOString()});
  await store.delete('queue/'+key);
 }
 // A failed read or a lost lease goes back in line, up to three tries.
 async function giveBack(key,job,etag,reason) {
  if (job.attempts>=maxAttempts) {await finish(key,{failed:true,reason});return 'failed';}
  await store.setJSON('queue/'+key,{...job,lease:null,leaseUntil:0},{onlyIfMatch:etag});
  return 'queued';
 }
 async function held(key,lease) {
  if (typeof key!=='string'||!keyPattern.test(key)||typeof lease!=='string'||!lease) return null;
  const entry=await store.getWithMetadata('queue/'+key,{type:'json'});
  return entry?.data?.lease===lease?entry:null;
 }
 return {
  // {invites} when Hermes has answered, {failed} after three bad tries, otherwise {pending} and the email is in line.
  async extract({receivedDate,email}) {
   const key=jobKey({receivedDate,email});
   const done=await store.get('done/'+key,{type:'json'});
   if (done?.invites) return {invites:done.invites,model:done.model};
   if (done?.failed&&now()-Date.parse(done.at)<retryFailedMs) return {failed:true};
   if (done) await store.delete('done/'+key);
   await store.setJSON('queue/'+key,{receivedDate,email,createdAt:new Date(now()).toISOString(),attempts:0,lease:null,leaseUntil:0},{onlyIfNew:true});
   return {pending:true};
  },
  async claim({model=''}={}) {
   const {blobs}=await store.list({prefix:'queue/'});
   await store.setJSON('worker',{at:new Date(now()).toISOString(),model});
   const oldest=new Date(now()-keepDays*86400000).toISOString().slice(0,10);
   // Newest mail first.
   for (const {key:path} of [...blobs].sort((a,b)=>b.key.localeCompare(a.key))) {
    const key=path.slice('queue/'.length);
    if (key.slice(0,10)<oldest) {await store.delete(path);continue;}
    const entry=await store.getWithMetadata(path,{type:'json'});
    if (!entry||entry.data.leaseUntil>now()) continue;
    if (entry.data.attempts>=maxAttempts) {await finish(key,{failed:true,reason:'lease_expired'});continue;}
    const lease=randomUUID();
    const claimed=await store.setJSON(path,{...entry.data,attempts:entry.data.attempts+1,lease,leaseUntil:now()+leaseMs},{onlyIfMatch:entry.etag});
    if (claimed.modified===false) continue;
    return {key,lease,receivedDate:entry.data.receivedDate,email:entry.data.email};
   }
   return null;
  },
  async complete({key,lease,model='',invites}) {
   if (!await held(key,lease)) return false;
   await finish(key,{invites,model});
   return true;
  },
  async fail({key,lease,reason}) {
   const entry=await held(key,lease);
   return entry?giveBack(key,entry.data,entry.etag,reason):null;
  },
  // Answers hold contact details, so they leave with the 30-day scan window.
  async prune() {
   const oldest=new Date(now()-keepDays*86400000).toISOString().slice(0,10);
   const {blobs}=await store.list({prefix:'done/'});
   for (const {key} of blobs) if (key.slice('done/'.length,'done/'.length+10)<oldest) await store.delete(key);
  },
  async status() {
   const [{blobs},worker]=await Promise.all([store.list({prefix:'queue/'}),store.get('worker',{type:'json'})]);
   const lastSeen=worker?.at||null;
   return {waiting:blobs.length,lastSeen,model:worker?.model||null,online:Boolean(lastSeen&&now()-Date.parse(lastSeen)<onlineMs)};
  },
 };
}
