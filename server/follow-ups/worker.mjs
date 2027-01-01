import {randomUUID} from 'node:crypto';
import {createFollowUpStore} from './store.mjs';
import {followUpDate} from '../../src/follow-up-schedule.mjs';
import {createIonosMailbox} from '../ionos.mjs';
import {campaignPassword,mailboxConfig,smtpOutcome} from '../campaigns/worker.mjs';
import {checkFollowUpStage} from '../bid-import.mjs';
import {withDeadline} from '../mailbox-jobs.mjs';
import {deliveryStore} from '../deliveries.mjs';
import {suppress} from '../campaigns/store.mjs';

const f='a2z_private.proposal_follow_ups',s='a2z_private.proposal_follow_up_steps',e='a2z_private.proposal_follow_up_events';
const minute=60000,iso=n=>new Date(n).toISOString();
const log=(q,id,action,detail='',sid=null)=>q('INSERT INTO '+e+'(follow_up_id,step_id,action,detail,actor) VALUES ($1,$2,$3,$4,\'system\')',[id,sid,action,String(detail).slice(0,500)]);
const enabled=env=>env.PROPOSAL_FOLLOW_UPS_ENABLED==='true';

// A parent row lock serializes changes, claims and completion for the entire proposal.
async function claim(db,now) {
 return db.tx(async q=>{
  const {rows:[row]}=await q(`SELECT f.id FROM ${f} f JOIN ${s} s ON s.follow_up_id=f.id
   WHERE f.status='active' AND
    ((s.state='pending' AND s.due_at<=$1 AND (s.lease_until IS NULL OR s.lease_until<=$1)) OR
     (s.state='claimed' AND s.lease_until<=$1) OR
     (s.state IN ('sending','uncertain') AND s.lease_until<=$1))
    AND NOT EXISTS (SELECT 1 FROM ${s} prior WHERE prior.follow_up_id=f.id AND prior.position<s.position AND prior.state<>'sent')
   ORDER BY s.due_at NULLS LAST,f.created_at FOR UPDATE OF f SKIP LOCKED LIMIT 1`,[iso(now)]);
  if (!row) return null;
  const {rows:[item]}=await q(`SELECT * FROM ${s} WHERE follow_up_id=$1
   AND ((state='pending' AND due_at<=$2 AND (lease_until IS NULL OR lease_until<=$2)) OR
    (state IN ('claimed','sending','uncertain') AND lease_until<=$2))
   ORDER BY position LIMIT 1 FOR UPDATE`,[row.id,iso(now)]);
  if (!item) return null;
  const token=randomUUID(),state=['sending','uncertain'].includes(item.state)?'uncertain':'claimed';
  await q('UPDATE '+s+' SET state=$2,claim_token=$3,lease_until=$4 WHERE id=$1',[item.id,state,token,iso(now+5*minute)]);
  const {rows:[parent]}=await q('SELECT * FROM '+f+' WHERE id=$1',[row.id]);
  return {parent,step:{...item,state,claim_token:token}};
 });
}
async function changeClaim(db,claim,action,{now,detail='',delay=30*minute,sentAt=now}={}) {
 const {parent,step}=claim;
 return db.tx(async q=>{
  const {rows:[p]}=await q('SELECT * FROM '+f+' WHERE id=$1 FOR UPDATE',[parent.id]);
  const {rows:[current]}=await q('SELECT * FROM '+s+' WHERE id=$1 FOR UPDATE',[step.id]);
  if (!p||!current||p.status!=='active'||current.claim_token!==step.claim_token) return false;
  if (action==='begin') {
   if (current.state!=='claimed'||new Date(current.lease_until).getTime()<=now) return false;
   const {rows:[suppressed]}=await q(`SELECT 1 FROM a2z_private.campaign_suppressions WHERE
    (kind='email' AND value=$1) OR (kind='domain' AND value=split_part($1,'@',2)) LIMIT 1`,[p.gc_email]);
   if (suppressed) {
    const reason='The recipient is on the suppression list.';
    await q("UPDATE "+s+" SET state='skipped',claim_token=NULL,lease_until=NULL,detail=$2 WHERE follow_up_id=$1 AND state IN ('pending','claimed')",[p.id,reason]);
    await q("UPDATE "+f+" SET status='stopped',reason=$2,updated_at=now() WHERE id=$1",[p.id,reason]);
    await log(q,p.id,'stop',reason,step.id);return false;
   }
   await q('UPDATE '+f+' SET stage_confirmed_at=COALESCE(stage_confirmed_at,$2) WHERE id=$1',[p.id,iso(now)]);
   await q("UPDATE "+s+" SET state='sending',attempts=attempts+1,lease_until=$2 WHERE id=$1",[step.id,iso(now+5*minute)]);
   await log(q,p.id,'sending','',step.id);return true;
  }
  if (action==='sent') {
   if (!['sending','uncertain'].includes(current.state)) return false;
   await q("UPDATE "+s+" SET state='sent',sent_at=$2,claim_token=NULL,lease_until=NULL,detail=$3,accepted_via=$4 WHERE id=$1",[step.id,iso(sentAt),detail,detail==='Sent copy found.'?'sent-copy':'smtp']);
   await log(q,p.id,'sent',detail,step.id);
   const {rows:[next]}=await q("SELECT * FROM "+s+" WHERE follow_up_id=$1 AND position>$2 AND state='pending' ORDER BY position LIMIT 1",[p.id,current.position]);
   if (next) {
    const earliest=followUpDate(sentAt,1,next.send_time);
    await q('UPDATE '+s+' SET due_at=GREATEST(due_at,$2::timestamptz) WHERE id=$1',[next.id,earliest]);
   } else await q("UPDATE "+f+" SET status='completed',updated_at=now() WHERE id=$1",[p.id]);
   return true;
  }
  if (action==='stop'||action==='fail') {
   await q("UPDATE "+s+" SET state=CASE WHEN id=$2 AND $3='fail' THEN 'failed' ELSE 'skipped' END,detail=$4,claim_token=NULL,lease_until=NULL WHERE follow_up_id=$1 AND state IN ('pending','claimed','sending','uncertain')",[p.id,step.id,action,detail]);
   await q("UPDATE "+f+" SET status='stopped',reason=$2,updated_at=now() WHERE id=$1",[p.id,detail]);
   await log(q,p.id,action,detail,step.id);return true;
  }
  if (action==='uncertain') {
   await q("UPDATE "+s+" SET state='uncertain',claim_token=NULL,lease_until=$2,detail=$3 WHERE id=$1",[step.id,iso(now+delay),detail]);
  } else if (action==='retry'||action==='hold') {
   if (!['claimed','sending'].includes(current.state)) return false;
   await q("UPDATE "+s+" SET state='pending',claim_token=NULL,lease_until=$2,detail=$3 WHERE id=$1",[step.id,iso(now+delay),detail]);
  } else throw new TypeError('Invalid claim action.');
  await log(q,p.id,action,detail,step.id);return true;
 });
}

async function recoverReservations(db,{env,directory,makeMailbox,now,deadline,max=20}) {
 const {rows}=await db.query("SELECT * FROM "+f+" WHERE status='reserved' AND created_at<$1 AND updated_at<$2 ORDER BY updated_at LIMIT $3",[iso(now()-2*minute),iso(now()-30*minute),max]);
 for (const p of rows) {
  if (performance.now()>=deadline) break;
  // Reserve rows are never resent. Only a positive Sent copy can establish acceptance.
  try {
   const remaining=()=>Math.max(1,Math.min(10000,deadline-performance.now()));
   const access=await withDeadline(()=>directory.access(p.mailbox),remaining());
   const password=access.allowed&&await withDeadline(()=>campaignPassword(env,directory,p.mailbox),remaining());
   if (password) {
    const box=makeMailbox(mailboxConfig(env,p.mailbox,password));
    const copy=await withDeadline(()=>box.sentCopyInfo(p.original_message_id),Math.max(1,Math.min(45000,deadline-performance.now())));
    if (copy&&Number.isFinite(Date.parse(copy.sentAt))) {
     await recoverEnrollment(p,copy.sentAt);continue;
    }
   }
  } catch {}
  await db.query("UPDATE "+f+" SET updated_at=now() WHERE id=$1 AND status='reserved'",[p.id]);
 }
 async function recoverEnrollment(p,originalSentAt) {
  await db.tx(async q=>{
   const {rows:[locked]}=await q("SELECT * FROM "+f+" WHERE id=$1 AND status='reserved' FOR UPDATE",[p.id]);
   if (!locked) return;
   const sentAt=iso(originalSentAt);
   const {rows:steps}=await q('SELECT * FROM '+s+' WHERE follow_up_id=$1',[p.id]);
   for (const step of steps) await q('UPDATE '+s+' SET due_at=$2 WHERE id=$1',[step.id,followUpDate(sentAt,step.business_days,step.send_time)]);
   await q("UPDATE "+f+" SET status='active',reason='',original_sent_at=$2,updated_at=now() WHERE id=$1",[p.id,sentAt]);
   await log(q,p.id,'original-reconciled','Sent copy found.');
  });
 }
}

export async function runFollowUpWorker(env,{pool,directory,store,makeMailbox=createIonosMailbox,stageCheck=checkFollowUpStage,deliveries=deliveryStore(),fetcher=fetch,now=Date.now,max=25,jobBudget=480000}={}) {
 if (!enabled(env)) return {sent:0,disabled:true};
 store||=createFollowUpStore(env,pool);
 const db=store.db,start=now();let sent=0,held=0,stopped=0;
 const deadline=performance.now()+jobBudget;
 await recoverReservations(db,{env,directory,makeMailbox,now,deadline});
 for (let i=0;i<max&&now()-start<jobBudget&&performance.now()<deadline;i++) {
  const item=await claim(db,now());
  if (!item) break;
  const {parent:p,step:st}=item;
  const update=(action,detail='',delay,sentAt)=>changeClaim(db,item,action,{now:now(),detail,delay,sentAt});
  try {
   const access=await directory.access(p.mailbox);
   const password=access.allowed&&await campaignPassword(env,directory,p.mailbox);
   if (!password) {
    if (st.state==='uncertain') {await update('uncertain','Mailbox access needs review.');held++;}
    else {await update('hold','The original mailbox is no longer available.');held++;}
    continue;
   }
   const box=makeMailbox(mailboxConfig(env,p.mailbox,password));
   if (st.state==='uncertain') {
    const copy=await withDeadline(()=>box.sentCopyInfo(st.message_id),45000);
    if (copy&&Number.isFinite(Date.parse(copy.sentAt))) {await update('sent','Sent copy found.',undefined,Date.parse(copy.sentAt));sent++;}
    else {await update('uncertain','SMTP outcome is unknown. Review Sent before retrying.');held++;}
    continue;
   }
   let stage=await withDeadline(()=>stageCheck({env,fetcher,proposal:p.proposal}),15000);
   let stageChecked=performance.now();
   if (stage.status==='stop'||(stage.reason==='awaiting_proposal_sent'&&p.stage_confirmed_at)) {
    await update('stop',stage.reason||'The opportunity is no longer eligible.');stopped++;continue;
   }
   if (stage.status!=='eligible'||!stage.authorized) {await update('hold',stage.reason||'Opportunity eligibility could not be verified.');held++;continue;}
   const {rows:past}=await db.query("SELECT message_id FROM "+s+" WHERE follow_up_id=$1 AND state='sent' ORDER BY position",[p.id]);
   const messageIds=[p.original_message_id,...past.map(x=>x.message_id)];
   const reports=await withDeadline(()=>deliveries.load(p.mailbox),10000);
   const actions=messageIds.flatMap(id=>{
    const key=id.match(/out-[0-9a-f-]{36}/i)?.[0]?.toLowerCase(),recipients=reports[key]?.recipients||{};
    return [recipients[p.gc_email]?.action,recipients['*']?.action];
   });
   if (actions.includes('failed')) {await update('stop','The recipient address bounced.');stopped++;continue;}
   if (actions.includes('delayed')) {await update('hold','Delivery is delayed.');held++;continue;}
   const activity=await withDeadline(()=>box.threadActivity({messageIds,mailbox:p.mailbox,gcEmail:p.gc_email,since:p.original_sent_at,subject:p.subject}),45000);
   const threadChecked=performance.now();
   if (activity?.status==='stop') {
    if (['complaint','unsubscribe'].includes(activity.signal)) {
     await db.tx(q=>suppress(q,{value:p.gc_email,reason:activity.signal,actor:'recipient',note:'Proposal follow-up signal.'}));
    }
    await update('stop',activity.reason||'A reply was found in the proposal thread.');stopped++;continue;
   }
   if (activity?.status==='hold') {await update('hold',activity.reason||'The proposal thread needs review.');held++;continue;}
   if (activity?.status!=='clear') throw new Error('Unknown thread status.');
   if (performance.now()-stageChecked>30000) {
    stage=await withDeadline(()=>stageCheck({env,fetcher,proposal:p.proposal}),15000);
    stageChecked=performance.now();
    if (stage?.status!=='eligible'||!stage.authorized) {await update('hold','Opportunity eligibility needs review.');held++;continue;}
   }
   const freshAccess=await withDeadline(()=>directory.access(p.mailbox),5000);
   if (!freshAccess.allowed||performance.now()-threadChecked>15000||performance.now()-stageChecked>30000) {
    await update('hold','Mailbox or opportunity verification expired.');held++;continue;
   }
   if (!await update('begin')) continue;
   if (performance.now()-threadChecked>15000||performance.now()-stageChecked>30000) {
    await update('hold','Verification expired before sending.');held++;continue;
   }
   try {
    const outgoing='out-'+st.id;
    const result=await box.send({id:outgoing,to:p.gc_email,subject:(/^re:/i.test(p.subject)?p.subject:'Re: '+p.subject).slice(0,500),
     body:st.body,references:[p.original_message_id,...past.map(x=>x.message_id)]});
    const accepted=result.accepted?.some(a=>String(a?.address||a).toLowerCase()===p.gc_email);
    const rejected=result.rejected?.some(a=>String(a?.address||a).toLowerCase()===p.gc_email);
    if (rejected&&!accepted) {await update('fail','The SMTP server rejected the recipient.');stopped++;continue;}
    if (!accepted||String(result.messageId||'').toLowerCase()!==st.message_id.toLowerCase()) {
     await update('uncertain','SMTP acceptance or message ID could not be verified.');held++;continue;
    }
    await update('sent','SMTP accepted.',undefined,Number.isFinite(Date.parse(result.sentAt))?Date.parse(result.sentAt):now());sent++;
   } catch(error) {
    const outcome=smtpOutcome(error);
    if (outcome.kind==='uncertain') {await update('uncertain','SMTP outcome is unknown.');held++;}
    else if (['transient','rate','auth'].includes(outcome.kind)&&(Number(st.attempts)||0)<2) {
     await update('retry','SMTP temporarily unavailable.',(Number(st.attempts)||0)===0?15*minute:60*minute);held++;
    } else {await update('fail','SMTP rejected or could not send the message.');stopped++;}
   }
  } catch {
   // A failure before SMTP cannot authorize sending. If the state advanced, retain uncertainty.
   const {rows:[current]}=await db.query('SELECT state FROM '+s+' WHERE id=$1',[st.id]);
   if (current?.state==='sending'||current?.state==='uncertain') await update('uncertain','The send outcome could not be verified.');
   else await update('hold','The mailbox or opportunity could not be verified.');
   held++;
  }
 }
 return {sent,held,stopped};
}
