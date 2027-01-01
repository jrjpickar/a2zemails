import {createSearchHealth} from '../../server/search-health.mjs';
import {keywordCategory} from '../../src/model.mjs';
import {sealBidScan} from '../../server/bid-scan-session.mjs';
import {checkFollowUpStage,bidImportSettings,bidPreview,bookManualLead,findLeadDuplicates,leadFormOptions,markProposalSent,bookQualifiedBid,currentQualifiedBids,inspectBidEmail,oneEmailBids,qualifiedBids,qualifiedBidCsv} from '../../server/bid-import.mjs';
import {findItbMailboxBatch} from '../../server/itb-mailboxes.mjs';
import {dayInCalifornia,readBidReport,readBidScanActivity} from '../../server/bid-leads.mjs';
import {contactsConfig,searchContacts,searchLeadContacts,mailboxTemperatures,temperatureConfig} from '../../server/ghl-contacts.mjs';
import {aiConfig,aiEnabled,aiModels,aiReplies,aiWrite} from '../../server/ask-ai.mjs';
import {adminConsole,healthChecks} from '../../server/admin-console.mjs';
import {aiLabelStore,pacificTime,sortHours} from '../../server/ai-sort.mjs';
import {noteStore,notesConfig} from '../../server/ghl-notes.mjs';
import {deliveryStatus,deliveryStore,sendIdFor} from '../../server/deliveries.mjs';
import {askAi,confirmAction,conversationStore} from '../../server/intel/ask.mjs';
import {intelContext} from '../../server/intel/context.mjs';
import {runTool} from '../../server/intel/tools.mjs';
import {llmStatus} from '../../server/intel/llm.mjs';
import {sharedUsage} from '../../server/intel/usage.mjs';
import nodemailer from 'nodemailer';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID, createHash } from 'node:crypto';
import { stagedAttachments, stagedFiles, CHUNK_BYTES, MAX_DOWNLOAD_BYTES, UPLOAD_REQUEST_LIMIT } from '../../server/staged-attachments.mjs';
import { largeFileLinks,largeFileRefs,largeFilesEnabled,largeStorageFailure } from '../../server/large-file-links.mjs';
import { leadFileLinks,openLeadFiles,LEAD_FILE_LIMIT } from '../../server/lead-file-links.mjs';
import {leadFileJobs,LEAD_FILE_JOB_MS} from '../../server/lead-file-jobs.mjs';
import { indexCoverage,searchIndex } from '../../server/index-search.mjs';
import {archiveStore,removeIndexedAfterUpdate,syncArchive} from '../../server/archive-index.mjs';
import {searchArchive,buildArchiveSearch} from '../../server/archive-search.mjs';
import { REQUEST_LIMIT } from '../../server/mail-attachments.mjs';
import { mailboxPreferences } from '../../server/mail-preferences.mjs';
import {createFollowUpStore} from '../../server/follow-ups/store.mjs';
import {originalSendGuard} from '../../server/follow-ups/original-guard.mjs';
import {proposalFollowUpTemplatesRequest,validateFollowUpSelection} from '../../server/proposal-follow-up-templates.mjs';
import {proposalFollowUpSchedulesRequest} from '../../server/follow-ups/schedules-api.mjs';
import {handleProposalFollowUpReview} from '../../server/follow-ups/review.mjs';
import {smtpOutcome} from '../../server/campaigns/worker.mjs';
import { createHighLevelLogin } from '../../server/ghl-sso.mjs';
import { ImapFlow } from 'imapflow';
import { createIonosMailbox, ionosConfig } from '../../server/ionos.mjs';
import { seniorAdmins, teamDirectory } from '../../server/team-directory.mjs';
import {CAMPAIGN_REQUEST_LIMIT,createCampaignService} from '../../server/campaigns/service.mjs';
import { MailboxSwitchError, mailboxAdmins, resolveMailboxSwitch, switchableMailboxes } from '../../server/mailbox-roles.mjs';

const mailboxSignInError = 'Could not sign in. Use your full IONOS mailbox address and mailbox password. A2Z must also enable the mailbox for direct sign-in.';
const lifetime = 2 * 60 * 60 * 1000;
const rememberedSeconds = 7 * 24 * 60 * 60;
// Chrome caps cookie lifetime at 400 days. Device sessions renew on app open, so they never lapse in use.
const deviceSeconds = 400 * 24 * 60 * 60;
const deviceRenewAfter = 24 * 60 * 60 * 1000;
const rememberedCookie = '__Host-a2z-mail';
const cookieAuthorization = 'MailboxCookie';
const sessionCookie = (value, age) =>
 `${rememberedCookie}=${value}; Max-Age=${age}; Path=/; Secure; HttpOnly; SameSite=Strict`;
const headers = {'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'};
const reply = (body,status=200,cookie) => Response.json(body,{status,headers:cookie?{...headers,'Set-Cookie':cookie}:headers});

function encrypt(key, login, duration=lifetime) {
 const iv = randomBytes(12);
 const cipher = createCipheriv('aes-256-gcm',key,iv);
 const encrypted = Buffer.concat([cipher.update(JSON.stringify({...login,issued:Date.now(),expires:Date.now()+duration}),'utf8'),cipher.final()]);
 return Buffer.concat([iv,cipher.getAuthTag(),encrypted]).toString('base64url');
}

function decrypt(key, authorization) {
 const token = authorization?.match(/^Bearer ([A-Za-z0-9_-]{40,8192})$/)?.[1];
 if (!token) return null;
 try {
  const bytes = Buffer.from(token,'base64url');
  const cipher = createDecipheriv('aes-256-gcm',key,bytes.subarray(0,12));
  cipher.setAuthTag(bytes.subarray(12,28));
  const login = JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)),cipher.final()]).toString());
  return login.expires > Date.now() ? login : null;
 } catch { return null; }
}

async function readInput(request, limit) {
 const chunks=[];
 let size=0;
 if (!request.body) throw new TypeError('Missing request body.');
 for await (const chunk of request.body) {
  size += chunk.length;
  if (size>limit) throw new TypeError('Request is too large.');
  chunks.push(chunk);
 }
 try { return JSON.parse(Buffer.concat(chunks).toString()); }
 catch { throw new TypeError('Invalid request body.'); }
}

export function createHostedHandler(env, {Imap=ImapFlow, mailboxFactory=createIonosMailbox,preferencesFactory=mailboxPreferences,uploadsFactory=stagedAttachments,lookupContacts=searchContacts,directoryFactory=teamDirectory,adminFactory=adminConsole,fetcher=fetch,smtpFactory=nodemailer.createTransport,labelsFactory=aiLabelStore,notesFactory=noteStore,deliveriesFactory=deliveryStore,archiveFactory=archiveStore,archiveSync=syncArchive,searchHealthFactory=createSearchHealth,bookLead=bookManualLead,leadFilesFactory=leadFileLinks,leadFileJobsFactory=leadFileJobs,leadFileWorker=false,campaignsFactory=createCampaignService,followUpStoreFactory=createFollowUpStore,followUpValidator=validateFollowUpSelection,followUpCheck=checkFollowUpStage}={}) {
 const enabled = env.A2Z_MODE==='live';
 const allowed = new Set((env.IONOS_ALLOWED_MAILBOXES||'').split(',').map(value=>value.trim().toLowerCase()).filter(Boolean));
 const admins = seniorAdmins(env);
 for (const email of admins) allowed.add(email);
 for (const email of mailboxAdmins(env)) allowed.add(email);
 const ready = enabled && allowed.size>0 && (env.SESSION_SECRET||'').length>=32;
 const directory = ready ? directoryFactory(env) : null;
 const admin = ready ? adminFactory() : null;
 const searchHealth=searchHealthFactory(env);
 const aiLabels = ready ? labelsFactory() : null;
 const notes = ready ? notesFactory() : null;
 const deliveries = ready ? deliveriesFactory() : null;
 const notesSetup = notesConfig(env);
 const highLevelSetup = ready ? createHighLevelLogin(env,allowed,{lookup:email=>directory.credential(email)}) : null;
 const highLevel=highLevelSetup?.login;
 const contacts=ready?contactsConfig(env):null;
 const temperature=temperatureConfig(env,contacts);
 const ai=aiConfig(env);
 const key = ready ? createHash('sha256').update(env.SESSION_SECRET).digest() : null;
 const configFor = ({email,password}) => ionosConfig({
  A2Z_MODE:'live', A2Z_ENABLE_LIVE:'true', IONOS_EMAIL:email, IONOS_PASSWORD:password,
  IONOS_SMTP_PORT:env.IONOS_SMTP_PORT,
  CLOUDFLARE_ACCOUNT_ID:env.CLOUDFLARE_ACCOUNT_ID,CLOUDFLARE_API_TOKEN:env.CLOUDFLARE_API_TOKEN,CLOUDFLARE_AI_TOKEN:env.CLOUDFLARE_AI_TOKEN,
  CLOUDFLARE_AI_MODEL:env.CLOUDFLARE_AI_MODEL,CLOUDFLARE_AI_FALLBACK_MODEL:env.CLOUDFLARE_AI_FALLBACK_MODEL,
  CLOUDFLARE_DAILY_NEURON_BUDGET:env.CLOUDFLARE_DAILY_NEURON_BUDGET,CLOUDFLARE_NEURON_RATES:env.CLOUDFLARE_NEURON_RATES,
 });
 async function reportSearchHealth(login,reason) {
  return searchHealth.record(login.email,reason,{notify:message=>smtpFactory(configFor(login).smtp).sendMail({...message,from:login.email})});
 }
 // Senior admin health checks. Each returns ok, warn or fail with safe detail only (no secrets).
 function healthFor(login) {
  const timed=async(url,options={})=>{
   const response=await fetcher(url,{...options,signal:AbortSignal.timeout(6000)});
   if (!response.ok) throw new Error('HTTP '+response.status);
   return response;
  };
  const missing=[
   (env.SESSION_SECRET||'').length<32&&'SESSION_SECRET',
   !admins.size&&'SENIOR_ADMIN_EMAILS',
   !(env.BID_DRY_RUN_TOKEN||'').trim()&&'BID_DRY_RUN_TOKEN',
   !env.URL&&'URL (Netlify site URL)',
  ].filter(Boolean);
  return {
   'IONOS mailbox (IMAP)':async()=>{
    const client=new Imap(configFor(login).imap);
    client.on('error',()=>{});
    try {await client.connect();return {detail:'Signed in as '+login.email};}
    finally {client.close();}
   },
   'IONOS sending (SMTP)':async()=>{
    const transport=smtpFactory(configFor(login).smtp);
    try {await transport.verify();return {detail:'SMTP accepted the mailbox login'};}
    finally {transport.close?.();}
   },
   'Netlify Blobs storage':async()=>{
    await admin.keywords(true);
    const users=await directory.list();
    return {detail:users.length+' mailboxes in the team directory'};
   },
   'Cloudflare Workers AI':async()=>{
    // Lists models only. No inference, so the check costs no neurons.
    if (!ai.cloudflare) return {status:'fail',detail:'Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN. Ask AI, sorting and summaries need it.'};
    const data=await (await timed('https://api.cloudflare.com/client/v4/accounts/'+ai.cloudflareAccount+'/ai/models/search?search=gpt-oss&per_page=20',
     {headers:{Authorization:'Bearer '+ai.cloudflare}})).json();
    const names=(data?.result||[]).map(item=>item.name);
    const missing=[ai.cloudflareModel,ai.cloudflareFallback].filter(model=>model&&names.length&&!names.includes(model));
    const usage=await sharedUsage.day();
    const status=llmStatus(ai.llm);
    return {status:missing.length||usage.neurons>=ai.llm.budget?'warn':'ok',
     detail:'Primary '+ai.cloudflareModel+', fallback '+(ai.cloudflareFallback||'none')+(missing.length?'. Not found: '+missing.join(', '):'')+
      '. Today about '+usage.neurons+' of '+ai.llm.budget+' estimated neurons, '+usage.requests+' requests'+(status.coolingDown.length?'. Rate limited: '+status.coolingDown.join(', '):'')};
   },
   'Gemini (bid scans and attachment text backup)':async()=>{
    if (!ai.gemini) return {status:'warn',detail:'GEMINI_API_KEY is not set'};
    const model=ai.askModel||aiModels.gemini;
    await timed('https://generativelanguage.googleapis.com/v1beta/models/'+encodeURIComponent(model),{headers:{'x-goog-api-key':ai.gemini}});
    return {detail:model+' available'};
   },
   'HighLevel auto sign-in':async()=>{
    const issues=highLevelSetup?.issues||[];
    return issues.length?{status:'warn',detail:issues.join('. ')}:{detail:'Configured'};
   },
   'HighLevel contacts':async()=>{
    if (!contacts) return {status:'warn',detail:'GHL_CONTACTS_PIT_TOKEN or location is not set'};
    await lookupContacts(contacts,'a2z');
    return {detail:'Contact search responded'};
   },
   'Estimating Desk':async()=>{
    const settings=bidImportSettings(env);
    if (!settings) return {status:'warn',detail:'ESTIMATING_DESK_URL or ESTIMATING_DESK_IMPORT_SECRET is not set'};
    await timed(new URL('/',settings.url).href,{method:'GET'});
    return {detail:'Desk site responded'};
   },
   'Bid scan':async()=>{
    const activity=await readBidScanActivity(login.email);
    if (!activity) return {status:'warn',detail:'No scan has run for '+login.email};
    const status=activity.status==='failed'?'fail':activity.status==='complete'||activity.status==='running'?'ok':'warn';
    return {status,detail:activity.status+(activity.reason?' ('+activity.reason+')':'')+' at '+activity.at};
   },
   'Scheduled AI sorting (9 AM and 3 PM)':async()=>{
    if (!ai.cloudflare) return {status:'warn',detail:'Cloudflare Workers AI is not configured'};
    const run=await aiLabels.lastRun();
    if (!run) return {status:'warn',detail:'No run yet. Next run at '+(pacificTime().hour<sortHours[0]?'9 AM':pacificTime().hour<sortHours[1]?'3 PM':'9 AM tomorrow')};
    const failed=run.results.filter(item=>item.status==='failed');
    const skipped=run.results.filter(item=>item.status==='skipped');
    const deferred=run.results.filter(item=>item.status==='deferred');
    const sorted=run.results.filter(item=>item.status==='ok').reduce((sum,item)=>sum+item.sorted,0);
    const ageHours=(Date.now()-Date.parse(run.finishedAt))/3600000;
    const detail='Last '+run.trigger+' run '+new Date(run.finishedAt).toLocaleString('en-US',{timeZone:'America/Los_Angeles',dateStyle:'medium',timeStyle:'short'})+
     ': '+sorted+' newly sorted'+(failed.length?'. Failed: '+failed.map(item=>item.email+' ('+item.detail+')').join(', '):'')+
     (skipped.length?'. Skipped (no saved password): '+skipped.map(item=>item.email).join(', '):'')+
     (deferred.length?'. Not reached, first in line next run: '+deferred.map(item=>item.email).join(', '):'');
    return {status:failed.length||ageHours>20?'fail':skipped.length||deferred.length?'warn':'ok',detail};
   },
   'HighLevel email notes':async()=>{
    const settings=await notes.settings();
    if (!settings.enabled) return settings.disabledReason?{status:'fail',detail:'Turned off by the safety check: '+settings.disabledReason}:{status:'ok',detail:'Turned off in Admin console > HighLevel notes'};
    if (!notesSetup) return {status:'fail',detail:'Set GHL_CONVERSATIONS_PIT_TOKEN, GHL_CONTACTS_PIT_TOKEN and GHL_CONTACTS_LOCATION_ID'};
    // Read-only probe with the write token. Confirms the token and its conversations.readonly scope.
    await timed('https://services.leadconnectorhq.com/conversations/search?locationId='+encodeURIComponent(notesSetup.locationId)+'&limit=1',
     {headers:{Authorization:'Bearer '+notesSetup.token,Version:'2021-04-15',Accept:'application/json'}});
    const run=await notes.lastRun();
    if (!run) return {status:'warn',detail:'Token works. No notes posted yet. Next run at 9 AM or 3 PM Pacific.'};
    const posted=run.results.reduce((sum,item)=>sum+(item.posted||0),0);
    const problems=run.results.filter(item=>item.status==='failed'||item.status==='partial');
    return {status:problems.length?'warn':'ok',detail:'Last run posted '+posted+' notes'+(problems.length?'. Issues: '+problems.map(item=>item.email+' ('+(item.detail||item.status)+')').join(', '):'')};
   },
   'Search database':async()=>{
    if (!env.MAIL_INDEX_DATABASE_URL) return {detail:'PostgreSQL archive search is not configured. Live IONOS Search remains available.'};
    try {
     const store=archiveFactory({env});
     const result=await searchArchive({email:login.email,input:{query:'__a2z_health_probe__',pageSize:1},query:store.query});
     if (result.needsFallback) {
      await reportSearchHealth(login,result.reason==='body-incomplete'?'index-incomplete':result.reason);
      return {status:'warn',detail:'Archive search needs IONOS fallback. Coverage: '+result.coverage.complete+' of '+result.coverage.folders+' folders. Check background index sync.'};
     }
     return {detail:result.coverage.messages.toLocaleString()+' indexed messages. Archive coverage is current.'};
    } catch {
     await reportSearchHealth(login,'index-unavailable');
     return {status:'fail',detail:'Search database is unavailable. IONOS fallback is required.'};
    }
   },
   'Mailbox search':()=>searchHealth.check(),
   'Configuration':async()=>missing.length?{status:'warn',detail:'Missing: '+missing.join(', ')}:
    {detail:allowed.size+' allowed mailboxes, '+admins.size+' senior admin(s), '+mailboxAdmins(env).size+' admin(s)'},
  };
 }
 function intelFor(login,mailbox,options={}) {
  return intelContext({email:login.email,mailbox,env,preferences:{saveDraft:(...args)=>preferencesFactory(login.email).saveDraft(...args)},fetcher,...options,
   integrations:{searchContacts:contacts?query=>lookupContacts(contacts,query):null,bidReport:()=>readBidReport(login.email)},
   audit:action=>admin.record(login.email,'ai-action')});
 }
 return async function handler(request) {
  const url = new URL(request.url);
  const action = url.searchParams.get('action');
  if (leadFileWorker!==(action==='lead-file-work')) return reply({error:'Mailbox action unavailable.'},404);
  if (action==='status' && request.method==='GET') return reply({live:enabled,ready,highLevelOrigins:highLevel?.origins||[],highLevelIssues:highLevelSetup?.issues||[],largeFiles:enabled&&largeFilesEnabled(env),contactLookup:Boolean(contacts)});
  if (!ready) return reply({error:'Hosted IONOS is unavailable. Check the deployment settings.'},503);
  const origin = request.headers.get('origin');
  if (origin && origin!==url.origin) return reply({error:'Invalid request origin.'},403);
  // Public on purpose: the link is saved on the Desk job and works for anyone who has it, like an emailed download link.
  if (action==='lead-file' && request.method==='GET') {
   try {return await openLeadFiles(url.searchParams.get('id'),()=>leadFilesFactory(env));}
   catch(error) {
    console.warn('[Lead files] Download could not open',{error:largeStorageFailure(error).name});
    return reply({error:'The file could not open. Try again.'},502);
   }
  }
  if (request.method==='POST' && request.headers.get('content-type')!=='application/json') {
   return reply({error:'Expected a JSON request.'},415);
  }
  let session;
  let mailStage='session';
  try {
   if (action==='login' && request.method==='POST') {
    const input = await readInput(request,4096);
    const email = typeof input?.email==='string' ? input.email.trim().toLowerCase() : '';
    const password = input?.password;
    if (typeof password!=='string' || !password || password.length>1024 || !(await directory.access(email)).allowed) {
     console.warn('[IONOS] Direct sign-in rejected by mailbox access or input checks.');
     if (/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(email)) await admin.record(email,'sign-in-failed');
     return reply({error:mailboxSignInError},401);
    }
    const client = new Imap(configFor({email,password}).imap);
    client.on('error',()=>{});
    try { await client.connect(); }
    catch (error) { await admin.record(email,'sign-in-failed'); throw error; }
    finally { client.close(); }
    await admin.record(email,'sign-in');
    if (input.remember===true||input.remember==='device') {
     const device=input.remember==='device';
     const seconds=device?deviceSeconds:rememberedSeconds;
     const token=encrypt(key,device?{email,password,device:true}:{email,password},seconds*1000);
     if (token.length<=3800) return reply({token:cookieAuthorization,email},200,sessionCookie(token,seconds));
    }
    return reply({token:encrypt(key,{email,password}),email},200,sessionCookie('',0));
   }
   if (action==='ghl-login' && request.method==='POST') {
    const input=await readInput(request,26000);
    const result=await highLevel?.verify(input?.encryptedData,input?.parentOrigin);
    if (!result?.identity) return reply({
     error:'Automatic sign-in is unavailable for this HighLevel account.',
     reason:result?.failure||'ghl_setup',
    },401);
    await admin.record(result.identity.email,'ghl-sign-in');
    return reply({token:encrypt(key,{highLevel:result.identity}),email:result.identity.email});
   }
   const authorization=request.headers.get('authorization');
   const usesCookie=authorization===cookieAuthorization;
   if (usesCookie && action==='logout' && request.method==='POST') {
    return reply({ok:true},200,sessionCookie('',0));
   }
   const cookie=usesCookie && request.headers.get('cookie')?.match(/(?:^|;\s*)__Host-a2z-mail=([A-Za-z0-9_-]+)(?=;|$)/)?.[1];
   session=decrypt(key,usesCookie?(cookie?'Bearer '+cookie:null):authorization);
   // actor: the signed-in person. login: the mailbox this request opens (actor's own, or one picked in the profile switcher).
   const actor = session?.highLevel ? await highLevel?.getCredentials(session.highLevel) : session;
   const access = actor ? await directory.access(actor.email,session.issued) : null;
   if (!actor || !access.allowed) return reply({
    error:'Sign in to your IONOS mailbox again.',
    reason:session?.highLevel?'ghl_mailbox':'session_expired',
   },401,usesCookie?sessionCookie('',0):undefined);
   const actorName = access.namedByAdmin?access.name:(session.highLevel?.name||access.name);
   if (action==='mailboxes' && request.method==='GET') {
    return reply({role:access.role,mailboxes:access.role==='user'?[]:await switchableMailboxes(env,directory,actor.email)});
   }
   // Campaign permission belongs to the signed-in person, so this runs before any mailbox switch.
   if (action==='campaigns' && request.method==='POST') {
    let input;
    try {input=await readInput(request,CAMPAIGN_REQUEST_LIMIT);}
    catch(error) {return reply({error:error.message},400);}
    const result=await campaignsFactory(env,{directory}).run(actor.email,input);
    return reply(result.body,result.status);
   }
   let login = actor;
   const requested = request.headers.get('x-a2z-mailbox');
   if (requested && requested.trim().toLowerCase()!==actor.email) {
    try { login = await resolveMailboxSwitch(env,directory,actor,requested); }
    catch (error) {
     if (!(error instanceof MailboxSwitchError)) throw error;
     return reply({error:error.message,reason:'mailbox_switch'},error.status);
    }
    console.info('[Switch] '+actor.email+' opened '+login.email+' ('+(action||'')+')');
    await admin.record(actor.email,'switch',{throttle:true});
   }
   const switched = login.email!==actor.email;
   const profile = {email:login.email,admin:access.admin,role:access.role,
    name:switched?(await directory.access(login.email)).name:actorName,
    ...(switched?{actor:{email:actor.email,name:actorName}}:{})};
   if (usesCookie && action==='session' && request.method==='GET') {
    const renew=session.device===true && Date.now()-session.issued>=deviceRenewAfter;
    const token=renew?encrypt(key,{email:session.email,password:session.password,device:true},deviceSeconds*1000):'';
    return reply({email:login.email,profile},200,renew&&token.length<=3800?sessionCookie(token,deviceSeconds):undefined);
   }
   if (action==='profile' && request.method==='GET') return reply({profile});
   if (action==='mail-inbox' && request.method==='GET') {
    mailStage='inbox-summary';
    const data=await mailboxFactory(configFor(login)).inboxSummary();
    const temperatureFolders=Boolean(temperature&&(!session.highLevel||session.highLevel.activeLocation===temperature.locationId));
    return reply({...data,askAi:aiEnabled(ai),proposalFollowUps:env.PROPOSAL_FOLLOW_UPS_ENABLED==='true',temperatureFolders,profile});
   }
   if (action==='mail-folders' && request.method==='GET') {
    mailStage='folder-list';
    return reply({folders:await mailboxFactory(configFor(login)).exportFolders()});
   }
   if (['mail-folder','mail-labels'].includes(action) && request.method==='POST') {
    mailStage=action;
    const {folder}=await readInput(request,4096)||{};
    if (typeof folder!=='string'||!folder||folder.length>1024) return reply({error:'Select a mailbox folder.'},400);
    const mailbox=mailboxFactory(configFor(login));
    const entries=folder==='Inbox'?[{path:'INBOX',folder}]:await mailbox.exportFolders();
    const matching=entries.filter(entry=>entry.folder===folder);
    const entry=matching[0];
    if (action==='mail-folder') {
     const pages=await Promise.all(matching.map(match=>mailbox.folderSummary(match.path,match.folder)));
     const mail=pages.flatMap(page=>page.mail).sort((a,b)=>b.date.localeCompare(a.date));
     return reply({email:login.email,mail,contacts:pages.flatMap(page=>page.contacts||[]),askAi:aiEnabled(ai),profile});
    }
    if (!entry||!['Inbox','Sent'].includes(folder)) return reply({labels:[]});
    const canReadTemperature=temperature&&(!session.highLevel||session.highLevel.activeLocation===temperature.locationId);
    const [{mail,reports=[]},stored,statuses,keywords]=await Promise.all([
     mailbox.folderSummary(entry.path,entry.folder,{scanReports:folder==='Inbox'}),
     folder==='Inbox'?aiLabels.load(login.email):new Map(),
     folder==='Sent'?deliveries.load(login.email):{},
     folder==='Inbox'?admin.keywords():[],
    ]);
    const archived=[];
    if (reports.length) {
     try {
      await deliveries.merge(login.email,reports);
      const ids=reports.filter(report=>report.successOnly).map(report=>report.messageId);
      if (ids.length && await mailbox.archiveReports(ids)===ids.length) archived.push(...ids);
     } catch { /* Mail was already returned by the folder request. */ }
    }
    const data=await mailboxTemperatures({mail},folder==='Inbox'&&canReadTemperature?temperature:null);
    const labels=data.mail.map(row=>{
     const category=stored.get(row.id);
     const sendId=folder==='Sent'?sendIdFor(row):'';
     return {id:row.id,temperature:row.temperature,delivery:sendId?deliveryStatus(row,statuses[sendId]):undefined,
      category:keywordCategory(row.subject,'',keywords)||(row.category==='Bid Invitations'&&category==='General'?undefined:category)};
    });
    if (folder==='Inbox') await admin.record(login.email,'open',{throttle:true});
    return reply({labels,archived,temperatureUnavailable:data.temperatureUnavailable});
   }
   if (action==='team' && request.method==='GET') {
    if (!access.admin) return reply({error:'Only a senior admin can manage team access.'},403);
    return reply({users:await directory.list()});
   }
   if (action==='team' && request.method==='POST') {
    if (!access.admin) return reply({error:'Only a senior admin can manage team access.'},403);
    const input=await readInput(request,4096);
    if (input?.op==='set-ghl-password') {
     const email=typeof input.email==='string'?input.email.trim().toLowerCase():'';
     if (typeof input.password!=='string'||!input.password||input.password.length>1024) throw new TypeError('Enter the mailbox password.');
     // Save only a password IONOS accepts, so HighLevel sign-in does not fail later.
     const client=new Imap(configFor({email,password:input.password}).imap);
     client.on('error',()=>{});
     try { await client.connect(); }
     catch (error) {
      if (error.authenticationFailed||error.code==='EAUTH'||error.serverResponseCode==='AUTHENTICATIONFAILED') {
       throw new TypeError('IONOS rejected that password for '+email+'. Nothing was saved.');
      }
      throw new TypeError('Could not reach IONOS to check the password. Try again.');
     } finally { client.close(); }
    }
    const users=await directory.update(actor.email,input);
    console.info('[Team] '+actor.email+' ran '+input.op+' for '+String(input.email).toLowerCase());
    await admin.record(actor.email,'team');
    return reply({users});
   }
   if (action?.startsWith('admin-') && !access.admin) return reply({error:'Only a senior admin can open the admin console.'},403);
   if (action==='admin-keywords' && request.method==='GET') return reply({keywords:await admin.keywords(true)});
   if (action==='admin-keywords' && request.method==='POST') {
    const keywords=await admin.updateKeywords(actor.email,await readInput(request,2048));
    await admin.record(actor.email,'keywords');
    return reply({keywords});
   }
   if (action==='admin-activity' && request.method==='GET') {
    const [activity,users]=await Promise.all([admin.activity({days:url.searchParams.get('days')}),directory.list()]);
    return reply({...activity,team:users.map(({email,name,status,admin:isAdmin})=>({email,name,status,admin:isAdmin}))});
   }
   if (action==='admin-health' && request.method==='GET') return reply(await healthChecks(healthFor(actor)));
   // Lightweight count for the Health tab badge; avoids running every health probe when the console opens.
   if (action==='admin-incidents' && request.method==='GET') {
    const {count,incidents}=await searchHealth.check();
    return reply({count,incidents});
   }
   if (action==='admin-notes' && request.method==='GET') {
    return reply({settings:await notes.settings(),lastRun:await notes.lastRun(),
     setup:{writeToken:Boolean(env.GHL_CONVERSATIONS_PIT_TOKEN?.trim()),readToken:Boolean(env.GHL_CONTACTS_PIT_TOKEN?.trim()),ready:Boolean(notesSetup)}});
   }
   if (action==='admin-notes' && request.method==='POST') {
    const settings=await notes.saveSettings(await readInput(request,2048),actor.email);
    await admin.record(actor.email,'settings');
    return reply({settings});
   }
   if (action==='admin-sort-now' && request.method==='POST') {
    const token=env.BID_DRY_RUN_TOKEN?.trim();
    if (!env.URL||!token||token.length<32) return reply({error:'Set URL and BID_DRY_RUN_TOKEN to run AI sorting.'},503);
    const response=await fetcher(new URL('/.netlify/functions/ai-sort-background',env.URL),{method:'POST',
     headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({trigger:'manual'}),signal:AbortSignal.timeout(5000)});
    if (!response.ok&&response.status!==202) return reply({error:'AI sorting could not start.'},502);
    return reply({accepted:true},202);
   }
   if (action==='bid-import-report' && request.method==='GET') {
    const [report,activity]=await Promise.all([readBidReport(login.email),readBidScanActivity(login.email)]);
    return reply({report,activity});
   }
   if (action==='bid-scan' && request.method==='POST') {
    const key=env.BID_DRY_RUN_TOKEN?.trim();
    const site=env.URL;
    if (!site||!key||key.length<32) return reply({error:'Bid scanning is not configured on this deployment.'},503);
    const input=await readInput(request,256);
    const endpoint=new URL('/.netlify/functions/bid-dry-run-background',site);
    if (endpoint.protocol!=='https:') return reply({error:'Bid scanning needs the deployed HTTPS site URL.'},503);
    const ticket=sealBidScan(env.SESSION_SECRET,login,input?.fresh===true);
    const response=await fetch(endpoint,{method:'POST',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
     body:JSON.stringify({ticket}),signal:AbortSignal.timeout(5000)});
    if (response.status===202||response.ok) await admin.record(login.email,'bid-scan');
    return response.status===202||response.ok ? reply({accepted:true},202) :
     reply({error:'The bid scan could not be queued.'},502);
   }
   if (action==='bid-qualified' && request.method==='GET') {
    const source=url.searchParams.get('message');
    const entries=source?await oneEmailBids(login.email,source):await qualifiedBids(login.email);
    const rows=entries;
    const page=Number(url.searchParams.get('page')||0);
    if (!Number.isSafeInteger(page)||page<0||page>10000) return reply({error:'Invalid lead page.'},400);
    const report=source?null:await readBidReport(login.email).catch(()=>null);
    return reply({complete:entries!==null,bookingEnabled:Boolean(bidImportSettings(env)),total:rows?.length||0,scannedAt:report?.asOf||null,waiting:report?.retryable||0,
     leads:(rows||[]).slice(page*25,(page+1)*25).map(bidPreview)});
   }
   if (action==='bid-qualified-csv' && request.method==='GET') {
    const entries=await currentQualifiedBids(login.email,env);
    if (!entries) return reply({error:'Finish the bid scan before exporting.'},409);
    const filename='a2z-leads-'+dayInCalifornia(new Date())+'.csv';
    return new Response(qualifiedBidCsv(entries),{headers:{
     'Content-Type':'text/csv; charset=utf-8','Content-Disposition':'attachment; filename="'+filename+'"',
     'Cache-Control':'no-store','X-Content-Type-Options':'nosniff',
    }});
   }
   if (action==='bid-book' && request.method==='POST') {
    const input=await readInput(request,2048);
    const {status,...result}=await bookQualifiedBid({email:login.email,id:input?.id,message:input?.message,env});
    return reply(result,status);
   }
   if (action==='lead-options' && request.method==='GET') {
    const {status,...result}=await leadFormOptions({email:actor.email,env,fetcher});
    return reply(result,status);
   }
   if (action==='itb-mailboxes' && request.method==='POST') {
    if (!['admin','senior'].includes(access.role)) return reply({error:'Admin access is required.'},403);
    const input=await readInput(request,512000);
    const result=await findItbMailboxBatch({actorEmail:actor.email,email:login.email,ids:input?.ids,directory,env,
     query:env.MAIL_INDEX_DATABASE_URL?archiveFactory({env}).query:undefined});
    return reply(result);
   }
   if (action==='lead-file-create' && request.method==='POST') {
    const input=await readInput(request,8192);
    if (typeof input.id!=='string'||input.id.length>1200||!/^.+:\d+:[1-9]\d*$/s.test(input.id)||
        typeof input.part!=='string'||input.part.length>64||!/^\d+(?:\.\d+)*$/.test(input.part)) {
     throw new TypeError('Invalid attachment.');
    }
    if (!largeFilesEnabled(env)||!env.URL) return reply({error:'Download links are unavailable. Check the storage and site settings.'},503);
    const endpoint=new URL('/.netlify/functions/lead-file-background?action=lead-file-work',env.URL);
    if (endpoint.protocol!=='https:') throw new Error('Invalid site URL.');
    const id=randomUUID();
    const job=leadFileJobsFactory(login.email,id);
    await job.start(input.id,input.part);
    try {
     const response=await fetcher(endpoint,{method:'POST',signal:AbortSignal.timeout(8000),headers:{
      Authorization:usesCookie?'Bearer '+cookie:authorization,'Content-Type':'application/json',
      ...(switched?{'X-A2Z-Mailbox':login.email}:{}),
     },body:JSON.stringify({id})});
     if (response.status!==202) throw new Error('Background job was not accepted.');
    } catch(error) {await job.remove().catch(()=>{});throw error;}
    return reply({id},202);
   }
   if (action==='lead-file-status' && request.method==='POST') {
    const {id}=await readInput(request,512);
    const job=leadFileJobsFactory(login.email,id);
    const row=(await job.get())?.data;
    if (!row) return reply({error:'Download link job expired. Create it again.'},404);
    if (row.state==='done') {
     const link=new URL('/.netlify/functions/ionos',env.URL);
     link.search='action=lead-file&id='+row.file.id;
     return reply({name:row.file.name,url:link.href});
    }
    if (row.state==='failed') return reply({error:row.error},422);
    if (Date.now()-row.startedAt>LEAD_FILE_JOB_MS) return reply({error:'The attachment transfer timed out. Create the link again.'},504);
    return reply({state:row.state},202);
   }
   if (action==='lead-file-work' && request.method==='POST') {
    const {id}=await readInput(request,512);
    const job=leadFileJobsFactory(login.email,id);
    const row=await job.get();
    if (row?.data.state!=='queued'||Date.now()-row.data.startedAt>LEAD_FILE_JOB_MS) return reply({ok:true});
    const {message,part,startedAt}=row.data;
    const claim=await job.save({state:'working',startedAt},row.etag);
    if (!claim.modified) return reply({ok:true});
    try {
     const mailbox=mailboxFactory(configFor(login));
     const file=await leadFilesFactory(env).create({email:login.email,message,part,
      stream:consume=>mailbox.streamAttachment(message,part,LEAD_FILE_LIMIT,consume)});
     await job.save(file?{state:'done',file}:{state:'failed',error:'This attachment is no longer available. Refresh the mailbox.'},claim.etag);
    } catch(error) {
     const failure=largeStorageFailure(error);
     console.warn('[Lead files] Attachment transfer failed',{error:failure.name,status:failure.status});
     await job.save({state:'failed',error:error instanceof TypeError?error.message:'Could not copy the attachment from IONOS to storage. Try again.'},claim.etag);
    }
    return reply({ok:true});
   }
   if (action==='lead-create' && request.method==='POST') {
    const input=await readInput(request,32000);
    const {status,...result}=await bookLead({email:actor.email,input,env,fetcher});
    return reply(result,status);
   }
   if (action==='lead-duplicates' && request.method==='POST') {
    const input=await readInput(request,2048);
    const {status,...result}=await findLeadDuplicates({email:actor.email,input,env,fetcher});
    return reply(result,status);
   }
   if (action==='contacts' && request.method==='POST') {
    if (!contacts || (session?.highLevel && session.highLevel.activeLocation!==contacts.locationId)) return reply({contacts:[]});
    const input=await readInput(request,2048);
    if (input?.purpose==='lead') return reply({contacts:await searchLeadContacts(temperature||contacts,input.query,fetcher)});
    return reply({contacts:await lookupContacts(contacts,input?.query)});
   }
   if (['large-start','large-sign','large-parts','large-finish','large-abort','large-download'].includes(action)&&request.method==='POST') {
    const input=await readInput(request,16000);
    const storage=largeFileLinks(env,login.email);
    if (action==='large-start') return reply(await storage.begin(input));
    if (action==='large-sign') return reply(await storage.sign(input));
    if (action==='large-parts') return reply(await storage.parts(input));
    if (action==='large-download') {
     const [file]=await storage.links(input?.draftId,[input?.file],{expiresIn:300});
     return reply(file);
    }
    if (action==='large-finish') await storage.complete(input);
    else await storage.abort(input);
    return reply({ok:true});
   }
   if (action==='upload' && request.method==='POST') {
    await uploadsFactory(login.email).upload(await readInput(request,UPLOAD_REQUEST_LIMIT));
    return reply({ok:true});
   }
   if (action==='draft-attachment-chunk' && request.method==='POST') {
    const input=await readInput(request,4096);
    const [file]=stagedFiles([input?.file]);
    const {index,draftId}=input;
    if (!Number.isInteger(index)||index<0||index>=Math.ceil(file.size/CHUNK_BYTES)) {
     throw new TypeError('Invalid attachment chunk.');
    }
    const chunk=await uploadsFactory(login.email).readChunk(draftId,file.id,index);
    const expected=Math.min(CHUNK_BYTES,file.size-index*CHUNK_BYTES);
    return chunk?.length===expected ? reply({data:chunk.toString('base64')}) :
     reply({error:'This attachment is incomplete or no longer available.'},404);
   }
   if (action==='proposal-follow-up-templates') {
    const isAdmin=access.admin||access.role==='admin';
    if (request.method==='POST'&&!isAdmin) return reply({error:'Only an administrator can change follow-up templates.'},403);
    const input=request.method==='POST'?await readInput(request,48000):undefined;
    const result=await proposalFollowUpTemplatesRequest({method:request.method,input,isAdmin});
    return reply(result.body,result.status);
   }
   if (action==='proposal-follow-up-schedules') {
    const input=request.method==='POST'?await readInput(request,REQUEST_LIMIT):{messageId:url.searchParams.get('messageId')};
    const result=await proposalFollowUpSchedulesRequest({method:request.method,input,mailbox:login.email,actor:actor.email,
     store:followUpStoreFactory(env),checkStage:(proposal,requestedBy)=>followUpCheck({env,fetcher,proposal,requestedBy}),
     validateSelection:followUpValidator});
    return reply(result.body,result.status);
   }
   if (action==='preferences' && request.method==='GET') return reply(await preferencesFactory(login.email).load());
   if (action==='draft' && request.method==='GET') {
    const draft=await preferencesFactory(login.email).loadDraft(url.searchParams.get('id'));
    return draft ? reply(draft) : reply({error:'This draft is no longer available.'},404);
   }
   if (action==='draft' && request.method==='POST') {
    const input=await readInput(request,REQUEST_LIMIT);
    const preferences=preferencesFactory(login.email);
    if (input?.discard===true) {
     await preferences.discard(input.id);
     try { await uploadsFactory(login.email).clean(input.id); } catch { /* Draft deletion is already complete. */ }
    } else await preferences.saveDraft(input);
    return reply({ok:true});
   }
   if (action==='signature' && request.method==='POST') {
    const input=await readInput(request,370000);
    await preferencesFactory(login.email).saveSignature(input?.signature,input?.image);
    return reply({ok:true});
   }
   mailStage='mailbox-setup';
   const mailbox = mailboxFactory({...configFor(login),keywords:await admin.keywords(),
    ...(action==='mail'?{storedLabels:await aiLabels.load(login.email)}:{})});
   if (action==='proposal-follow-up-review') {
    if (!['GET','POST'].includes(request.method)) return reply({error:'Method not allowed.'},405);
    const input=request.method==='POST'?await readInput(request,8192):undefined;
    const {status,...result}=await handleProposalFollowUpReview({email:login.email,actor:actor.email,mailbox,env,input,fetcher,
     preferences:preferencesFactory(login.email),alreadyScheduled:async messageId=>{
      if (!env.MAIL_INDEX_DATABASE_URL) return false;
      try {return Boolean(await followUpStoreFactory(env).getByMessage({mailbox:login.email,messageId}));}
      catch (error) {if (error?.code==='42P01') return false;throw error;}
     }});
    return reply(result,status);
   }
   if (action==='bid-inspect' && request.method==='POST') {
    const input=await readInput(request,2048);
    const {status,...result}=await inspectBidEmail({email:login.email,id:input?.id,mailbox,env});
    return reply(result,status);
   }
   if (action==='mail-export-folders' && request.method==='GET') {
    const folders=await mailbox.exportFolders();
    await admin.record(login.email,'export');
    return reply({folders});
   }
   if (action==='mail-export-page' && request.method==='POST') {
    const input=await readInput(request,8192);
    const data=await mailbox.exportPage(input);
    if (data.resetRequired) return reply({error:'An IONOS folder changed during the export. Restart the export.'},409);
    const sameLocation=temperature&&(!session.highLevel||session.highLevel.activeLocation===temperature.locationId);
    return reply(await mailboxTemperatures(data,input?.temperature===true&&sameLocation?temperature:null));
   }
   if (action==='mail-older' && request.method==='POST') {
    const result=await mailbox.olderMail(await readInput(request,4096));
    if (result.resetRequired) return reply({error:'This folder changed. Refresh the mailbox, then load older mail again.'},409);
    return reply(result);
   }
   if (action==='mail-index-search' && request.method==='POST') {
    const input=await readInput(request,8192);
    searchIndex([],input);
    if (env.MAIL_INDEX_DATABASE_URL) {
     buildArchiveSearch(login.email,input);
     try {
      const store=archiveFactory({env});
      // Warming is bounded; whole-archive fill belongs to the background job.
      // Query first so healthy paginated searches never require an IMAP connection.
      let result=await searchArchive({email:login.email,input,query:store.query});
      if (!result.coverage.folders&&!input.cursor) {
       await archiveSync({email:login.email,mailbox,store,timeBudget:3000,pageSize:25,maxFolders:1});
       result=await searchArchive({email:login.email,input,query:store.query});
      }
      // body-incomplete is by design (long bodies go to IONOS): not recorded as a health incident.
      if (result.needsFallback) {if (result.reason!=='body-incomplete') await reportSearchHealth(login,result.reason);}
      else await searchHealth.recover(login.email);
      return reply({...result,backend:'postgres'});
     } catch(error) {
      if (error instanceof TypeError) throw error;
      await reportSearchHealth(login,'index-unavailable');
      return reply({mail:[],next:null,coverage:null,backend:'postgres',unavailable:true,needsFallback:true,reason:'index-unavailable'});
     }
    }
    let loaded;
    try { loaded=await intelFor(login,mailbox,{timeBudget:4000,backfillLimit:300}).index(); }
    catch { return reply({mail:[],total:0,coverage:null,unavailable:true}); }
    return reply({...searchIndex(loaded.rows,input),coverage:indexCoverage(loaded.status)});
   }
   if (action==='mail-search' && request.method==='POST') {
    const input=await readInput(request,512000);
    const result=await mailbox.searchMailboxPage(input);
    if (result.resetRequired) return reply({error:'This folder changed. Start a new search.'},409);
    return reply(result);
   }
   if (action==='mail' && request.method==='GET') {
    const canReadTemperature=temperature&&(!session.highLevel||session.highLevel.activeLocation===temperature.locationId);
    mailStage='full-mailbox';
    const loaded=await mailbox.mail();
    mailStage='mailbox-enrichment';
    const {reports=[],...rest}=loaded;
    let shown=rest.mail;
    if (reports.length) {
     try {
      await deliveries.merge(login.email,reports);
      // Success reports are noise once recorded: file them away and hide them. Bounces stay in Inbox.
      const filed=reports.filter(report=>report.successOnly).map(report=>report.messageId);
      if (filed.length&&typeof mailbox.archiveReports==='function') {
       await mailbox.archiveReports(filed).catch(()=>0);
       shown=shown.filter(row=>!filed.includes(row.id));
      }
     } catch { /* Delivery status is optional; the mailbox still loads. */ }
    }
    const statuses=await deliveries.load(login.email);
    shown=shown.map(row=>{
     const sendId=row.folder==='Sent'?sendIdFor(row):'';
     return sendId?{...row,delivery:deliveryStatus(row,statuses[sendId])}:row;
    });
    const data=await mailboxTemperatures({...rest,mail:shown},canReadTemperature?temperature:null);
    await admin.record(login.email,'open',{throttle:true});
    // Parsed previews can expand well beyond the raw IMAP byte budget after JSON encoding.
    // Keep recent rows available and let the reader fetch full bodies on demand.
    let previewBytesLeft=1_000_000;
    const mail=data.mail.map(row=>{
     if (!row.body) return row;
     const bytes=Buffer.byteLength(JSON.stringify(row.body));
     if (bytes>previewBytesLeft) return {...row,body:'',needsBody:true};
     previewBytesLeft-=bytes;
     return row;
    });
    mailStage='mailbox-response';
    return reply({...data,mail,askAi:aiEnabled(ai),profile});
   }
   if ((action==='ai-write'||action==='ai-replies') && request.method==='POST') {
    const input=await readInput(request,64000);
    const {status,data}=action==='ai-write'?await aiWrite(ai,mailbox,input,fetch):await aiReplies(ai,mailbox,input,fetch);
    await admin.record(login.email,'ask-ai');
    return reply(data,status);
   }
   if (action==='ask-ai' && request.method==='POST') {
    // Streams Server-Sent Events: status, sources, delta, replace, actions, done or error.
    const input=await readInput(request,16000);
    const ctx=intelFor(login,mailbox);
    const abort=new AbortController();
    request.signal?.addEventListener?.('abort',()=>abort.abort(),{once:true});
    await admin.record(login.email,'ask-ai');
    const encoder=new TextEncoder();
    const stream=new ReadableStream({
     async start(controller) {
      const send=(event,data)=>{try {controller.enqueue(encoder.encode('event: '+event+'\ndata: '+JSON.stringify(data)+'\n\n'));} catch {}};
      try {
       const turn=await askAi({ctx,input,signal:abort.signal,emit:send});
       send('done',{conversationId:turn.conversationId,sources:turn.sources,actions:turn.actions,model:turn.model,usage:turn.usage,degraded:turn.degraded,content:turn.content,tools:turn.tools});
      } catch (error) {
       send('error',{message:error instanceof TypeError||error.code?error.message:'Ask AI could not finish. Try again.',code:error.code||null});
      } finally {controller.close();}
     },
     cancel() {abort.abort();},
    });
    return new Response(stream,{headers:{...headers,'Content-Type':'text/event-stream; charset=utf-8','X-Accel-Buffering':'no'}});
   }
   if (action==='ai-action' && request.method==='POST') {
    const input=await readInput(request,2048);
    const result=await confirmAction({ctx:intelFor(login,mailbox),id:input?.id,decision:input?.decision==='confirm'?'confirm':'cancel'});
    return reply(result);
   }
   if (action==='ai-conversations') {
    const conversations=conversationStore();
    if (request.method==='POST') {
     const input=await readInput(request,512);
     if (input?.op==='delete') await conversations.remove(login.email,input.id);
     return reply({items:await conversations.list(login.email)});
    }
    const id=url.searchParams.get('id');
    return reply(id?{conversation:await conversations.get(login.email,id)}:{items:await conversations.list(login.email)});
   }
   if (action==='ai-alerts' && request.method==='GET') {
    // Rules only, no inference.
    const ctx=intelFor(login,mailbox,{timeBudget:5000});
    const [alerts,usage]=await Promise.all([runTool(ctx,'email_get_alerts',{}),runTool(ctx,'email_get_ai_usage',{}).catch(()=>null)]);
    return reply({...alerts,usage,ai:llmStatus(ctx.llm)});
   }
   if (action==='body' && request.method==='POST') {
    const input = await readInput(request,8192);
    const result = await mailbox.body(input?.id,{includeAttachments:true});
    return result ? reply(result) : reply({error:'The message is no longer in this folder. Refresh the mailbox and try again.'},404);
   }
   if (action==='attachment' && request.method==='POST') {
    const input=await readInput(request,8192);
    const file=await mailbox.attachment(input?.id,input?.part,MAX_DOWNLOAD_BYTES);
    if (!file) return reply({error:'This attachment is no longer available. Refresh the mailbox.'},404);
    const ticket=randomUUID();
    const fileId=randomUUID();
    const cache=uploadsFactory(login.email);
    try {
     const chunks=await cache.saveFile(ticket,fileId,file.content);
     return reply({ticket,fileId,chunks,name:file.name,type:file.type});
    } catch(error) {
     try {await cache.clean(ticket);} catch {}
     throw error;
    }
   }
   if (action==='attachment-chunk' && request.method==='POST') {
    const input=await readInput(request,4096);
    const chunk=await uploadsFactory(login.email).readChunk(input?.ticket,input?.fileId,input?.index,MAX_DOWNLOAD_BYTES);
    return chunk ? reply({data:chunk.toString('base64')}) : reply({error:'Attachment download expired. Reopen the file.'},404);
   }
   if (action==='attachment-release' && request.method==='POST') {
    const input=await readInput(request,4096);
    await uploadsFactory(login.email).clean(input?.ticket);
    return reply({ok:true});
   }
   if (action==='send' && request.method==='POST') {
    const input=await readInput(request,REQUEST_LIMIT);
    const staged=stagedFiles(input?.stagedAttachments);
    if (staged.length && input.attachments?.length) throw new TypeError('Use one attachment upload method per message.');
    const uploaded=staged.length ? await uploadsFactory(login.email).resolve(input.id?.slice(4),staged) : [];
    const large=largeFileRefs(input?.largeFiles);
    const links=large.length ? await largeFileLinks(env,login.email).links(input.id?.slice(4),large) : [];
    let deskOpportunityId='',draft=null,followUps=null,followUpStore=null,reservation=null,guard=null,guarded=false;
    const draftId=typeof input.id==='string'?input.id.slice(4):'';
    const validDraftId=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(draftId);
    let marker=null,markerUnavailable=false,preferences=null;
    if (validDraftId) {
     try {preferences=preferencesFactory(login.email);marker=await preferences.proposalSendMarker(draftId);}
     catch {markerUnavailable=true;}
     if (input.savedDraft===true||env.PROPOSAL_FOLLOW_UPS_ENABLED==='true'||env.MAIL_INDEX_DATABASE_URL||marker) {
      try {
       draft=await preferences.loadDraft(draftId);
       deskOpportunityId=draft?.proposal?.opportunityId||(input.savedDraft===true?await preferences.deskOpportunity(draftId):'');
      } catch {
       if (marker||input.followUps?.enabled) return reply({error:'Could not verify the saved proposal. Try again.'},503);
       markerUnavailable=true;
      }
     }
    }
    if (validDraftId&&(marker||draft?.proposal||markerUnavailable)&&(env.MAIL_INDEX_DATABASE_URL||env.PROPOSAL_FOLLOW_UPS_ENABLED==='true')) {
     try {
      followUpStore=followUpStoreFactory(env);
      guard=originalSendGuard(followUpStore.db);
      const prior=await guard.find(login.email,draftId);
      if (prior) {
       if (prior.state==='sending') {
        try {if (await mailbox.sentCopyExists(prior.message_id)) await guard.sent(login.email,draftId);} catch {}
       }
       return reply({error:'This proposal was already sent or its send is awaiting confirmation. Check Sent before creating another draft.'},409);
      }
     } catch (error) {
      if (error.code==='42P01'&&env.PROPOSAL_FOLLOW_UPS_ENABLED!=='true'&&!marker) guard=null;
      else if (marker||draft?.proposal||input.followUps?.enabled) return reply({error:'Could not verify the proposal send history. No email was sent.'},503);
      else guard=null;
     }
    }
    if (marker&&!draft?.proposal) return reply({error:'This proposal was already sent or requires reconciliation. Check Sent before creating another draft.'},409);
    if (marker&&!guard) return reply({error:'Could not verify the proposal send history. No email was sent.'},503);
    const selection=input.followUps??draft?.followUps;
    if (selection?.enabled===true) {
     if (env.PROPOSAL_FOLLOW_UPS_ENABLED!=='true') return reply({error:'Proposal follow-ups are currently disabled.'},503);
     if (!draft?.proposal) throw new TypeError('Follow-ups require a verified Desk proposal draft.');
     if ((Array.isArray(input.references)&&input.references.length)||input.forwardedMessage||
         (Array.isArray(input.forwardedAttachments)&&input.forwardedAttachments.length)||
         draft.parent||draft.thread||draft.forwardedMessage||draft.forwardedAttachments?.length||/^(?:re|fw|fwd)\s*:/i.test(input.subject||'')) {
      throw new TypeError('Follow-ups require an original proposal email.');
     }
     const recipient=typeof input.to==='string'?input.to.trim().toLowerCase():'';
     if (recipient!==draft.proposal.gcEmail||input.cc?.trim()||input.bcc?.trim()) {
      throw new TypeError('Follow-ups require the original Desk GC as the only recipient.');
     }
     followUps=await followUpValidator(selection);
     const check=await followUpCheck({env,fetcher,proposal:draft.proposal});
     if (!check.authorized||!(check.status==='eligible'||check.reason==='awaiting_proposal_sent')) {
      return reply({error:'The Desk could not verify this GC and opportunity for follow-ups. Refresh the proposal and try again.'},409);
     }
     if (actor.email.toLowerCase()!==draft.proposal.requestedBy) {
      const senderCheck=await followUpCheck({env,fetcher,proposal:draft.proposal,requestedBy:actor.email});
      if (!senderCheck.authorized) return reply({error:'Estimating Desk access is required for follow-ups.'},403);
     }
     reservation={mailbox:login.email,draftId,proposal:draft.proposal,subject:input.subject,
      messageId:mailbox.messageIdFor(input.id),steps:followUps.steps,stageWasConfirmed:check.status==='eligible'};
    }
    if (draft?.proposal&&guard) {
     try {
      const messageId=mailbox.messageIdFor(input.id);
      await preferences.markProposalSend(draftId,messageId);
      guarded=await guard.acquire(login.email,draftId,messageId);
     }
     catch {return reply({error:'Could not protect this proposal send. No email was sent.'},503);}
     if (!guarded) return reply({error:'This proposal is already being sent. Check Sent before retrying.'},409);
    }
    if (reservation) {
     try {
      const reserved=await followUpStore.reserve(reservation);
      reservation.id=reserved.id;
     } catch (error) {
      if (guarded) await guard.release(login.email,draftId).catch(()=>{});
      return reply({error:error.status===409?error.message:'Could not reserve proposal follow-ups. No email was sent.'},error.status===409?409:503);
     }
    }
    let result;
    try {result=await mailbox.send(input,uploaded,links);}
    catch (error) {
     if ((error instanceof TypeError&&error.message==='Enter valid recipients, a subject, and a message.')||smtpOutcome(error).kind!=='uncertain') {
      if (reservation) await followUpStore.release({mailbox:login.email,draftId}).catch(()=>{});
      if (guarded) await guard.release(login.email,draftId).catch(()=>{});
     }
     throw error;
    }
    if (guarded) {
     if ((result.accepted||[]).length) await guard.sent(login.email,draftId).catch(()=>{});
     else if ((result.rejected||[]).length) {
      await guard.release(login.email,draftId).catch(()=>{});
     }
    }
    let followUpResult;
    if (reservation) {
     const accepted=(result.accepted||[]).some(value=>String(value).toLowerCase()===draft.proposal.gcEmail);
     const rejected=(result.rejected||[]).some(value=>String(value).toLowerCase()===draft.proposal.gcEmail);
     if (accepted&&result.messageId===reservation.messageId) {
      try {
       const enrolled=await followUpStore.enroll({...reservation,sentAt:result.sentAt||new Date().toISOString()});
       followUpResult={status:'enrolled',id:enrolled?.id||reservation.id};
      } catch {followUpResult={status:'failed',error:'The email was sent. Follow-up enrollment needs reconciliation.'};}
     } else {
      if (rejected&&!accepted) {
       await followUpStore.release({mailbox:login.email,draftId}).catch(()=>{});
       if (!result.accepted?.length) return reply({error:'SMTP rejected the original GC. The draft is still available.'},422);
      }
      followUpResult={status:'failed',error:'Follow-up enrollment was not confirmed. Check the proposal before retrying.'};
     }
    }
    // Never rejects: the email is already out, so a Desk problem is only reported.
    const intendedAccepted=!draft?.proposal||(result.accepted||[]).some(value=>String(value).toLowerCase()===draft.proposal.gcEmail);
    const deskMove=deskOpportunityId&&intendedAccepted?markProposalSent({email:actor.email,opportunityId:deskOpportunityId,env,fetcher})
     .catch(()=>({status:'failed',error:'The Estimating Desk did not confirm the move.'})):null;
    await admin.record(login.email,'send');
    let draftCleanupFailed=false;
    if (input.savedDraft===true) {
     try { await preferencesFactory(login.email).discard(input.id.slice(4)); }
     catch { draftCleanupFailed=true; }
    }
    if (!draftCleanupFailed && (staged.length || input.savedDraft===true)) {
     try { await uploadsFactory(login.email).clean(input.id.slice(4)); } catch { /* SMTP has already accepted the message. */ }
    }
    const desk=await deskMove;
    if (followUpResult?.status==='enrolled'&&(reservation.stageWasConfirmed||desk?.status==='moved')) {
     try {await followUpStore.confirmStage({mailbox:login.email,draftId,at:result.sentAt});}
     catch {console.warn('[Follow-ups] Could not record the verified Proposal Sent stage.');}
    }
    return reply({...result,draftCleanupFailed,...(desk?{desk}:{}),...(followUpResult?{followUps:followUpResult}:{})});
   }
   if (action==='update' && request.method==='POST') {
    const input=await readInput(request,4096);
    const result=await mailbox.update(input);
    // Signed-in mailbox only. Failures never change the reply (bounded to 2 s inside the helper).
    if (result?.ok===true) await removeIndexedAfterUpdate({env,email:login.email,input,store:archiveFactory({env})});
    return reply(result);
   }
   return reply({error:'Unknown mailbox action.'},404);
  } catch(error) {
   if (['mail','mail-inbox','mail-folders','mail-folder','mail-labels'].includes(action) && !(error?.authenticationFailed||error?.code==='EAUTH'||error?.serverResponseCode==='AUTHENTICATIONFAILED')) {
    const reference=randomBytes(6).toString('hex');
    const code=typeof error?.code==='string'&&/^[A-Z][A-Z0-9_]{0,31}$/.test(error.code)?error.code:
     error instanceof TypeError?'TypeError':error instanceof RangeError?'RangeError':'Error';
    console.warn('[IONOS] Mailbox refresh failed',{reference,stage:mailStage,code});
    return reply({error:action==='mail-labels'?'Mailbox labels are temporarily unavailable.':'The app could not refresh this mailbox view.',reference},502);
   }
   if (admin&&!(error instanceof TypeError)&&!error?.authenticationFailed&&error?.code!=='EAUTH') {
    await admin.record(session?.email||session?.highLevel?.email||'','error');
   }
   if (action?.startsWith('admin-')) return reply({error:error instanceof TypeError?error.message:'The admin console request failed. Try again.'},error instanceof TypeError?400:502);
   if (action?.startsWith('proposal-follow-up-')) return reply({
    error:error instanceof TypeError?error.message:'Proposal follow-ups are unavailable. Try again.',
   },error instanceof TypeError?400:503);
   if (['bid-qualified','bid-qualified-csv','bid-book','lead-create','lead-duplicates','bid-scan','bid-inspect'].includes(action)) return reply({
    error:'The Estimating Desk request could not complete. Check the server setup and try again.',
   },502);
   if (action==='bid-import-report') return reply({error:'Could not load the bid import report. Try again.'},502);
   if (action==='team') return reply({error:error instanceof TypeError?error.message:'The team directory could not update. Try again.'},error instanceof TypeError?400:502);
   if (action==='mail-older'&&error instanceof TypeError) return reply({error:error.message},400);
   if (action==='mail-older'&&!(error.authenticationFailed||error.code==='EAUTH'||error.serverResponseCode==='AUTHENTICATIONFAILED')) {
    return reply({error:'IONOS did not return older mail. Try again.'},503);
   }
   if (action==='contacts') return reply({
    error:error instanceof TypeError?'Invalid contact search.':'HighLevel contacts are temporarily unavailable.',
   },error instanceof TypeError?400:502);
   if (action?.startsWith('lead-file-')) {
    if (error instanceof TypeError) return reply({error:error.message},400);
    const failure=largeStorageFailure(error);
    console.warn('[Lead files] Link could not be created',{error:failure.name,status:failure.status});
    return reply({error:'Could not create the download link. Try again.'},502);
   }
   if (action?.startsWith('large-')) {
    if (error instanceof TypeError) return reply({error:error.message},400);
    const failure=largeStorageFailure(error);
    console.warn('[Large files] Storage request failed',{action,error:failure.name,status:failure.status});
    return reply({error:action==='large-download'?'Could not open the download link. '+failure.message.replace(/^Large file storage could not complete the upload \([^)]*\)\. /,''):failure.message},502);
   }
   if (action?.startsWith('attachment')||action==='draft-attachment-chunk') {
    return reply({error:error instanceof TypeError?error.message:'Could not load the attachment. Try again.'},error instanceof TypeError?400:502);
   }
   if (['preferences','draft','signature','upload'].includes(action)) {
    if (error instanceof TypeError) return reply({error:error.message},400);
    return reply({error:action==='upload'?'The file could not upload. Try attaching it again.':'Mailbox drafts or signatures could not sync. Try again.'},502);
   }
   if ((action==='mail-search'||action==='mail-index-search'||action==='itb-mailboxes')&&error instanceof TypeError) return reply({error:error.message},400);
   if (error instanceof TypeError) return reply({error:action==='send'?error.message:'Check your mailbox settings or message fields.'},400);
   if (error.authenticationFailed || error.code==='EAUTH' || error.serverResponseCode==='AUTHENTICATIONFAILED') {
    if (session?.highLevel) {
     console.warn('[IONOS] HighLevel session accepted; IMAP rejected the configured mailbox credential.');
     return reply({error:'HighLevel signed you in, but IONOS rejected the saved mailbox credential.',reason:'ghl_ionos_auth'},401);
    }
    if (action==='login') console.warn('[IONOS] Direct sign-in credentials rejected by the mail server.');
    return reply({error:mailboxSignInError},401);
   }
   if (action==='mail-search') return reply({error:'IONOS search could not connect. Recent matches are still available. Retry the mailbox search.'},503);
   return reply({error:action==='send'
    ? 'IONOS did not confirm delivery. Check Sent before retrying.'
    : 'IONOS could not complete the request. Try again.'},502);
  }
 };
}

export default createHostedHandler(process.env);

export const config = {
 rateLimit:{windowLimit:60,windowSize:60,aggregateBy:['ip','domain']},
};
