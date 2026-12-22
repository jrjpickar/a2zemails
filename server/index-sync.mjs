import {createIonosMailbox,ionosConfig} from './ionos.mjs';
import {mailIndex,indexStore} from './intel/index.mjs';
import {archiveStore,syncArchive,archiveRunState,mailboxKey} from './archive-index.mjs';
import {createSearchHealth} from './search-health.mjs';
import {authFailed,withDeadline} from './mailbox-jobs.mjs';
import nodemailer from 'nodemailer';

// Bounded scheduled fill for every active mailbox with a saved password. PostgreSQL
// archive Search has no row/folder cap; the older intelligence cache remains bounded.
function envPasswords(env) {
 try {
  const mapping=JSON.parse(env.GHL_IONOS_MAILBOX_PASSWORDS||'{}');
  return new Map(Object.entries(mapping||{}).filter(([,value])=>typeof value==='string'&&value).map(([email,value])=>[email.trim().toLowerCase(),value]));
 } catch { return new Map(); }
}

export async function runIndexSync(env,{directory,makeMailbox=createIonosMailbox,indexer,now=Date.now,perUserMs=180_000,rounds=12,
 jobBudget=720_000,runStateFactory=archiveRunState,health=createSearchHealth(env),roundMs=150_000,smtpFactory=nodemailer.createTransport}={}) {
 const normalized=!!env.MAIL_INDEX_DATABASE_URL;
 const run=indexer||(normalized?options=>syncArchive({...options,store:archiveStore({env})}):mailIndex);
 const passwords=envPasswords(env),jobStarted=now();
 const mcp=env.MCP_IONOS_EMAIL?.trim().toLowerCase();
 if (mcp&&env.MCP_IONOS_PASSWORD) passwords.set(mcp,env.MCP_IONOS_PASSWORD);
 let users=(await directory.list()).filter(user=>user.status==='active');
 let runState=normalized?runStateFactory({env}):null;
 if (runState) {
  try {
   const lease=await runState.claim();
   if (!lease.acquired) return [{status:'deferred',detail:'Archive sync already running.'}];
   users.sort((a,b)=>a.email.localeCompare(b.email));
   const last=users.findIndex(user=>mailboxKey(user.email)===lease.cursor);
   if (last>=0) users=[...users.slice(last+1),...users.slice(0,last+1)];
  } catch {runState=null;} // Database failure is reported per mailbox below.
 }
 const results=[];
 try {
  for (const user of users) {
   if (now()-jobStarted>=jobBudget) break;
   let config;
   try {
    if (runState) await runState.checkpoint(user.email);
    const password=await directory.credential(user.email)||passwords.get(user.email);
    if (!password) {results.push({email:user.email,status:'skipped'});continue;}
    const started=now(),budget=Math.min(perUserMs,Math.max(0,jobBudget-(started-jobStarted)));
    if (!budget) break;
    config=ionosConfig({...env,A2Z_MODE:'live',A2Z_ENABLE_LIVE:'true',IONOS_EMAIL:user.email,IONOS_PASSWORD:password});
    const mailbox=makeMailbox(config);
    let value,round=0;
    do {
     // The deadline is a backstop for a hung connection; timeBudget normally ends the round first.
     value=await withDeadline(()=>run({email:user.email,mailbox,store:indexStore({env}),force:true,
      timeBudget:Math.min(60_000,Math.max(0,budget-(now()-started))),backfillLimit:1500}),roundMs);
     round++;
    } while (round<rounds&&now()-started<budget&&value.status.folders.some(folder=>!folder.complete&&!folder.capped)&&!value.status.syncErrors.length);
    if (normalized&&value.status.syncErrors.length) await health.record(user.email,'sync-failed',{notify:message=>smtpFactory(config.smtp).sendMail({...message,from:user.email})});
    results.push({email:user.email,status:value.status.syncErrors.length?'partial':'ok',messages:value.status.messages??value.rows.length,
     complete:value.status.folders.filter(folder=>folder.complete).length,folders:value.status.folders.length,rounds:round});
   } catch (error) {
    // Recording the failure must never stop the mailboxes after this one.
    if (normalized) await Promise.resolve().then(()=>health.record(user.email,'sync-failed',config?{notify:message=>smtpFactory(config.smtp).sendMail({...message,from:user.email})}:{})).catch(()=>{});
    const auth=authFailed(error);
    results.push({email:user.email,status:'failed',detail:auth?'IONOS rejected the saved password':normalized?'Archive sync failed. Check Search health.':String(error?.message||'Index sync failed').slice(0,160)});
   }
  }
 } finally {if (runState) await runState.release().catch(()=>{});}
 console.info('[Index sync]',JSON.stringify(results.map(({email,status,messages})=>({email,status,messages}))));
 return results;
}
