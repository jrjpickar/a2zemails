import {createIonosMailbox,ionosConfig} from './ionos.mjs';
import {bidLeadConfig,dryRunBidLeads,withBidScanActivity} from './bid-leads.mjs';
import {authFailed,withDeadline} from './mailbox-jobs.mjs';
import {mailboxPasswords} from './ai-sort.mjs';

// Scans every active mailbox that has a saved password. Only for Hermes mode: each pass just queues mail
// and collects finished answers, so all mailboxes fit in one background run.
export async function scanAllMailboxes(env,{directory,fresh=false,makeMailbox=createIonosMailbox,run=dryRunBidLeads,activity=withBidScanActivity,
 mailboxMs=180_000,jobBudget=600_000,now=Date.now,config=bidLeadConfig(env)}={}) {
 if (!config.hermes) throw new Error('bid_lead_hermes_missing');
 const passwords=mailboxPasswords(env);
 const started=now(),results=[];
 for (const {email} of (await directory.list()).filter(user=>user.status==='active')) {
  if (now()-started>=jobBudget) {results.push({email,status:'deferred'});continue;}
  try {
   const password=await directory.credential(email)||passwords.get(email);
   if (!password) {results.push({email,status:'skipped'});continue;}
   const mailbox=makeMailbox(ionosConfig({...env,A2Z_ENABLE_LIVE:'true',IONOS_EMAIL:email,IONOS_PASSWORD:password}));
   const summary=await withDeadline(()=>activity(email,()=>run({email,mailbox,config,fresh,budgetMs:mailboxMs-30_000})),mailboxMs);
   results.push({email,status:summary?'ok':'running',waiting:summary?.retryable||0});
  } catch(error) {
   results.push({email,status:'failed',detail:authFailed(error)?'login_rejected':/^[a-z0-9_]+$/.test(error?.message||'')?error.message:'read_failed'});
  }
 }
 await config.hermes.prune().catch(()=>{});
 return results;
}

export async function requestBidScan(env,{fresh=false,fetcher=fetch}={}) {
 const token=env.BID_DRY_RUN_TOKEN?.trim();
 if (!env.URL||!token||token.length<32) return false;
 const response=await fetcher(new URL('/.netlify/functions/bid-dry-run-background',env.URL),{
  method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
  body:JSON.stringify({all:true,fresh}),signal:AbortSignal.timeout(8000),
 });
 return response.ok||response.status===202;
}
