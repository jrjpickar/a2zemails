import {indexDatabase} from '../intel/postgres-index-store.mjs';
import {cleanDeep} from '../text-sanitize.mjs';

// Shared database access and the small writes used by the API, the worker and the unsubscribe page.
export class CampaignError extends Error {
 constructor(message,status=400) {super(message);this.status=status;}
}

export function campaignDatabase(env,pool) {
 if (!pool&&!env.MAIL_INDEX_DATABASE_URL) throw new CampaignError('Email campaigns need the MAIL_INDEX_DATABASE_URL database.',503);
 const database=()=>pool||indexDatabase(env.MAIL_INDEX_DATABASE_URL);
 const query=(sql,params)=>database().query(sql,params);
 async function tx(work) {
  const client=await database().connect();
  try {
   await client.query('BEGIN');
   const result=await work((sql,params)=>client.query(sql,params));
   await client.query('COMMIT');
   return result;
  } catch(error) {
   await client.query('ROLLBACK').catch(()=>{});
   throw error;
  } finally {client.release();}
 }
 return {query,tx};
}

export const time=value=>new Date(value).toISOString();

export function audit(query,{actor='system',action,mailbox=null,campaignId=null,recipientId=null,detail={},now=Date.now()}) {
 return query(`INSERT INTO a2z_private.campaign_events(at,actor,action,mailbox,campaign_id,recipient_id,detail) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)`,
  [time(now),actor,action,mailbox,campaignId,recipientId,JSON.stringify(cleanDeep(detail))]);
}

// True for a recipient row aliased r. Checked on import, at launch and again right before SMTP.
export const suppressedSql=`EXISTS (SELECT 1 FROM a2z_private.campaign_suppressions s WHERE (s.kind='email' AND s.value=r.email)
 OR (s.kind='domain' AND s.value=split_part(r.email,'@',2)) OR (s.kind='company' AND r.company_key<>'' AND s.value=r.company_key))`;

// Adds to the shared list, then drops matching messages that have not started. Applies to every mailbox and campaign.
export async function suppress(query,{kind='email',value,reason,campaignId=null,actor='system',note='',now=Date.now()}) {
 await query(`INSERT INTO a2z_private.campaign_suppressions(kind,value,reason,campaign_id,note,created_by,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)
  ON CONFLICT (kind,value) DO UPDATE SET reason=excluded.reason,campaign_id=excluded.campaign_id
  WHERE excluded.reason IN ('unsubscribe','complaint') AND campaign_suppressions.reason NOT IN ('unsubscribe','complaint')`,[kind,value,reason,campaignId,note,actor,time(now)]);
 const match={email:'email=$1',domain:"split_part(email,'@',2)=$1",company:"company_key=$1 AND company_key<>''"}[kind];
 const dropped=await query(`UPDATE a2z_private.campaign_recipients SET state='skipped',detail=$2 WHERE state IN ('pending','queued') AND ${match}`,[value,'Suppressed: '+reason]);
 await audit(query,{actor,action:'suppress',campaignId,detail:{kind,value,reason,dropped:dropped.rowCount},now});
}

export async function pauseCampaigns(query,{mailbox=null,campaignId=null,reason,actor='system',auto=true,now=Date.now()}) {
 const {rows}=await query(`UPDATE a2z_private.campaigns SET status='paused',auto_paused=$4,pause_reason=$3,updated_at=$5
  WHERE status IN ('running','scheduled') AND ($1::text IS NULL OR mailbox=$1) AND ($2::uuid IS NULL OR id=$2) RETURNING id,mailbox`,[mailbox,campaignId,reason,auto,time(now)]);
 for (const row of rows) await audit(query,{actor,action:auto?'auto-pause':'pause',mailbox:row.mailbox,campaignId:row.id,detail:{reason},now});
 return rows.length;
}

export async function unsubscribe(db,token,{now=Date.now(),via='link'}={}) {
 if (!/^[A-Za-z0-9_-]{32,64}$/.test(token||'')) return null;
 return db.tx(async query=>{
  const {rows:[row]}=await query('SELECT id,email,campaign_id,unsubscribed_at FROM a2z_private.campaign_recipients WHERE unsubscribe_token=$1 FOR UPDATE',[token]);
  if (!row) return null;
  if (!row.unsubscribed_at) {
   await query('UPDATE a2z_private.campaign_recipients SET unsubscribed_at=$2 WHERE id=$1',[row.id,time(now)]);
   await audit(query,{actor:'recipient',action:'unsubscribe',campaignId:row.campaign_id,recipientId:row.id,detail:{via},now});
  }
  await suppress(query,{value:row.email,reason:'unsubscribe',campaignId:row.campaign_id,actor:'recipient',now});
  return {email:row.email};
 });
}

const classes=['bid_opportunity','interested','future_opportunity','not_interested','unsubscribe','out_of_office','invalid_contact','needs_review'];
// mailboxes: the ones this caller may see, or null for all.
export async function classifyReply(db,{messageId,recipientId=null,classification,actor,mailboxes=null,now=Date.now()}) {
 if (!classes.includes(classification)) throw new TypeError('Choose a reply type: '+classes.join(', ')+'.');
 if (typeof messageId!=='string'||!messageId||messageId.length>1000) throw new TypeError('Choose a campaign reply.');
 return db.tx(async query=>{
  const {rows}=await query(`UPDATE a2z_private.campaign_replies p SET classification=$2,classified_by=$3,classified_at=$4 FROM a2z_private.campaign_recipients r
   WHERE r.id=p.recipient_id AND (p.message_id=$1 OR p.inbox_id=$1) AND ($5::uuid IS NULL OR p.recipient_id=$5) AND ($6::text[] IS NULL OR p.mailbox=ANY($6) OR p.inbox_mailbox=ANY($6))
   RETURNING p.message_id,p.campaign_id,p.mailbox,r.id AS recipient_id,r.email`,[messageId,classification,actor,time(now),recipientId,mailboxes]);
  if (!rows.length) throw new CampaignError('That message is not a reply to one of your campaigns.',404);
  for (const row of rows) {
   await audit(query,{actor,action:'classify-reply',mailbox:row.mailbox,campaignId:row.campaign_id,recipientId:row.recipient_id,detail:{classification},now});
   if (classification==='unsubscribe') await query('UPDATE a2z_private.campaign_recipients SET unsubscribed_at=COALESCE(unsubscribed_at,$2) WHERE id=$1',[row.recipient_id,time(now)]);
   if (classification==='unsubscribe'||classification==='invalid_contact') {
    await suppress(query,{value:row.email,reason:classification==='unsubscribe'?'unsubscribe':'invalid',campaignId:row.campaign_id,actor,now});
   }
  }
  return {updated:rows.length,classification};
 });
}
export const replyClasses=classes;

export async function listReplies(db,{mailboxes=null,campaignId=null,classification=null,limit=100}) {
 const {rows}=await db.query(`SELECT p.message_id AS "messageId",p.inbox_id AS "inboxId",p.recipient_id AS "recipientId",p.campaign_id AS "campaignId",c.name AS campaign,p.mailbox,p.inbox_mailbox AS "inboxMailbox",
  p.sender,p.subject,p.excerpt,p.received_at AS "receivedAt",p.classification,p.classified_by AS "classifiedBy",r.company,r.email,r.won_at AS "wonAt"
  FROM a2z_private.campaign_replies p JOIN a2z_private.campaign_recipients r ON r.id=p.recipient_id JOIN a2z_private.campaigns c ON c.id=p.campaign_id
  WHERE ($1::text[] IS NULL OR p.mailbox=ANY($1) OR p.inbox_mailbox=ANY($1)) AND ($2::uuid IS NULL OR p.campaign_id=$2) AND ($3::text IS NULL OR p.classification=$3)
  ORDER BY p.received_at DESC LIMIT $4`,[mailboxes,campaignId,classification,limit]);
 return rows;
}
