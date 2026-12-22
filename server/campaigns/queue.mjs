import {audit,pauseCampaigns,suppressedSql,time} from './store.mjs';
import {localTime,pacing,windowOpen} from './schedule.mjs';

// Database-backed send queue. The order is: claim (slot counted), beginSending (last checks), SMTP, then one
// finish call. A row leaves 'claimed' or 'sending' only through the worker that holds its lease, or through
// recoverLeases after that lease ends.
export const LEASE_MS=5*60000;
export const MAX_ATTEMPTS=5;
const minute=60000;

export async function sentCounts(query,column,value,rules,now) {
 // column is a fixed name from this module, never input.
 const {rows:[row]}=await query(`SELECT count(*) FILTER (WHERE at>$2::timestamptz-interval '1 hour')::int AS hour,
  count(*) FILTER (WHERE (at AT TIME ZONE $3)::date=$4::date)::int AS today FROM a2z_private.campaign_sends
  WHERE ${column==='mailbox'?'mailbox':'campaign_id'}=$1 AND at>$2::timestamptz-interval '26 hours'`,[value,time(now),rules.timezone,localTime(now,rules.timezone).day]);
 return row;
}
export const lockMailbox=(query,mailbox)=>query("SELECT pg_advisory_xact_lock(hashtext('a2z-campaign:'||$1))",[mailbox]);

export async function claimNext(db,{mailbox,owner,now=Date.now()}) {
 return db.tx(async query=>{
  // One claim at a time per mailbox, so two workers cannot both take the last slot under a limit.
  await lockMailbox(query,mailbox);
  const {rows:[settings]}=await query('SELECT * FROM a2z_private.campaign_settings WHERE id=1');
  const {rows:[box]}=await query('SELECT * FROM a2z_private.campaign_mailboxes WHERE email=$1',[mailbox]);
  if (!settings||settings.paused_all) return {none:'paused'};
  if (!box?.enabled) return {none:'mailbox-disabled'};
  if (box.cooldown_until&&new Date(box.cooldown_until).getTime()>now) return {none:'cooldown'};
  if (!windowOpen(box,now)) return {none:'window'};
  const used=await sentCounts(query,'mailbox',mailbox,box,now);
  if (used.hour>=box.hourly_limit||used.today>=box.daily_limit) return {none:'limit'};
  const {rows:campaigns}=await query("SELECT * FROM a2z_private.campaigns WHERE mailbox=$1 AND status='running' ORDER BY last_sent_at NULLS FIRST,created_at FOR UPDATE",[mailbox]);
  for (const campaign of campaigns) {
   if (!windowOpen(campaign,now)||(campaign.expires_at&&new Date(campaign.expires_at).getTime()<=now)) continue;
   const own=await sentCounts(query,'campaign',campaign.id,campaign,now);
   if (own.hour>=campaign.hourly_limit||own.today>=campaign.daily_limit) continue;
   const pace=pacing(campaign,box);
   const {rows:[recent]}=await query('SELECT count(*)::int AS total FROM a2z_private.campaign_sends WHERE campaign_id=$1 AND at>$2',[campaign.id,time(now-pace.minutes*minute)]);
   if (recent.total>=pace.count) continue;
   const {rows:[recipient]}=await query(`UPDATE a2z_private.campaign_recipients SET state='claimed',lease_owner=$2,lease_until=$3,attempts=attempts+1
    WHERE id=(SELECT id FROM a2z_private.campaign_recipients WHERE campaign_id=$1 AND state='queued' AND (next_attempt_at IS NULL OR next_attempt_at<=$4)
     ORDER BY position LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`,[campaign.id,owner,time(now+LEASE_MS),time(now)]);
   if (!recipient) continue;
   const {rows:[slot]}=await query('INSERT INTO a2z_private.campaign_sends(mailbox,campaign_id,recipient_id,at) VALUES ($1,$2,$3,$4) RETURNING id',[mailbox,campaign.id,recipient.id,time(now)]);
   await query('UPDATE a2z_private.campaigns SET last_sent_at=$2 WHERE id=$1',[campaign.id,time(now)]);
   const {rows:[template]}=await query('SELECT subject,body FROM a2z_private.campaign_template_versions WHERE template_id=$1 AND version=$2',[recipient.template_id,recipient.template_version]);
   return {settings,box,campaign,recipient,template,slot:slot.id};
  }
  return {none:'nothing-due'};
 });
}

// Last check before SMTP: campaign, mailbox, global pause and suppression, all in the statement that starts the send.
export async function beginSending(db,{recipient,campaign,owner,slot,now=Date.now()}) {
 return db.tx(async query=>{
  const started=await query(`UPDATE a2z_private.campaign_recipients r SET state='sending',lease_until=$3
   FROM a2z_private.campaigns c,a2z_private.campaign_mailboxes m,a2z_private.campaign_settings g
   WHERE r.id=$1 AND r.lease_owner=$2 AND r.state='claimed' AND c.id=r.campaign_id AND c.status='running' AND m.email=c.mailbox AND m.enabled
    AND g.id=1 AND NOT g.paused_all AND NOT ${suppressedSql}`,[recipient.id,owner,time(now+LEASE_MS)]);
  if (started.rowCount===1) return true;
  const {rows:[row]}=await query(`SELECT ${suppressedSql} AS suppressed FROM a2z_private.campaign_recipients r WHERE r.id=$1`,[recipient.id]);
  const back=await query(`UPDATE a2z_private.campaign_recipients r SET state=CASE WHEN $3 THEN 'skipped' WHEN c.status='cancelled' OR c.status='expired' THEN 'cancelled' ELSE 'queued' END,
   detail=CASE WHEN $3 THEN 'Suppressed before sending' ELSE r.detail END,attempts=GREATEST(r.attempts-1,0),lease_owner=NULL,lease_until=NULL
   FROM a2z_private.campaigns c WHERE c.id=r.campaign_id AND r.id=$1 AND r.lease_owner=$2 AND r.state='claimed'`,[recipient.id,owner,Boolean(row?.suppressed)]);
  // Nothing was sent, so the slot goes back.
  if (back.rowCount) await query('DELETE FROM a2z_private.campaign_sends WHERE id=$1',[slot]);
  return false;
 });
}

const finish=(db,sql,params)=>db.query(`UPDATE a2z_private.campaign_recipients SET lease_owner=NULL,lease_until=NULL,${sql} WHERE id=$1 AND lease_owner=$2 AND state='sending'`,params);

export async function markAccepted(db,{recipient,campaign,owner,response='',now=Date.now()}) {
 const done=await finish(db,"state='accepted',sent_at=$3,smtp_code=250,detail=$4",[recipient.id,owner,time(now),String(response).slice(0,240)]);
 if (done.rowCount) {
  await db.query("UPDATE a2z_private.campaign_mailboxes SET auth_failures=0,rate_failures=0,cooldown_until=NULL,last_error='' WHERE email=$1",[campaign.mailbox]);
  await audit(db.query,{action:'smtp-accepted',mailbox:campaign.mailbox,campaignId:campaign.id,recipientId:recipient.id,now});
 }
}

// counted:false keeps the attempt out of the retry limit (the provider refused the mailbox, not this recipient).
export async function markRetry(db,{recipient,campaign,owner,code=null,detail='',counted=true,random=Math.random,now=Date.now()}) {
 if (counted&&recipient.attempts>=MAX_ATTEMPTS) return markFailed(db,{recipient,campaign,owner,code,detail:'Gave up after '+MAX_ATTEMPTS+' tries. '+detail,now});
 const wait=Math.min(240,5*2**(recipient.attempts-1))*minute*(1+random()*0.2);
 await finish(db,"state='queued',next_attempt_at=$3,smtp_code=$4,detail=$5,attempts=GREATEST(attempts-$6::int,0)",
  [recipient.id,owner,time(now+wait),code,String(detail).slice(0,240),counted?0:1]);
 await audit(db.query,{action:'retry-later',mailbox:campaign.mailbox,campaignId:campaign.id,recipientId:recipient.id,detail:{code,attempt:recipient.attempts},now});
}

export async function markFailed(db,{recipient,campaign,owner,code=null,detail='',hardBounce=false,now=Date.now()}) {
 await finish(db,"state='failed',smtp_code=$3,detail=$4,bounce=CASE WHEN $5 THEN 'hard' ELSE bounce END,bounced_at=CASE WHEN $5 THEN $6::timestamptz ELSE bounced_at END",
  [recipient.id,owner,code,String(detail).slice(0,240),hardBounce,time(now)]);
 await audit(db.query,{action:'failed',mailbox:campaign.mailbox,campaignId:campaign.id,recipientId:recipient.id,detail:{code,hardBounce},now});
}

export async function markUncertain(db,{recipient,campaign,owner,detail='',now=Date.now()}) {
 await finish(db,"state='uncertain',uncertain_since=$3,detail=$4",[recipient.id,owner,time(now),String(detail).slice(0,240)]);
 await audit(db.query,{action:'outcome-unknown',mailbox:campaign.mailbox,campaignId:campaign.id,recipientId:recipient.id,now});
}

// After a crash or restart. 'claimed' never reached SMTP, so it is safe to queue again. 'sending' may have
// gone out, so it is checked against the mailbox first and never resent on its own.
export async function recoverLeases(db,{mailbox,now=Date.now()}) {
 const scope="campaign_id IN (SELECT id FROM a2z_private.campaigns WHERE mailbox=$1) AND lease_until<$2";
 const safe=await db.query(`UPDATE a2z_private.campaign_recipients r SET state=CASE WHEN c.status IN ('cancelled','expired') THEN 'cancelled' ELSE 'queued' END,
  attempts=GREATEST(r.attempts-1,0),lease_owner=NULL,lease_until=NULL FROM a2z_private.campaigns c WHERE c.id=r.campaign_id AND c.mailbox=$1 AND r.state='claimed' AND r.lease_until<$2`,[mailbox,time(now)]);
 const unknown=await db.query(`UPDATE a2z_private.campaign_recipients SET state='uncertain',uncertain_since=$2,lease_owner=NULL,lease_until=NULL,
  detail='The worker stopped while this message was being sent.' WHERE state='sending' AND ${scope}`,[mailbox,time(now)]);
 return {requeued:safe.rowCount,uncertain:unknown.rowCount};
}

// Thresholds come from the campaign's own results. After a person reviews and resumes, only new incidents count.
export async function campaignIncident(query,campaignId) {
 const {rows:[row]}=await query(`SELECT c.reviewed_bounces,c.reviewed_complaints,count(*) FILTER (WHERE r.state='accepted' OR r.bounce='hard')::int AS sent,
  count(*) FILTER (WHERE r.bounce='hard')::int AS bounces,count(*) FILTER (WHERE r.complained_at IS NOT NULL)::int AS complaints
  FROM a2z_private.campaigns c JOIN a2z_private.campaign_recipients r ON r.campaign_id=c.id WHERE c.id=$1 GROUP BY c.id`,[campaignId]);
 if (!row?.sent) return {reason:'',bounces:row?.bounces||0,complaints:row?.complaints||0};
 const share=(part)=>(100*part/row.sent).toFixed(1)+'%';
 const reason=row.complaints>row.reviewed_complaints&&(row.sent<1000||row.complaints/row.sent>=0.001)?'Spam complaint received ('+row.complaints+' of '+row.sent+' sent). Review before resuming.':
  row.bounces>row.reviewed_bounces&&row.bounces/row.sent>=0.02?'Hard bounces reached '+share(row.bounces)+' ('+row.bounces+' of '+row.sent+'). The limit is 2%.':'';
 return {reason,bounces:row.bounces,complaints:row.complaints};
}
export async function checkCampaignHealth(db,campaignId,{now=Date.now()}={}) {
 const {reason}=await campaignIncident(db.query,campaignId);
 if (reason) await pauseCampaigns(db.query,{campaignId,reason,now});
 return reason;
}

// Starts due campaigns, ends expired ones and closes finished ones.
export async function advanceCampaigns(db,{now=Date.now()}={}) {
 const at=time(now);
 const started=await db.query("UPDATE a2z_private.campaigns SET status='running',updated_at=$1 WHERE status='scheduled' AND (start_at IS NULL OR start_at<=$1) RETURNING id,mailbox",[at]);
 for (const row of started.rows) await audit(db.query,{action:'start',mailbox:row.mailbox,campaignId:row.id,now});
 const expired=await db.query("UPDATE a2z_private.campaigns SET status='expired',finished_at=$1,updated_at=$1 WHERE status IN ('running','scheduled','paused') AND expires_at<=$1 RETURNING id,mailbox",[at]);
 for (const row of expired.rows) {
  await db.query("UPDATE a2z_private.campaign_recipients SET state='cancelled',detail='Campaign expired' WHERE campaign_id=$1 AND state='queued'",[row.id]);
  await audit(db.query,{action:'expire',mailbox:row.mailbox,campaignId:row.id,now});
 }
 const done=await db.query(`UPDATE a2z_private.campaigns c SET status='completed',finished_at=$1,updated_at=$1 WHERE status='running' AND NOT EXISTS
  (SELECT 1 FROM a2z_private.campaign_recipients r WHERE r.campaign_id=c.id AND r.state IN ('queued','claimed','sending','uncertain')) RETURNING id,mailbox`,[at]);
 for (const row of done.rows) await audit(db.query,{action:'complete',mailbox:row.mailbox,campaignId:row.id,now});
}
