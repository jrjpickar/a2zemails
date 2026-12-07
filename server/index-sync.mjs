import {createIonosMailbox,ionosConfig} from './ionos.mjs';
import {mailIndex} from './intel/index.mjs';

// Hourly index fill for every active mailbox with a saved password. Each run backfills older mail until a
// folder reaches its start or the 15,000-message cap, so inbox search finds old mail instantly.
function envPasswords(env) {
 try {
  const mapping=JSON.parse(env.GHL_IONOS_MAILBOX_PASSWORDS||'{}');
  return new Map(Object.entries(mapping||{}).filter(([,value])=>typeof value==='string'&&value).map(([email,value])=>[email.trim().toLowerCase(),value]));
 } catch { return new Map(); }
}

export async function runIndexSync(env,{directory,makeMailbox=createIonosMailbox,indexer=mailIndex,now=Date.now,perUserMs=180_000,rounds=12}={}) {
 const passwords=envPasswords(env);
 const mcp=env.MCP_IONOS_EMAIL?.trim().toLowerCase();
 if (mcp&&env.MCP_IONOS_PASSWORD) passwords.set(mcp,env.MCP_IONOS_PASSWORD);
 const users=(await directory.list()).filter(user=>user.status==='active');
 const results=[];
 for (const user of users) {
  const password=await directory.credential(user.email)||passwords.get(user.email);
  if (!password) {results.push({email:user.email,status:'skipped'});continue;}
  const started=now();
  try {
   const mailbox=makeMailbox(ionosConfig({...env,A2Z_MODE:'live',A2Z_ENABLE_LIVE:'true',IONOS_EMAIL:user.email,IONOS_PASSWORD:password}));
   let value,round=0;
   do {
    value=await indexer({email:user.email,mailbox,force:true,timeBudget:60_000,backfillLimit:1500});
    round++;
   } while (round<rounds&&now()-started<perUserMs&&value.status.folders.some(folder=>!folder.complete)&&!value.status.syncErrors.length);
   results.push({email:user.email,status:value.status.syncErrors.length?'partial':'ok',messages:value.rows.length,
    complete:value.status.folders.filter(folder=>folder.complete).length,folders:value.status.folders.length,rounds:round});
  } catch (error) {
   const auth=error?.authenticationFailed||error?.code==='EAUTH'||error?.serverResponseCode==='AUTHENTICATIONFAILED';
   results.push({email:user.email,status:'failed',detail:auth?'IONOS rejected the saved password':String(error?.message||'Index sync failed').slice(0,160)});
  }
 }
 console.info('[Index sync]',JSON.stringify(results.map(({email,status,messages})=>({email,status,messages}))));
 return results;
}
