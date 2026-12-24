import {hermesQueue,hermesToken,hermesWorkerMatches} from '../../server/hermes-bids.mjs';
import {bidLeadPrompt} from '../../server/bid-lead-prompt.mjs';
import {inviteSchema,validateInvites} from '../../server/bid-leads.mjs';
import {requestBidScan} from '../../server/bid-scan-all.mjs';

// The only door for the Hermes worker. It can take one email at a time, answer it, and ask for a scan.
// Answers are checked here again: the worker and the model are not trusted.
const reply=(data,status=200)=>Response.json(data,{status,headers:{'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});
const text=(value,max)=>typeof value==='string'?value.replace(/[^\w.:@/ -]/g,'').slice(0,max):'';

export function createHermesHandler(env,{queueFactory=hermesQueue,scan=requestBidScan}={}) {
 return async request=>{
  if (request.method!=='POST') return reply({error:'POST required'},405);
  if (env.A2Z_MODE!=='live'||!hermesToken(env)) return reply({error:'Hermes is not configured.'},503);
  if (!hermesWorkerMatches(env,request)) return reply({error:'Unauthorized'},401);
  const raw=await request.text();
  if (raw.length>200000) return reply({error:'Too large'},413);
  let input;
  try {input=JSON.parse(raw);} catch {return reply({error:'Invalid JSON'},400);}
  const queue=queueFactory();
  if (input?.action==='claim') {
   const job=await queue.claim({model:text(input.model,80)});
   return reply({job:job&&{...job,prompt:bidLeadPrompt,schema:inviteSchema}});
  }
  if (input?.action==='complete') {
   let invites;
   try {invites=validateInvites(input.answer);} catch {
    const state=await queue.fail({key:input.key,lease:input.lease,reason:'invalid_answer'});
    return state?reply({error:'invalid_answer',state},422):reply({error:'Lease ended'},409);
   }
   return await queue.complete({key:input.key,lease:input.lease,model:text(input.model,80),invites})?reply({ok:true}):reply({error:'Lease ended'},409);
  }
  if (input?.action==='fail') {
   const state=await queue.fail({key:input.key,lease:input.lease,reason:text(input.reason,80)||'worker_failed'});
   return state?reply({ok:true,state}):reply({error:'Lease ended'},409);
  }
  if (input?.action==='scan') return await scan(env,{fresh:input.fresh===true})?reply({accepted:true},202):reply({error:'The scan could not start.'},502);
  return reply({error:'Unknown action'},400);
 };
}

export default createHermesHandler(process.env);
export const config={path:'/api/hermes-bids',rateLimit:{windowLimit:120,windowSize:60,aggregateBy:['ip','domain']}};
