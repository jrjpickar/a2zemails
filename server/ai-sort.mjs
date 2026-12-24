import {getStore} from '@netlify/blobs';
import {createHash} from 'node:crypto';
import {createIonosMailbox,ionosConfig} from './ionos.mjs';
import {noteStore,postEmailNotes} from './ghl-notes.mjs';
import {mailIndex,indexStore} from './intel/index.mjs';
import {authFailed,unreachedFirst,withDeadline} from './mailbox-jobs.mjs';

// Scheduled AI sorting. Runs at 9 AM and 3 PM Pacific for every active mailbox with a saved password,
// stores the AI's categories in Netlify Blobs, and the inbox applies them on load without asking the AI again.

const maxLabels = 2000;
const lastRunKey = 'last-run';
export const sortHours = [9,15];

const mailboxKey = email => 'labels/'+createHash('sha256').update(String(email).toLowerCase()).digest('hex');

export function pacificTime(now=new Date()) {
 const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US',{timeZone:'America/Los_Angeles',hour:'numeric',hourCycle:'h23',
  year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(now).map(part=>[part.type,part.value]));
 return {hour:Number(parts.hour),day:parts.year+'-'+parts.month+'-'+parts.day};
}

export function aiLabelStore({storeFactory=()=>getStore({name:'ai-labels',consistency:'strong'})}={}) {
 let store;
 const blobs = () => (store ||= storeFactory());
 return {
  async load(email) {
   try {
    const data = await blobs().get(mailboxKey(email),{type:'json'});
    return new Map(Object.entries(data?.labels||{}).map(([id,entry])=>[id,entry.category]));
   } catch { return new Map(); }
  },
  async save(email,labels,dates) {
   const current = await blobs().get(mailboxKey(email),{type:'json'}).catch(()=>null);
   const merged = {...(current?.labels||{})};
   const stamp = new Date().toISOString();
   for (const [id,category] of labels) merged[id] = {category,date:dates.get(id)||stamp};
   const kept = Object.entries(merged).sort(([,a],[,b])=>String(b.date).localeCompare(String(a.date))).slice(0,maxLabels);
   await blobs().setJSON(mailboxKey(email),{sortedAt:stamp,labels:Object.fromEntries(kept)});
   return kept.length;
  },
  async lastRun() {
   try { return await blobs().get(lastRunKey,{type:'json'}); } catch { return null; }
  },
  async saveRun(summary) {
   await blobs().setJSON(lastRunKey,summary);
  },
 };
}

export function mailboxPasswords(env) {
 let passwords = new Map();
 try {
  const mapping = JSON.parse(env.GHL_IONOS_MAILBOX_PASSWORDS||'{}');
  passwords = new Map(Object.entries(mapping||{}).filter(([,value])=>typeof value==='string'&&value).map(([email,value])=>[email.trim().toLowerCase(),value]));
 } catch {}
 const mcp = env.MCP_IONOS_EMAIL?.trim().toLowerCase();
 if (mcp && env.MCP_IONOS_PASSWORD) passwords.set(mcp,env.MCP_IONOS_PASSWORD);
 return passwords;
}

export async function runScheduledSort(env,{directory,admin,labels=aiLabelStore(),notes=noteStore(),makeMailbox=createIonosMailbox,fetcher=fetch,trigger='schedule',
 mailboxMs=240_000,jobBudget=600_000,hardStop=870_000,now=Date.now}={}) {
 const started = new Date();
 const passwords = mailboxPasswords(env);
 const active = (await directory.list()).filter(user=>user.status==='active');
 const users = unreachedFirst(active,(await labels.lastRun?.().catch(()=>null))?.results);
 // Shared settings are optional: without them the mailboxes still get sorted.
 const keywords = await Promise.resolve().then(()=>admin.keywords(true)).catch(()=>[]);
 const noteSettings = await Promise.resolve().then(()=>notes.settings()).catch(()=>({enabled:false}));
 const noteResults = [];
 const results = [];
 const jobStarted = now();
 async function sortMailbox(user,password,began) {
  const config = {...ionosConfig({...env,A2Z_MODE:'live',A2Z_ENABLE_LIVE:'true',IONOS_EMAIL:user.email,IONOS_PASSWORD:password}),
   keywords,storedLabels:await labels.load(user.email),groqDeadline:90_000,returnAiLabels:true};
  if (!config.cloudflare) throw new Error('Cloudflare Workers AI is not configured');
  const mailbox = makeMailbox(config);
  const data = await mailbox.mail({includeTrash:false});
  const fresh = new Map(Object.entries(data.aiLabels||{}));
  const dates = new Map(data.mail.map(row=>[row.id,row.date]));
  const stored = await labels.save(user.email,fresh,dates);
  // Refresh the Ask AI / MCP index and backfill older mail while the background function has time.
  if (typeof mailbox.indexFolder==='function') await mailIndex({email:user.email,mailbox,store:indexStore({env}),force:true,timeBudget:90_000,backfillLimit:1500}).catch(()=>{});
  return {mail:data.mail,result:{email:user.email,status:'ok',sorted:fresh.size,stored,ms:Date.now()-began}};
 }
 for (const user of users) {
  // Out of time: name the mailboxes left over. They go first next run.
  if (now()-jobStarted>=jobBudget) {results.push({email:user.email,status:'deferred',detail:'Not reached in this run. It goes first next run.'});continue;}
  const began = Date.now();
  // Everything for one mailbox, credential lookup included, fails on its own.
  try {
   const password = await directory.credential(user.email) || passwords.get(user.email);
   if (!password) {results.push({email:user.email,status:'skipped',detail:'No saved password. Set one in Admin console > Team.'});continue;}
   const {mail,result} = await withDeadline(()=>sortMailbox(user,password,began),mailboxMs);
   results.push(result);
   if (noteSettings.enabled) {
    // mail already carries the final categories (keywords, rules and AI), so skipped categories are respected.
    try { noteResults.push({email:user.email,...await withDeadline(()=>postEmailNotes({env,email:user.email,mail,settings:noteSettings,store:notes,fetcher}),
     // Stay inside the 15-minute background limit so the run summary is always saved.
     Math.max(1000,Math.min(mailboxMs,hardStop-(now()-jobStarted))),'HighLevel notes')}); }
    catch (error) { noteResults.push({email:user.email,status:'failed',detail:String(error?.message||'HighLevel notes failed').slice(0,160)}); }
   }
  } catch (error) {
   results.push({email:user.email,status:'failed',detail:authFailed(error)?'IONOS rejected the saved password':String(error?.message||'Mailbox read failed').slice(0,160),ms:Date.now()-began});
  }
 }
 const summary = {trigger,startedAt:started.toISOString(),finishedAt:new Date().toISOString(),results};
 await labels.saveRun(summary).catch(()=>console.warn('[AI sort] The run summary could not be saved.'));
 if (noteSettings.enabled) await notes.saveRun({finishedAt:summary.finishedAt,trigger,results:noteResults}).catch(()=>{});
 console.info('[AI sort]',JSON.stringify({trigger,results:results.map(({email,status,sorted})=>({email,status,sorted}))}));
 return summary;
}
