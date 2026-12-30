import {attachmentFiles} from './attachments.mjs';
import {randomUUID} from 'node:crypto';
import {getStore} from '@netlify/blobs';
import nodemailer from 'nodemailer';
import {createIonosMailbox,ionosConfig} from '../ionos.mjs';
import {storedMailboxPassword} from '../mailbox-roles.mjs';
import {deliveryStore} from '../deliveries.mjs';
import {authFailed,withDeadline} from '../mailbox-jobs.mjs';
import {audit,campaignDatabase,pauseCampaigns,suppress,time} from './store.mjs';
import {advanceCampaigns,beginSending,checkCampaignHealth,claimNext,markAccepted,markFailed,markRetry,markUncertain,recoverLeases} from './queue.mjs';
import {applySignals,systemicFailure} from './signals.mjs';
import {buildMessage,renderTemplate} from './render.mjs';
import {checkDomain,domainFailure} from './dns-check.mjs';

const minute=60000,day=24*60*minute;
export const sendingEnabled=env=>env.CAMPAIGN_SENDING_ENABLED==='true';
export function unsubscribeBase(env) {
 try {const url=new URL(env.CAMPAIGN_PUBLIC_URL||env.URL);return url.protocol==='https:'?url.origin:'';} catch {return '';}
}

// The unsubscribe page writes this marker outside PostgreSQL when it cannot save a request.
export function unsubscribeAlarm({storeFactory=()=>getStore({name:'campaign-health',consistency:'strong'})}={}) {
 return {
  raise:()=>storeFactory().setJSON('unsubscribe-failed',{at:new Date().toISOString()}),
  read:()=>storeFactory().get('unsubscribe-failed',{type:'json'}),
  clear:()=>storeFactory().delete('unsubscribe-failed'),
 };
}

export async function campaignPassword(env,directory,email) {
 return await storedMailboxPassword(env,directory,email)||(env.MCP_IONOS_EMAIL?.trim().toLowerCase()===email&&env.MCP_IONOS_PASSWORD)||null;
}
export const mailboxConfig=(env,email,password)=>ionosConfig({...env,A2Z_MODE:'live',A2Z_ENABLE_LIVE:'true',IONOS_EMAIL:email,IONOS_PASSWORD:password});

// What an SMTP error means for this recipient. Without a server reply the outcome is unknown, except when the
// connection never opened.
export function smtpOutcome(error) {
 const code=Number(error?.responseCode)||null,text=String(error?.response||error?.message||'');
 if (authFailed(error)||code===535||code===534) return {kind:'auth',code,text};
 if (code&&/limit exceeded|rate limit|too many|quota exceeded|throttl|sending limit|try again later.*(?:rate|limit)/i.test(text)) return {kind:'rate',code,text};
 if (code>=500&&systemicFailure(text)) return {kind:'systemic',code,text};
 // IONOS refused A2Z as the sender. That is not the recipient's fault.
 if (code>=500&&error.command==='MAIL FROM') return {kind:'sender',code,text};
 if (code>=500) {
  const badAddress=/\b5\.1\.\d|user unknown|unknown user|no such (?:user|mailbox|recipient)|does not exist|invalid recipient|recipient (?:address )?rejected|mailbox (?:unavailable|not found)/i.test(text);
  return {kind:'permanent',code,text,badAddress:error.command==='RCPT TO'&&badAddress&&!/\b5\.7\.\d/.test(text)};
 }
 if (code>=400) return {kind:'transient',code,text};
 if (['ECONNREFUSED','ENOTFOUND','EDNS','EHOSTUNREACH','ENETUNREACH'].includes(error?.code)) return {kind:'transient',code:null,text};
 return {kind:'uncertain',code:null,text};
}

async function mailboxFault(db,email,column,text,{limit,reason,now}) {
 const field=column==='auth'?'auth_failures':'rate_failures';
 const {rows:[row]}=await db.query(`UPDATE a2z_private.campaign_mailboxes SET ${field}=${field}+1,last_error=$2,last_error_at=$3,
  cooldown_until=$3::timestamptz+LEAST(240,15*power(2,${field}))*interval '1 minute' WHERE email=$1 RETURNING ${field} AS failures`,[email,String(text).slice(0,240),time(now)]);
 await audit(db.query,{action:column==='auth'?'smtp-sign-in-failed':'provider-rate-limit',mailbox:email,detail:{failures:row?.failures},now});
 if (row?.failures>=limit) await pauseCampaigns(db.query,{mailbox:email,reason,now});
}

export async function scanMailbox(db,{email,mailbox,deliveries,now=Date.now()}) {
 const {rows:[state]}=await db.query('SELECT * FROM a2z_private.campaign_scans WHERE mailbox=$1',[email]);
 let cursor={uidValidity:state?.uid_validity||'',lastUid:Number(state?.last_uid||0)};
 for (let page=0;page<5;page++) {
  const found=await mailbox.campaignSignals({...cursor,since:time(now-30*day)});
  await applySignals(db,{mailbox:email,reports:found.reports,replies:found.replies,complaints:found.complaints,now});
  cursor={uidValidity:found.uidValidity,lastUid:found.lastUid};
  // Saved after the page is applied. A crash repeats a page, and repeats change nothing.
  await db.query(`INSERT INTO a2z_private.campaign_scans(mailbox,uid_validity,last_uid,scanned_at,error) VALUES ($1,$2,$3,$4,'')
   ON CONFLICT (mailbox) DO UPDATE SET uid_validity=excluded.uid_validity,last_uid=excluded.last_uid,scanned_at=excluded.scanned_at,error=''`,[email,cursor.uidValidity,cursor.lastUid,time(now)]);
  if (!found.more) break;
 }
 // Opening the inbox files success reports away before this scan can see them, so read the saved copies too.
 const saved=Object.entries(await deliveries.load(email).catch(()=>({})));
 if (saved.length) {
  const {rows}=await db.query(`SELECT r.id FROM a2z_private.campaign_recipients r JOIN a2z_private.campaigns c ON c.id=r.campaign_id
   WHERE c.mailbox=$1 AND r.state IN ('accepted','uncertain','review') AND r.delivered_at IS NULL AND r.bounce IS DISTINCT FROM 'hard' AND r.id=ANY($2::uuid[])`,
  [email,saved.map(([id])=>id.slice(4)).filter(id=>/^[0-9a-f-]{36}$/.test(id))]);
  const open=new Set(rows.map(row=>'out-'+row.id));
  await applySignals(db,{mailbox:email,now,reports:saved.filter(([id])=>open.has(id)).map(([id,entry])=>({id,date:entry.updatedAt,
   recipients:Object.entries(entry.recipients).map(([address,value])=>({address:address==='*'?'':address,action:value.action,status:value.status||'',detail:value.detail||''}))}))});
 }
}

// A matching Sent copy settles the outcome. Without one, a person decides after 30 minutes; nothing is resent here.
export async function reconcile(db,{email,mailbox,now=Date.now()}) {
 const {rows}=await db.query(`SELECT r.id,r.campaign_id,r.uncertain_since FROM a2z_private.campaign_recipients r JOIN a2z_private.campaigns c ON c.id=r.campaign_id
  WHERE c.mailbox=$1 AND r.state='uncertain' ORDER BY r.uncertain_since LIMIT 20`,[email]);
 for (const row of rows) {
  const found=await mailbox.sentCopyExists('<out-'+row.id+'@'+email.split('@')[1]+'>');
  const old=now-new Date(row.uncertain_since).getTime()>=30*minute;
  if (!found&&!old) continue;
  const changed=await db.query(`UPDATE a2z_private.campaign_recipients SET state=$2,sent_at=CASE WHEN $2='accepted' THEN uncertain_since ELSE sent_at END,detail=$3 WHERE id=$1 AND state='uncertain'`,
   [row.id,found?'accepted':'review',found?'Confirmed from the Sent folder':'No proof that this message was sent. Decide before sending again.']);
  if (changed.rowCount) await audit(db.query,{action:found?'outcome-confirmed':'needs-review',mailbox:email,campaignId:row.campaign_id,recipientId:row.id,now});
 }
}

export async function refreshDomain(db,email,{dnsCheck=checkDomain,now=Date.now(),maxAge=day}={}) {
 const {rows:[row]}=await db.query('SELECT dns,dns_checked_at FROM a2z_private.campaign_mailboxes WHERE email=$1',[email]);
 if (row?.dns&&now-new Date(row.dns_checked_at).getTime()<maxAge) return row.dns;
 const dns=await dnsCheck(email.split('@')[1]);
 await db.query('UPDATE a2z_private.campaign_mailboxes SET dns=$2::jsonb,dns_checked_at=$3 WHERE email=$1',[email,JSON.stringify(dns),time(now)]);
 return dns;
}

// Sends what is due on one mailbox. Every message goes through claim, last check, SMTP and one recorded result.
export async function sendDue(db,{email,mailbox,transport,base,owner=randomUUID(),stillAllowed=async()=>true,now=Date.now,max=50}) {
 let sent=0;
 for (let index=0;index<max;index++) {
  const claim=await claimNext(db,{mailbox:email,owner,now:now()});
  if (claim.none) return {sent,stopped:claim.none};
  const {recipient,campaign,box,settings,template,slot}=claim,item={recipient,campaign,owner};
  let message;
  try {
   message=buildMessage({id:recipient.id,mailbox:email,senderName:box.sender_name,replyTo:campaign.reply_to,to:recipient.email,rendered:renderTemplate(template,recipient,box.sender_name),
    business:settings.business_name,address:settings.mailing_address,unsubscribeUrl:base+'/unsubscribe/'+recipient.unsubscribe_token,attachments:await attachmentFiles(db.query,campaign.id)});
  } catch(error) {
   // A message that cannot be built is a setup problem. The recipient goes back through lease recovery.
   await pauseCampaigns(db.query,{campaignId:campaign.id,reason:'A message could not be built: '+error.message,now:now()});
   await beginSending(db,{...item,slot,now:now()});
   return {sent,stopped:'build-failed'};
  }
  if (!await stillAllowed()) {
   await pauseCampaigns(db.query,{mailbox:email,reason:'This mailbox is no longer active in Team access.',now:now()});
   await beginSending(db,{...item,slot,now:now()});
   return {sent,stopped:'access'};
  }
  if (!await beginSending(db,{...item,slot,now:now()})) continue;
  let result;
  try {result=await transport.sendMail({...message,dsn:{id:'out-'+recipient.id,return:'headers',notify:['success','failure','delay'],recipient:email}});}
  catch(error) {
   const {kind,code,text,badAddress}=smtpOutcome(error);
   if (kind==='uncertain') {await markUncertain(db,{...item,detail:'The connection ended without a clear answer.',now:now()});continue;}
   if (kind==='permanent') {
    await markFailed(db,{...item,code,detail:text,hardBounce:badAddress,now:now()});
    if (badAddress) await suppress(db.query,{value:recipient.email,reason:'bounce',campaignId:campaign.id,now:now()});
    await checkCampaignHealth(db,campaign.id,{now:now()});
    continue;
   }
   if (kind==='transient') {await markRetry(db,{...item,code,detail:text,now:now()});continue;}
   await markRetry(db,{...item,code,detail:text,counted:false,now:now()});
   if (kind==='sender') await pauseCampaigns(db.query,{mailbox:email,reason:'IONOS refused this mailbox as the sender: '+text.slice(0,160),now:now()});
   else if (kind==='systemic') await pauseCampaigns(db.query,{mailbox:email,reason:'A receiving server reported an SPF, DKIM or DMARC failure.',now:now()});
   else await mailboxFault(db,email,kind,text,{limit:3,now:now(),reason:kind==='auth'?'IONOS rejected the mailbox sign-in 3 times.':'IONOS reported its sending limit 3 times.'});
   return {sent,stopped:kind};
  }
  await markAccepted(db,{...item,response:result?.response,now:now()});
  sent++;
  await mailbox.saveCopy(message).catch(()=>false);
 }
 return {sent,stopped:'batch'};
}

// Opens one inbox for bounces, complaints and replies. Returns what is wrong, or '' when it was read to the end.
async function readInbox(db,env,email,{directory,makeMailbox,deliveries,now}) {
 const failed=async(detail,stop=false)=>{
  await db.query(`INSERT INTO a2z_private.campaign_scans(mailbox,attempted_at,error) VALUES ($1,$2,$3) ON CONFLICT (mailbox) DO UPDATE SET error=excluded.error`,[email,time(now()),detail]);
  return {email,detail,stop};
 };
 // Written first, so a mailbox that hangs goes to the back of the line next time.
 await db.query('INSERT INTO a2z_private.campaign_scans(mailbox,attempted_at) VALUES ($1,$2) ON CONFLICT (mailbox) DO UPDATE SET attempted_at=excluded.attempted_at',[email,time(now())]);
 if (!(await directory.access(email,now())).allowed) return failed('This mailbox is no longer active in Team access.',true);
 const password=await campaignPassword(env,directory,email);
 if (!password) return failed('No saved password for this mailbox. Save it in Admin console > Team.',true);
 const config=mailboxConfig(env,email,password),mailbox=makeMailbox(config);
 try {await scanMailbox(db,{email,mailbox,deliveries,now:now()});}
 catch(error) {
  const detail=authFailed(error)?'IONOS rejected the saved password.':'The Inbox could not be read.';
  if (authFailed(error)) await mailboxFault(db,email,'auth',detail,{limit:3,reason:'IONOS rejected the mailbox sign-in 3 times.',now:now()});
  return failed(detail);
 }
 return {email,detail:'',config,mailbox};
}

async function runMailbox(db,env,email,{read,replyBoxes,directory,transportFactory,dnsCheck,canSend,base,now}) {
 const stop=async reason=>{await pauseCampaigns(db.query,{mailbox:email,reason,now:now()});return {email,status:'paused',detail:reason};};
 await recoverLeases(db,{mailbox:email,now:now()});
 // Reply-to inboxes hold opt-outs too, so every one is read before anything goes out.
 const own=await read(email),others=[];
 for (const other of replyBoxes) others.push(await read(other));
 const unread=[own,...others].find(item=>item.detail);
 if (unread) {
  const reason=unread===own?own.detail:'Replies go to '+unread.email+'. '+unread.detail;
  if (unread.stop) return stop(reason);
  if (unread!==own) await db.query('UPDATE a2z_private.campaign_mailboxes SET last_error=$2,last_error_at=$3 WHERE email=$1',[email,reason,time(now())]);
  return {email,status:'failed',detail:reason};
 }
 const {config,mailbox}=own;
 try {await reconcile(db,{email,mailbox,now:now()});}
 catch {return {email,status:'failed',detail:'The Sent folder could not be checked.'};}
 // Every running campaign, not only those with new mail: an earlier run may have stopped right after saving an incident.
 const {rows:running}=await db.query("SELECT id FROM a2z_private.campaigns WHERE mailbox=$1 AND status='running'",[email]);
 let left=0;
 for (const {id} of running) if (!await checkCampaignHealth(db,id,{now:now()})) left++;
 if (!left||!canSend) return {email,status:'ok',sent:0,detail:left?'sending-off':'nothing-running'};
 const broken=domainFailure(await refreshDomain(db,email,{dnsCheck,now:now()}));
 if (broken) return stop('Domain check failed. '+broken);
 const transport=transportFactory(config.smtp);
 try {
  // Sign-in and connection problems show up here, before any recipient is marked as sending.
  try {await transport.verify();}
  catch(error) {
   if (!authFailed(error)&&error?.responseCode!==535) return {email,status:'failed',detail:'IONOS SMTP did not answer.'};
   await mailboxFault(db,email,'auth','IONOS rejected the SMTP sign-in.',{limit:3,reason:'IONOS rejected the mailbox sign-in 3 times.',now:now()});
   return {email,status:'failed',detail:'IONOS rejected the SMTP sign-in.'};
  }
  const result=await sendDue(db,{email,mailbox,transport,base,now,stillAllowed:async()=>(await directory.access(email,now())).allowed});
  return {email,status:'ok',...result};
 } finally {transport.close?.();}
}

export async function runCampaignWorker(env,{pool,directory,db=campaignDatabase(env,pool),makeMailbox=createIonosMailbox,transportFactory=nodemailer.createTransport,deliveries=deliveryStore(),
 alarm=unsubscribeAlarm(),dnsCheck=checkDomain,fetcher=fetch,now=Date.now,mailboxMs=180_000,jobBudget=600_000}) {
 const started=now(),base=unsubscribeBase(env);
 await db.query('UPDATE a2z_private.campaign_settings SET worker_seen_at=$1 WHERE id=1',[time(started)]);
 let canSend=sendingEnabled(env)&&Boolean(base);
 if (await alarm.read().catch(()=>null)) {
  await pauseCampaigns(db.query,{reason:'An unsubscribe request could not be saved. Check the database, then review before resuming.',now:now()});
  await alarm.clear().catch(()=>{});
 }
 await advanceCampaigns(db,{now:now()});
 const {rows:[running]}=await db.query("SELECT count(*)::int AS total FROM a2z_private.campaigns WHERE status='running'");
 if (canSend&&running.total) {
  // Nothing goes out unless the unsubscribe page works right now.
  let healthy=false;
  try {healthy=(await fetcher(base+'/unsubscribe/health',{signal:AbortSignal.timeout(8000)})).ok;} catch {}
  const {rows:[row]}=await db.query('UPDATE a2z_private.campaign_settings SET unsubscribe_failures=CASE WHEN $1 THEN 0 ELSE unsubscribe_failures+1 END WHERE id=1 RETURNING unsubscribe_failures AS failures',[healthy]);
  if (!healthy) canSend=false;
  if (row.failures>=2) await pauseCampaigns(db.query,{reason:'The unsubscribe page did not answer twice in a row.',now:now()});
 }
 // Campaigns from the last 90 days keep their inboxes watched. Mailboxes that waited longest go first.
 const {rows}=await db.query(`SELECT c.mailbox,array_remove(array_agg(DISTINCT c.reply_to),'') AS replies FROM a2z_private.campaigns c LEFT JOIN a2z_private.campaign_scans s ON s.mailbox=c.mailbox
  WHERE c.status IN ('running','paused') OR c.launched_at>$1 GROUP BY c.mailbox,s.attempted_at ORDER BY bool_or(c.status='running') DESC,s.attempted_at NULLS FIRST,c.mailbox`,[time(started-90*day)]);
 const results=[],seen=new Map();
 // Each inbox is read once a run. A second campaign mailbox that shares it reuses the answer.
 const read=email=>{if (!seen.has(email)) seen.set(email,readInbox(db,env,email,{directory,makeMailbox,deliveries,now}));return seen.get(email);};
 for (const {mailbox:email,replies} of rows) {
  if (now()-started>=jobBudget) {results.push({email,status:'deferred'});continue;}
  try {results.push(await withDeadline(()=>runMailbox(db,env,email,{read,replyBoxes:replies.filter(item=>item!==email),directory,transportFactory,dnsCheck,canSend,base,now}),mailboxMs));}
  catch(error) {results.push({email,status:'failed',detail:error?.code==='MAILBOX_TIMEOUT'?error.message:'The campaign run for this mailbox failed.'});}
 }
 await advanceCampaigns(db,{now:now()});
 console.info('[Campaigns]',JSON.stringify(results.map(({email,status,sent,stopped,detail})=>({email,status,sent,stopped,detail}))));
 return results;
}
