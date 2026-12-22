import {currentMessageText} from '../../src/model.mjs';
import {cleanDeep} from '../text-sanitize.mjs';
import {audit,pauseCampaigns,suppress,time} from './store.mjs';
import {checkCampaignHealth} from './queue.mjs';
import {normalizeEmail} from './csv.mjs';

// Bounces, complaints and replies read from the mailbox. Each one maps to a recipient by the out-<uuid> ID
// in the Message-ID of the campaign message. Applying the same signal twice changes nothing.
const sendId=/out-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;
export const recipientIds=text=>[...new Set([...String(text||'').matchAll(sendId)].map(match=>match[1].toLowerCase()))];
export const systemicFailure=text=>/\b(?:spf|dkim|dmarc)\b[\s\S]{0,80}\b(?:fail|failed|failure|reject|rejected|unaligned|did not pass|not pass)\b|\b(?:fail|failed|fails|reject|rejected|unauthenticated)\b[\s\S]{0,80}\b(?:spf|dkim|dmarc)\b/i.test(String(text||''));

// Strict on purpose: a match blocks the person for every mailbox. Anything less clear stays "needs review" for a person.
const oneWordOptOut=/^\W*(?:please\s+)?(?:unsubscribe|stop|remove|opt[ -]?out)(?:\s+(?:me|us))?(?:\s+please|\s+thanks|\s+thank you)?\W*$/i;
const optOutPhrase=/^\W*unsubscribe\b|\b(?:please|kindly)\s+unsubscribe\b|\bunsubscribe\s+(?:me|us)\b|\bremove\s+(?:me|us|my\s+(?:email|address|name))\b|\btake\s+(?:me|us|my\s+(?:email|address|name))\s+off\b|\bopt(?:ing)?[ -]out\b|\b(?:do not|don't|stop)\s+(?:email|emailing|contact|contacting|messaging)\s+(?:me|us)\b|\bstop\s+(?:sending\s+(?:me|us|these)|these\s+emails)\b|\bno longer (?:wish|want) to receive\b/i;
export function autoReply({headers='',subject=''}) {
 return /^auto-submitted:\s*(?!no\b)\S+/im.test(headers)||/^x-auto(?:reply|respond|-response-suppress)\b/im.test(headers)||/^precedence:\s*auto_reply/im.test(headers)||
  /^\s*(?:automatic reply|auto(?:matic)?[ -]?(?:reply|response)|out of (?:the )?office)\b/i.test(subject);
}
export function readReply({text='',...message}) {
 const lines=currentMessageText(String(text)).replace(/\n>[\s\S]*$/,'').replace(/\nOn .{5,200}wrote:[\s\S]*$/,'').trim();
 const own=lines.replace(/\s+/g,' '),automatic=autoReply(message);
 return {...message,excerpt:own.slice(0,500),automatic,classification:automatic?'out_of_office':(oneWordOptOut.test(lines.split('\n')[0])||optOutPhrase.test(own.slice(0,300)))?'unsubscribe':'needs_review'};
}
// ARF feedback reports from mailbox providers.
export const isComplaint=raw=>/report-type="?feedback-report/i.test(raw)&&/^Feedback-Type:\s*abuse/im.test(raw);

// $1: recipient IDs, $2: the mailbox that was read. It must be the campaign's mailbox or its reply-to mailbox.
const scope="c.id=r.campaign_id AND r.id=ANY($1::uuid[]) AND (c.mailbox=$2 OR c.reply_to=$2) AND r.state<>'pending'";
// A message with an unknown outcome that a person later skipped, stopped or queued again may still have arrived.
const provenSent="uncertain_since IS NOT NULL AND state IN ('uncertain','review','queued','skipped','cancelled')";
const updateFrom=`FROM a2z_private.campaigns c WHERE ${scope}`;
const selectFrom=`FROM a2z_private.campaign_recipients r JOIN a2z_private.campaigns c ON c.id=r.campaign_id WHERE ${scope}`;

// Data errors belong to one message. They are logged and skipped, so one odd email cannot hold up every later opt-out.
// Database faults still stop the scan, and the same page is read again next time.
async function each(db,items,mailbox,now,work) {
 for (const item of items) {
  try {await work(item);}
  catch(error) {
   if (!(error instanceof RangeError||error instanceof TypeError||/^22/.test(error?.code||''))) throw error;
   await audit(db.query,{action:'message-unreadable',mailbox,detail:{inboxId:item.inboxId||''},now});
  }
 }
}

export async function applySignals(db,{mailbox,now=Date.now(),...found}) {
 const {reports=[],replies=[],complaints=[]}=cleanDeep(found);
 await each(db,reports,mailbox,now,async report=>{
  const [id]=recipientIds(report.id);
  if (!id) return;
  let campaign='';
  await db.tx(async query=>{
   const {rows:[row]}=await query(`SELECT r.*,c.mailbox ${selectFrom} FOR UPDATE OF r`,[[id],mailbox]);
   const entry=row&&(report.recipients.find(item=>item.address===row.email)||report.recipients.find(item=>!item.address)||(report.recipients.length===1?report.recipients[0]:null));
   if (!entry) return;
   const at=time(report.date||now),full=/^5\.2\.2/.test(entry.status),policy=/^5\.7\./.test(entry.status);
   const bounce=entry.action==='failed'?(full||/^4/.test(entry.status)?'soft':'hard'):entry.action==='delayed'?'soft':null;
   // A report proves the message left, so an unknown outcome is settled as accepted.
   await query(`UPDATE a2z_private.campaign_recipients SET state='accepted',next_attempt_at=NULL,sent_at=COALESCE(sent_at,uncertain_since) WHERE id=$1 AND ${provenSent}`,[id]);
   if (entry.action==='delivered'&&!row.delivered_at) {
    await query('UPDATE a2z_private.campaign_recipients SET delivered_at=$2 WHERE id=$1',[id,at]);
    await audit(query,{action:'delivered',mailbox,campaignId:row.campaign_id,recipientId:id,now});
   }
   if (bounce&&row.bounce!=='hard'&&row.bounce!==bounce) {
    await query('UPDATE a2z_private.campaign_recipients SET bounce=$2,bounced_at=$3,detail=$4 WHERE id=$1',[id,bounce,at,(entry.status+' '+entry.detail).trim().slice(0,240)]);
    await audit(query,{action:bounce+'-bounce',mailbox,campaignId:row.campaign_id,recipientId:id,detail:{status:entry.status},now});
    // A policy block is about the sender, so the address itself stays usable.
    if (bounce==='hard'&&!policy) await suppress(query,{value:row.email,reason:'bounce',campaignId:row.campaign_id,now});
    // Same transaction as the bounce, so a crash cannot record one without the other.
    if (systemicFailure(entry.detail)) await pauseCampaigns(query,{mailbox:row.mailbox,reason:'A receiving server reported an SPF, DKIM or DMARC failure.',now});
   }
   campaign=row.campaign_id;
  });
  if (campaign) await checkCampaignHealth(db,campaign,{now});
 });
 await each(db,complaints,mailbox,now,async complaint=>{const campaigns=await db.tx(async query=>{
  const {rows}=await query(`UPDATE a2z_private.campaign_recipients r SET complained_at=$3 ${updateFrom} AND r.complained_at IS NULL RETURNING r.id,r.email,r.campaign_id`,[complaint.ids,mailbox,time(complaint.date||now)]);
  for (const row of rows) {
   await audit(query,{action:'complaint',mailbox,campaignId:row.campaign_id,recipientId:row.id,now});
   await suppress(query,{value:row.email,reason:'complaint',campaignId:row.campaign_id,now});
  }
  return new Set(rows.map(row=>row.campaign_id));
 });
 for (const id of campaigns) await checkCampaignHealth(db,id,{now});
 });
 await each(db,replies,mailbox,now,reply=>db.tx(async query=>{
  const {rows}=await query(`INSERT INTO a2z_private.campaign_replies(message_id,recipient_id,campaign_id,mailbox,inbox_mailbox,inbox_id,sender,subject,excerpt,received_at,classification,classified_by,classified_at)
   SELECT $3,r.id,c.id,c.mailbox,$2,$4,$5,$6,$7,$8::timestamptz,$9,CASE WHEN $9='needs_review' THEN NULL ELSE 'rules' END,CASE WHEN $9='needs_review' THEN NULL ELSE $10::timestamptz END
   ${selectFrom}
   ON CONFLICT DO NOTHING RETURNING recipient_id,campaign_id`,[reply.ids,mailbox,reply.messageId||reply.inboxId,reply.inboxId,reply.sender.slice(0,254),reply.subject.slice(0,300),reply.excerpt,time(reply.date||now),reply.classification,time(now)]);
  for (const row of rows) {
   const {rows:[recipient]}=await query(`UPDATE a2z_private.campaign_recipients SET state=CASE WHEN ${provenSent} THEN 'accepted' ELSE state END,
    sent_at=COALESCE(sent_at,uncertain_since),replied_at=CASE WHEN $2 THEN replied_at ELSE COALESCE(replied_at,$3) END,
    unsubscribed_at=CASE WHEN $4 THEN COALESCE(unsubscribed_at,$3) ELSE unsubscribed_at END WHERE id=$1 RETURNING email`,[row.recipient_id,reply.automatic,time(reply.date||now),reply.classification==='unsubscribe']);
   await audit(query,{action:'reply',mailbox,campaignId:row.campaign_id,recipientId:row.recipient_id,detail:{classification:reply.classification},now});
   if (!reply.automatic) await query("UPDATE a2z_private.campaign_recipients SET state='skipped',detail='Replied to another campaign message' WHERE email=$1 AND state='queued'",[recipient.email]);
   if (reply.classification==='unsubscribe') {
    await suppress(query,{value:recipient.email,reason:'unsubscribe',campaignId:row.campaign_id,actor:'recipient',now});
    // The From address can be forged. A colleague at the same domain is blocked too, but an administrator can undo that.
    const sender=normalizeEmail(reply.sender);
    if (sender&&sender!==recipient.email&&sender.split('@')[1]===recipient.email.split('@')[1]) {
     await suppress(query,{value:sender,reason:'manual',campaignId:row.campaign_id,note:'Sent an unsubscribe reply for '+recipient.email,now});
    }
   }
  }
 }));
}
