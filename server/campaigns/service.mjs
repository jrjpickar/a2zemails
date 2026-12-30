import {randomBytes,randomUUID} from 'node:crypto';
import nodemailer from 'nodemailer';
import {createIonosMailbox} from '../ionos.mjs';
import {assignTemplates,buildMessage,checkTemplate,renderTemplate,variables,wordCount} from './render.mjs';
import {checkRows,cleanMapping,detectMapping,MAX_CSV_BYTES,normalizeCompany,normalizeEmail,parseCsv,rejectsCsv} from './csv.mjs';
import {cleanRules,defaults,estimateCompletion,localTime,providerLimits,windowOpen} from './schedule.mjs';
import {audit,CampaignError,campaignDatabase,classifyReply,listReplies,pauseCampaigns,suppress,suppressedSql,time} from './store.mjs';
import {campaignIncident,lockMailbox,sentCounts} from './queue.mjs';
import {campaignPassword,mailboxConfig,refreshDomain,sendingEnabled,unsubscribeBase} from './worker.mjs';
import {checkDomain,domainFailure} from './dns-check.mjs';
import {attachmentList,attachmentFiles,parseCampaignAttachment,MAX_ATTACHMENT_BYTES,MAX_ATTACHMENT_COUNT} from './attachments.mjs';

// Every campaign request from the inbox lands here. Permission is decided from the signed-in person on the server:
// senior admins control settings, chosen managers work with the mailboxes a senior admin gave them, and an admin
// confirms recipient eligibility before a launch.
export const CAMPAIGN_REQUEST_LIMIT=MAX_CSV_BYTES*2+64000;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sharedNames=['info','office','admin','estimating','estimates','bids','accounting','billing','invoices','sales','contact','hello','support'];
const text=(value,limit,label,{required=false}={})=>{
 const result=typeof value==='string'?value.trim():'';
 if (required&&!result) throw new TypeError('Enter '+label+'.');
 if (result.length>limit||/[\u0000-\u001f\u007f\u2028\u2029]/.test(result)) throw new TypeError(label[0].toUpperCase()+label.slice(1)+' must be one line of up to '+limit+' characters.');
 return result;
};
const id=(value,label='campaign')=>{if (typeof value!=='string'||!uuid.test(value)) throw new TypeError('Choose a '+label+'.');return value.toLowerCase();};
const date=(value,label)=>{const at=typeof value==='string'?Date.parse(value):NaN;if (!Number.isFinite(at)) throw new TypeError('Enter a valid '+label+'.');return at;};
const ruleRow=row=>({daily_limit:row.daily_limit,hourly_limit:row.hourly_limit,days:row.days,start_minute:row.start_minute,end_minute:row.end_minute,timezone:row.timezone});
// Names the recipient list a person looked at, so a confirmation cannot apply to a different one.
const listKey=(pending,summary)=>pending+':'+(summary?.at||'');
const newToken=()=>randomBytes(24).toString('base64url');

const statsSql=`count(*)::int AS total,count(*) FILTER (WHERE r.state NOT IN ('skipped','cancelled'))::int AS eligible,
 count(*) FILTER (WHERE r.state='pending')::int AS pending,count(*) FILTER (WHERE r.state IN ('queued','claimed','sending'))::int AS queued,
 count(*) FILTER (WHERE r.state='accepted')::int AS accepted,count(*) FILTER (WHERE r.delivered_at IS NOT NULL)::int AS delivered,
 count(*) FILTER (WHERE r.state='failed')::int AS failed,count(*) FILTER (WHERE r.state IN ('uncertain','review'))::int AS unknown,
 count(*) FILTER (WHERE r.state='review')::int AS review,count(*) FILTER (WHERE r.state='skipped')::int AS skipped,count(*) FILTER (WHERE r.state='cancelled')::int AS cancelled,
 count(*) FILTER (WHERE r.bounce='hard')::int AS "hardBounces",count(*) FILTER (WHERE r.bounce='soft')::int AS "softBounces",
 count(*) FILTER (WHERE r.replied_at IS NOT NULL)::int AS replies,
 count(*) FILTER (WHERE EXISTS (SELECT 1 FROM a2z_private.campaign_replies p WHERE p.recipient_id=r.id AND p.classification IN ('bid_opportunity','interested','future_opportunity')))::int AS "positiveReplies",
 count(*) FILTER (WHERE EXISTS (SELECT 1 FROM a2z_private.campaign_replies p WHERE p.recipient_id=r.id AND p.classification='bid_opportunity'))::int AS "bidOpportunities",
 count(*) FILTER (WHERE r.unsubscribed_at IS NOT NULL)::int AS unsubscribes,count(*) FILTER (WHERE r.complained_at IS NOT NULL)::int AS complaints,
 count(*) FILTER (WHERE r.won_at IS NOT NULL)::int AS "jobsWon"`;
// null means "not measured", which is different from a measured zero.
function readStats(row,{scanned}) {
 const stats=Object.fromEntries(Object.entries(row).filter(([,value])=>typeof value==='number'));
 if (!scanned) for (const key of ['hardBounces','softBounces','replies','positiveReplies','bidOpportunities','complaints']) if (!stats[key]) stats[key]=null;
 // IONOS and the receiving server decide whether delivery reports exist at all.
 if (!stats.delivered) stats.delivered=null;
 if (!stats.jobsWon) stats.jobsWon=null;
 return stats;
}

export function createCampaignService(env,{pool,db,directory,makeMailbox=createIonosMailbox,transportFactory=nodemailer.createTransport,dnsCheck=checkDomain,now=Date.now}={}) {
 let connected=db;
 const database=()=>(connected||=campaignDatabase(env,pool));

 async function caller(actor) {
  const access=await directory.access(actor),role=access.role||'user',senior=role==='senior';
  const {rows:[manager]}=await database().query('SELECT mailboxes FROM a2z_private.campaign_managers WHERE email=$1',[actor]);
  // mailboxes null: every campaign mailbox.
  return {actor,role,senior,admin:senior||role==='admin',manage:senior||Boolean(manager),mailboxes:senior?null:manager?.mailboxes||[]};
 }
 const canUse=(who,mailbox)=>who.mailboxes===null||who.mailboxes.includes(mailbox);
 async function campaignFor(query,who,value,{lock=false}={}) {
  const {rows:[row]}=await query('SELECT * FROM a2z_private.campaigns WHERE id=$1'+(lock?' FOR UPDATE':''),[id(value)]);
  // Same answer for "not there" and "not yours".
  if (!row||!canUse(who,row.mailbox)) throw new CampaignError('That campaign was not found.',404);
  return row;
 }
 const draftOnly=row=>{if (row.status!=='draft') throw new CampaignError('This campaign already launched, so its setup is locked.',409);};
 async function boxFor(query,who,email) {
  const {rows:[box]}=await query('SELECT * FROM a2z_private.campaign_mailboxes WHERE email=$1',[email]);
  if (!box||!canUse(who,email)) throw new CampaignError('That mailbox is not approved for your campaigns.',403);
  if (!box.enabled) throw new CampaignError('Campaign sending is off for this mailbox. A senior admin can turn it on.',409);
  return box;
 }
 const settingsRow=async query=>(await query('SELECT * FROM a2z_private.campaign_settings WHERE id=1')).rows[0];
 const protectedBox=(email,role)=>role!=='user'||email===env.MCP_IONOS_EMAIL?.trim().toLowerCase()||sharedNames.includes(email.split('@')[0])||
  (env.CAMPAIGN_PROTECTED_MAILBOXES||'').split(',').map(value=>value.trim().toLowerCase()).includes(email);

 async function templateChoices(query,input,{activeOnly=true}={}) {
  if (!Array.isArray(input)||!input.length||input.length>50) throw new TypeError('Choose 1 to 50 templates.');
  const picks=input.map(item=>({id:id(item?.id,'template'),weight:item?.weight===undefined?1:item.weight}));
  if (picks.some(item=>!Number.isInteger(item.weight)||item.weight<1||item.weight>100)) throw new TypeError('Template weights must be whole numbers from 1 to 100.');
  if (new Set(picks.map(item=>item.id)).size!==picks.length) throw new TypeError('Choose each template once.');
  const {rows}=await query(`SELECT t.id,t.name,t.category,t.active,t.version,v.subject,v.body FROM a2z_private.campaign_templates t
   JOIN a2z_private.campaign_template_versions v ON v.template_id=t.id AND v.version=t.version WHERE t.id=ANY($1::uuid[])`,[picks.map(item=>item.id)]);
  return picks.map(pick=>{
   const found=rows.find(row=>row.id===pick.id);
   if (!found||(activeOnly&&!found.active)) throw new TypeError('A chosen template is no longer available.');
   return {...found,weight:pick.weight};
  });
 }

 async function capacity(query,box) {
  const at=now(),used=await sentCounts(query,'mailbox',box.email,box,at);
  return {sentToday:used.today,sentHour:used.hour,remainingToday:Math.max(0,box.daily_limit-used.today)};
 }
 async function estimateFor(query,campaign,box,count) {
  const {rows:[other]}=await query(`SELECT count(*)::int AS total FROM a2z_private.campaign_recipients r JOIN a2z_private.campaigns c ON c.id=r.campaign_id
   WHERE c.mailbox=$1 AND c.id<>$2 AND c.status IN ('running','scheduled') AND r.state='queued'`,[campaign.mailbox,campaign.id]);
  const {sentToday}=await capacity(query,box);
  return estimateCompletion({count,ahead:other.total,campaign,mailbox:box,now:now(),sentToday});
 }

 async function saveRecipients(query,campaign,contacts,{replace}) {
  if (replace) await query('DELETE FROM a2z_private.campaign_recipients WHERE campaign_id=$1',[campaign.id]);
  const {rows:[last]}=await query('SELECT COALESCE(max(position),0)::int AS at FROM a2z_private.campaign_recipients WHERE campaign_id=$1',[campaign.id]);
  const rows=contacts.map((contact,index)=>({...contact,id:randomUUID(),position:last.at+index+1,company_key:normalizeCompany(contact.company),unsubscribe_token:newToken()}));
  await query(`INSERT INTO a2z_private.campaign_recipients(id,campaign_id,position,email,first_name,last_name,company,company_key,phone,city,contact_type,source,permission,custom,eligibility,unsubscribe_token)
   SELECT id,$2,position,email,first_name,last_name,company,company_key,phone,city,contact_type,source,permission,custom,eligibility,unsubscribe_token FROM jsonb_to_recordset($1::jsonb)
   AS r(id uuid,position int,email text,first_name text,last_name text,company text,company_key text,phone text,city text,contact_type text,source text,permission text,custom jsonb,eligibility text,unsubscribe_token text)`,
  [JSON.stringify(rows),campaign.id]);
  // New people were never part of an earlier confirmation.
  await query('UPDATE a2z_private.campaigns SET eligibility=NULL,updated_at=$2 WHERE id=$1',[campaign.id,time(now())]);
 }
 async function suppressionLookup(query) {
  const {rows}=await query('SELECT kind,value,reason FROM a2z_private.campaign_suppressions');
  const list=new Map(rows.map(row=>[row.kind+':'+row.value,row.reason]));
  return (email,company)=>{
   const own=list.get('email:'+email);if (own) return own;
   const domain=list.get('domain:'+email.split('@')[1]);if (domain) return domain+' (domain)';
   const key=normalizeCompany(company),firm=key&&list.get('company:'+key);
   return firm?firm+' (company)':'';
  };
 }

 const operations={
  // ---- Everyone who may open the Campaigns tab ----
  async access(who) {
   return {ready:true,canManage:who.manage,admin:who.manage&&who.admin,senior:who.senior};
  },
  async overview(who) {
   const {query}=database(),settings=await settingsRow(query);
   const {rows:boxes}=await query('SELECT * FROM a2z_private.campaign_mailboxes WHERE ($1::text[] IS NULL OR email=ANY($1)) ORDER BY email',[who.mailboxes]);
   const {rows:scans}=await query('SELECT * FROM a2z_private.campaign_scans');
   const scanFor=email=>scans.find(row=>row.mailbox===email);
   const {rows}=await query(`SELECT c.*,${statsSql} FROM a2z_private.campaigns c LEFT JOIN a2z_private.campaign_recipients r ON r.campaign_id=c.id
    WHERE ($1::text[] IS NULL OR c.mailbox=ANY($1)) GROUP BY c.id ORDER BY c.created_at DESC LIMIT 200`,[who.mailboxes]);
   const {rows:byTemplate}=await query(`SELECT t.id,t.name,r.template_version AS version,${statsSql} FROM a2z_private.campaign_recipients r
    JOIN a2z_private.campaigns c ON c.id=r.campaign_id JOIN a2z_private.campaign_templates t ON t.id=r.template_id
    WHERE ($1::text[] IS NULL OR c.mailbox=ANY($1)) AND r.state<>'pending' GROUP BY t.id,t.name,r.template_version ORDER BY "bidOpportunities" DESC,replies DESC,accepted DESC LIMIT 100`,[who.mailboxes]);
   const {rows:byMailbox}=await query(`SELECT c.mailbox,${statsSql} FROM a2z_private.campaign_recipients r JOIN a2z_private.campaigns c ON c.id=r.campaign_id
    WHERE ($1::text[] IS NULL OR c.mailbox=ANY($1)) AND c.status<>'draft' GROUP BY c.mailbox`,[who.mailboxes]);
   const blank={hardBounces:null,softBounces:null,replies:null,positiveReplies:null,bidOpportunities:null,complaints:null,delivered:null,jobsWon:null,accepted:0,unsubscribes:0,failed:0};
   const mailboxes=await Promise.all(boxes.map(async box=>{
    const scan=scanFor(box.email),stats=byMailbox.find(row=>row.mailbox===box.email);
    return {email:box.email,enabled:box.enabled,...ruleRow(box),senderName:box.sender_name,replyTo:box.reply_to,...await capacity(query,box),windowOpen:windowOpen(box,now()),
     dns:box.dns,dnsCheckedAt:box.dns_checked_at,authFailures:box.auth_failures,rateFailures:box.rate_failures,cooldownUntil:box.cooldown_until,lastError:box.last_error,
     lastScan:scan?.scanned_at||null,scanError:scan?.error||'',stats:stats?readStats(stats,{scanned:Boolean(scan?.scanned_at)}):blank};
   }));
   const campaigns=[];
   for (const row of rows) {
    const box=boxes.find(item=>item.email===row.mailbox),scan=scanFor(row.mailbox);
    // LEFT JOIN gives an empty draft one blank row.
    const stats=readStats(row,{scanned:Boolean(scan?.scanned_at&&row.launched_at&&new Date(scan.scanned_at)>new Date(row.launched_at))});
    if (!row.import_summary&&row.status==='draft'&&row.pending===0) stats.total=stats.eligible=0;
    campaigns.push({id:row.id,name:row.name,mailbox:row.mailbox,status:row.status,mode:row.mode,startAt:row.start_at,expiresAt:row.expires_at,pauseReason:row.pause_reason,autoPaused:row.auto_paused,
     createdBy:row.created_by,launchedBy:row.launched_by,launchedAt:row.launched_at,finishedAt:row.finished_at,stats,
     estimate:box&&['running','scheduled'].includes(row.status)&&row.queued?await estimateFor(query,row,box,row.queued):null});
   }
   return {access:await operations.access(who),mailboxes,campaigns,templates:byTemplate.map(row=>({id:row.id,name:row.name,version:row.version,stats:readStats(row,{scanned:scans.some(scan=>scan.scanned_at)})})),
    settings:{pausedAll:settings.paused_all,pausedReason:settings.paused_reason,mailingAddress:settings.mailing_address,businessName:settings.business_name,workerSeenAt:settings.worker_seen_at,
     sendingEnabled:sendingEnabled(env),unsubscribeReady:Boolean(unsubscribeBase(env))},defaults};
  },
  async 'campaign'(who,input) {
   const {query}=database(),row=await campaignFor(query,who,input.id);
   const {rows:[counts]}=await query(`SELECT ${statsSql},count(*) FILTER (WHERE r.eligibility='unconfirmed')::int AS unconfirmed FROM a2z_private.campaign_recipients r WHERE r.campaign_id=$1`,[row.id]);
   const {rows:recipients}=await query(`SELECT r.id,r.email,r.first_name,r.last_name,r.company,r.city,r.eligibility,r.state,r.attempts,r.detail,r.bounce,r.sent_at,r.delivered_at,r.replied_at,r.unsubscribed_at,r.won_at,t.name AS template,r.template_version
    FROM a2z_private.campaign_recipients r LEFT JOIN a2z_private.campaign_templates t ON t.id=r.template_id WHERE r.campaign_id=$1 ORDER BY (r.state='review') DESC,r.position LIMIT 200`,[row.id]);
   const {rows:events}=await query('SELECT at,actor,action,detail FROM a2z_private.campaign_events WHERE campaign_id=$1 ORDER BY id DESC LIMIT 60',[row.id]);
   const {rows:templates}=await query(`SELECT t.id,t.name,r.template_version AS version,${statsSql} FROM a2z_private.campaign_recipients r JOIN a2z_private.campaign_templates t ON t.id=r.template_id
    WHERE r.campaign_id=$1 GROUP BY t.id,t.name,r.template_version ORDER BY t.name`,[row.id]);
   const {rows:[scan]}=await query('SELECT scanned_at FROM a2z_private.campaign_scans WHERE mailbox=$1',[row.mailbox]);
   const scanned=Boolean(scan?.scanned_at&&row.launched_at&&new Date(scan.scanned_at)>new Date(row.launched_at));
   const incident=await campaignIncident(query,row.id);
   return {listKey:listKey(counts.pending||0,row.import_summary),needsReview:row.status==='paused'&&(row.auto_paused||Boolean(incident.reason)),reviewReason:incident.reason,campaign:{id:row.id,name:row.name,mailbox:row.mailbox,status:row.status,mode:row.mode,startAt:row.start_at,expiresAt:row.expires_at,perInterval:row.per_interval,intervalMinutes:row.interval_minutes,
    ...ruleRow(row),rotation:row.rotation,templates:row.templates,attachments:await attachmentList(query,row.id),importSummary:row.import_summary,eligibility:row.eligibility,pauseReason:row.pause_reason,autoPaused:row.auto_paused},
    stats:readStats(counts,{scanned}),unconfirmed:counts.unconfirmed,recipients,events,templates:templates.map(item=>({id:item.id,name:item.name,version:item.version,stats:readStats(item,{scanned})})),
    replies:await listReplies(database(),{mailboxes:who.mailboxes,campaignId:row.id})};
  },

  // ---- Building a draft ----
  async save(who,input) {
   return database().tx(async query=>{
    const current=input.id?await campaignFor(query,who,input.id,{lock:true}):null;
    if (current) draftOnly(current);
    const name=text(input.name,120,'a campaign name',{required:true}),mailbox=normalizeEmail(input.mailbox),box=await boxFor(query,who,mailbox);
    const mode=['now','scheduled','drip'].includes(input.mode)?input.mode:'now';
    const rules=cleanRules(input.rules,current?ruleRow(current):ruleRow(box));
    const whole=(value,min,max,base,label)=>{const number=value??base;if (!Number.isInteger(number)||number<min||number>max) throw new TypeError(label+' must be a whole number from '+min+' to '+max+'.');return number;};
    const per=whole(input.perInterval,1,providerLimits.hourly,current?.per_interval??1,'Emails per interval'),every=whole(input.intervalMinutes,5,10080,current?.interval_minutes??30,'The interval in minutes');
    const rotation=['single','round_robin','random','weighted'].includes(input.rotation)?input.rotation:'single';
    const templates=input.templates?.length?(await templateChoices(query,input.templates)).map(item=>({id:item.id,weight:item.weight})):[];
    if (rotation==='single'&&templates.length>1) throw new TypeError('A single-template campaign uses one template.');
    const start=input.startAt&&mode!=='now'?date(input.startAt,'start time'):null,expires=input.expiresAt?date(input.expiresAt,'end date'):null;
    if (expires&&expires<=Math.max(now(),start||0)) throw new TypeError('The campaign end date must be after its start.');
    const values=[current?.id||randomUUID(),name,mailbox,mode,start&&time(start),expires&&time(expires),per,every,rules.daily_limit,rules.hourly_limit,rules.days,rules.start_minute,rules.end_minute,rules.timezone,rotation,JSON.stringify(templates),time(now())];
    if (current) await query(`UPDATE a2z_private.campaigns SET name=$2,mailbox=$3,mode=$4,start_at=$5,expires_at=$6,per_interval=$7,interval_minutes=$8,daily_limit=$9,hourly_limit=$10,days=$11,start_minute=$12,end_minute=$13,
     timezone=$14,rotation=$15,templates=$16::jsonb,updated_at=$17 WHERE id=$1`,values);
    else await query(`INSERT INTO a2z_private.campaigns(id,name,mailbox,mode,start_at,expires_at,per_interval,interval_minutes,daily_limit,hourly_limit,days,start_minute,end_minute,timezone,rotation,templates,created_at,updated_at,created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::jsonb,$17,$17,$18)`,[...values,who.actor]);
    await audit(query,{actor:who.actor,action:current?'edit':'create',mailbox,campaignId:values[0],detail:{name,mode},now:now()});
    return {id:values[0]};
   });
  },
  async 'attachment-add'(who,input) {
   const file=parseCampaignAttachment(input);
   return database().tx(async query=>{
    const campaign=await campaignFor(query,who,input.id,{lock:true});draftOnly(campaign);
    const files=await attachmentList(query,campaign.id);
    if (files.length>=MAX_ATTACHMENT_COUNT||files.reduce((sum,item)=>sum+item.size,0)+file.content.length>MAX_ATTACHMENT_BYTES)
     throw new TypeError('Attach up to 5 files totaling 3 MB.');
    const attachmentId=randomUUID();
    await query('INSERT INTO a2z_private.campaign_attachments(id,campaign_id,filename,content_type,content,size) VALUES ($1,$2,$3,$4,$5,$6)',
     [attachmentId,campaign.id,file.filename,file.contentType,file.content,file.content.length]);
    await audit(query,{actor:who.actor,action:'attachment-add',mailbox:campaign.mailbox,campaignId:campaign.id,detail:{filename:file.filename,size:file.content.length},now:now()});
    return {id:attachmentId};
   });
  },
  async 'attachment-remove'(who,input) {
   return database().tx(async query=>{
    const campaign=await campaignFor(query,who,input.id,{lock:true});draftOnly(campaign);
    const removed=await query('DELETE FROM a2z_private.campaign_attachments WHERE campaign_id=$1 AND id=$2 RETURNING filename',[campaign.id,id(input.attachment,'attachment')]);
    if (!removed.rowCount) throw new CampaignError('That attachment was not found.',404);
    await audit(query,{actor:who.actor,action:'attachment-remove',mailbox:campaign.mailbox,campaignId:campaign.id,detail:{filename:removed.rows[0].filename},now:now()});
    return {ok:true};
   });
  },
  async 'delete-draft'(who,input) {
   return database().tx(async query=>{
    const row=await campaignFor(query,who,input.id,{lock:true});draftOnly(row);
    await query('DELETE FROM a2z_private.campaigns WHERE id=$1',[row.id]);
    await audit(query,{actor:who.actor,action:'delete-draft',mailbox:row.mailbox,campaignId:row.id,detail:{name:row.name},now:now()});
    return {ok:true};
   });
  },
  async 'csv-inspect'(who,input) {
   const {headers,rows}=parseCsv(input.csv);
   return {headers,rows:rows.length,sample:rows.slice(0,3).map(row=>headers.map((_,index)=>String(row[index]??'').slice(0,120))),mapping:detectMapping(headers)};
  },
  async import(who,input) {
   const {headers,rows}=parseCsv(input.csv),mapping=cleanMapping(input.mapping,headers);
   return database().tx(async query=>{
    const campaign=await campaignFor(query,who,input.id,{lock:true});draftOnly(campaign);
    const {contacts,rejects,counts}=checkRows({headers,rows,mapping,suppressed:await suppressionLookup(query)});
    await saveRecipients(query,campaign,contacts,{replace:true});
    await query('DELETE FROM a2z_private.campaign_rejects WHERE campaign_id=$1',[campaign.id]);
    await query(`INSERT INTO a2z_private.campaign_rejects(campaign_id,row_number,email,reason,data) SELECT $2,row,email,reason,data FROM jsonb_to_recordset($1::jsonb) AS r(row int,email text,reason text,data jsonb)`,
     [JSON.stringify(rejects),campaign.id]);
    const summary={...counts,file:text(String(input.file||'').slice(0,120).replace(/[\u0000-\u001f\u007f]/g,''),120,'file name'),at:time(now())};
    await query('UPDATE a2z_private.campaigns SET import_summary=$2::jsonb WHERE id=$1',[campaign.id,JSON.stringify(summary)]);
    await audit(query,{actor:who.actor,action:'import',mailbox:campaign.mailbox,campaignId:campaign.id,detail:counts,now:now()});
    return {summary};
   });
  },
  // Contacts picked from the existing HighLevel lookup. They get the same checks as a CSV.
  async 'add-contacts'(who,input) {
   if (!Array.isArray(input.contacts)||!input.contacts.length||input.contacts.length>100) throw new TypeError('Choose 1 to 100 contacts.');
   return database().tx(async query=>{
    const campaign=await campaignFor(query,who,input.id,{lock:true});draftOnly(campaign);
    const {rows:have}=await query('SELECT email FROM a2z_private.campaign_recipients WHERE campaign_id=$1',[campaign.id]);
    const headers=['email','first_name','last_name','company','source'],words=item=>String(item?.name||'').trim().split(/\s+/);
    const {contacts,counts}=checkRows({headers,rows:input.contacts.map(item=>[item?.address,words(item)[0],words(item).slice(1).join(' '),item?.companyName,'HighLevel']),
     mapping:detectMapping(headers),suppressed:await suppressionLookup(query),existing:new Set(have.map(row=>row.email))});
    await saveRecipients(query,campaign,contacts,{replace:false});
    await audit(query,{actor:who.actor,action:'add-contacts',mailbox:campaign.mailbox,campaignId:campaign.id,detail:counts,now:now()});
    return {summary:counts};
   });
  },
  async 'rejected-csv'(who,input) {
   const {query}=database(),campaign=await campaignFor(query,who,input.id);
   const {rows}=await query('SELECT row_number AS row,email,reason,data FROM a2z_private.campaign_rejects WHERE campaign_id=$1 ORDER BY row_number',[campaign.id]);
   return {filename:'rejected-contacts.csv',csv:rejectsCsv(rows)};
  },
  async preview(who,input) {
   const {query}=database(),campaign=await campaignFor(query,who,input.id),box=await boxFor(query,who,campaign.mailbox);
   if (!campaign.templates.length) throw new TypeError('Choose at least one template.');
   const templates=await templateChoices(query,campaign.templates,{activeOnly:false});
   const {rows:contacts}=await query("SELECT email,first_name,last_name,company,city,contact_type,custom FROM a2z_private.campaign_recipients WHERE campaign_id=$1 AND state NOT IN ('skipped','cancelled') ORDER BY position LIMIT 5",[campaign.id]);
   const {rows:[counts]}=await query(`SELECT count(*) FILTER (WHERE r.state='pending' AND NOT ${suppressedSql})::int AS sendable,count(*) FILTER (WHERE r.state='pending' AND r.eligibility='unconfirmed')::int AS unconfirmed
    FROM a2z_private.campaign_recipients r WHERE r.campaign_id=$1`,[campaign.id]);
   const people=contacts.length?contacts:[{email:'sample@example.com',custom:{}}];
   const estimate=await estimateFor(query,campaign,box,counts.sendable);
   return {messages:templates.map((template,index)=>{const contact=people[index%people.length];return {template:template.name,weight:template.weight,to:contact.email,...renderTemplate(template,contact,box.sender_name)};}),
    ...counts,estimate,endsBeforeDone:Boolean(campaign.expires_at&&(!estimate||new Date(estimate)>new Date(campaign.expires_at)))};
  },
  async test(who,input) {
   if (input.confirm!==true) throw new TypeError('Confirm the test email first.');
   const to=normalizeEmail(input.to);
   if (!to||!(await directory.access(to)).allowed) throw new TypeError('Test emails go only to an active A2Z mailbox.');
   if (!sendingEnabled(env)) throw new CampaignError('Campaign sending is turned off on this deployment (CAMPAIGN_SENDING_ENABLED).',409);
   const {query,tx}=database(),campaign=await campaignFor(query,who,input.id);
   const box=await boxFor(query,who,campaign.mailbox),settings=await settingsRow(query);
   if (settings.paused_all) throw new CampaignError('All campaigns are paused.',409);
   if (!settings.mailing_address) throw new CampaignError('A senior admin must add the business mailing address first.',409);
   const choices=await templateChoices(query,campaign.templates,{activeOnly:false}),template=choices[Number.isInteger(input.template)?input.template:0]||choices[0];
   const {rows:[contact]}=await query('SELECT * FROM a2z_private.campaign_recipients WHERE campaign_id=$1 ORDER BY position LIMIT 1',[campaign.id]);
   const message=buildMessage({id:randomUUID(),mailbox:box.email,senderName:box.sender_name,replyTo:box.reply_to,to,rendered:renderTemplate(template,contact||{},box.sender_name),
    business:settings.business_name,address:settings.mailing_address,unsubscribeUrl:unsubscribeBase(env)+'/unsubscribe/test',attachments:await attachmentFiles(query,campaign.id),test:true});
   const password=await campaignPassword(env,directory,box.email);
   if (!password) throw new CampaignError('Save this mailbox password in Admin console > Team first.',409);
   await tx(async inner=>{
    await lockMailbox(inner,box.email);
    const used=await sentCounts(inner,'mailbox',box.email,box,now());
    if (used.hour>=box.hourly_limit||used.today>=box.daily_limit) throw new CampaignError('This mailbox reached its sending limit. Try again later.',429);
    await inner("INSERT INTO a2z_private.campaign_sends(mailbox,campaign_id,kind,at) VALUES ($1,NULL,'test',$2)",[box.email,time(now())]);
    await audit(inner,{actor:who.actor,action:'test-email',mailbox:box.email,campaignId:campaign.id,detail:{to,template:template.name},now:now()});
   });
   const transport=transportFactory(mailboxConfig(env,box.email,password).smtp);
   try {await transport.sendMail(message);}
   catch {throw new CampaignError('IONOS did not confirm the test email. Check the inbox before trying again.',502);}
   finally {transport.close?.();}
   return {ok:true,to};
  },

  // ---- Launch and control ----
  async confirm(who,input) {
   if (!who.admin) throw new CampaignError('An administrator must confirm that these recipients are eligible.',403);
   if (input.confirm!==true) throw new TypeError('Tick the eligibility confirmation first.');
   const basis=text(input.basis,300,'how these contacts were checked',{required:true});
   return database().tx(async query=>{
    const campaign=await campaignFor(query,who,input.id,{lock:true});draftOnly(campaign);
    const {rows:[count]}=await query("SELECT count(*)::int AS total FROM a2z_private.campaign_recipients WHERE campaign_id=$1 AND state='pending'",[campaign.id]);
    if (!count.total) throw new TypeError('Add recipients first.');
    if (input.listKey!==listKey(count.total,campaign.import_summary)) throw new CampaignError('The recipient list changed. Review it again before you confirm.',409);
    const eligibility={by:who.actor,at:time(now()),basis,recipients:count.total};
    await query('UPDATE a2z_private.campaigns SET eligibility=$2::jsonb WHERE id=$1',[campaign.id,JSON.stringify(eligibility)]);
    await audit(query,{actor:who.actor,action:'confirm-eligibility',mailbox:campaign.mailbox,campaignId:campaign.id,detail:eligibility,now:now()});
    return {eligibility};
   });
  },
  async launch(who,input) {
   if (input.confirm!==true) throw new TypeError('Confirm the launch first.');
   if (!sendingEnabled(env)) throw new CampaignError('Campaign sending is turned off on this deployment (CAMPAIGN_SENDING_ENABLED).',409);
   if (!unsubscribeBase(env)) throw new CampaignError('The unsubscribe link needs the site HTTPS address (URL or CAMPAIGN_PUBLIC_URL).',409);
   const before=await campaignFor(database().query,who,input.id);
   await boxFor(database().query,who,before.mailbox);
   if (!(await directory.access(before.mailbox)).allowed) throw new CampaignError('This mailbox is no longer active in Team access.',409);
   if (!await campaignPassword(env,directory,before.mailbox)) throw new CampaignError('Save this mailbox password in Admin console > Team first.',409);
   const broken=domainFailure(await refreshDomain(database(),before.mailbox,{dnsCheck,now:now()}));
   if (broken) throw new CampaignError('Fix the domain records before sending. '+broken,409);
   return database().tx(async query=>{
    const campaign=await campaignFor(query,who,input.id,{lock:true});draftOnly(campaign);
    const settings=await settingsRow(query),box=await boxFor(query,who,campaign.mailbox);
    if (settings.paused_all) throw new CampaignError('All campaigns are paused. A senior admin can resume them.',409);
    if (!settings.mailing_address) throw new CampaignError('A senior admin must add the business mailing address first.',409);
    if (!box.sender_name) throw new CampaignError('A senior admin must set the sender name for this mailbox.',409);
    if (!campaign.eligibility) throw new CampaignError('An administrator must confirm that these recipients are eligible.',409);
    const start=campaign.start_at?new Date(campaign.start_at).getTime():0;
    if (campaign.mode==='scheduled'&&start<=now()) throw new TypeError('Choose a start time in the future.');
    if (campaign.expires_at&&new Date(campaign.expires_at).getTime()<=now()) throw new TypeError('The campaign end date has passed.');
    const templates=await templateChoices(query,campaign.templates);
    for (const template of templates) checkTemplate(template);
    await query(`UPDATE a2z_private.campaign_recipients r SET state='skipped',detail='Suppressed before launch' WHERE r.campaign_id=$1 AND r.state='pending' AND ${suppressedSql}`,[campaign.id]);
    const {rows:people}=await query("SELECT id FROM a2z_private.campaign_recipients WHERE campaign_id=$1 AND state='pending' ORDER BY position FOR UPDATE",[campaign.id]);
    if (!people.length) throw new TypeError('No eligible recipients are left to send to.');
    if (input.recipients!==people.length) throw new CampaignError('The recipient count changed to '+people.length+'. Review it and launch again.',409);
    const picks=assignTemplates(people.length,templates,campaign.rotation);
    await query(`UPDATE a2z_private.campaign_recipients r SET template_id=a.template_id,template_version=a.version,state='queued' FROM jsonb_to_recordset($1::jsonb) AS a(id uuid,template_id uuid,version int) WHERE r.id=a.id AND r.state='pending'`,
     [JSON.stringify(people.map((person,index)=>({id:person.id,template_id:templates[picks[index]].id,version:templates[picks[index]].version})))]);
    const status=start>now()?'scheduled':'running';
    await query('UPDATE a2z_private.campaigns SET status=$2,launched_by=$3,launched_at=$4,updated_at=$4,reply_to=$5 WHERE id=$1',[campaign.id,status,who.actor,time(now()),box.reply_to]);
    await audit(query,{actor:who.actor,action:'launch',mailbox:campaign.mailbox,campaignId:campaign.id,detail:{status,recipients:people.length,templates:templates.map(item=>({id:item.id,version:item.version}))},now:now()});
    return {status,recipients:people.length};
   });
  },
  async pause(who,input) {
   const {query}=database(),campaign=await campaignFor(query,who,input.id);
   if (!await pauseCampaigns(query,{campaignId:campaign.id,reason:'Paused by '+who.actor,actor:who.actor,auto:false,now:now()})) throw new CampaignError('Only a running or scheduled campaign can be paused.',409);
   return {status:'paused'};
  },
  async resume(who,input) {
   return database().tx(async query=>{
    const campaign=await campaignFor(query,who,input.id,{lock:true});
    if (campaign.status!=='paused') throw new CampaignError('This campaign is not paused.',409);
    // An incident can also arrive while a person has the campaign paused.
    const incident=await campaignIncident(query,campaign.id),review=campaign.auto_paused||Boolean(incident.reason);
    if (review&&!who.admin) throw new CampaignError('A safety check stopped this campaign. An administrator must review it.'+(incident.reason?' '+incident.reason:''),403);
    if (review&&input.reviewed!==true) throw new TypeError('Confirm that you reviewed why this campaign paused.');
    const box=await boxFor(query,who,campaign.mailbox);
    const status=campaign.start_at&&new Date(campaign.start_at).getTime()>now()?'scheduled':'running';
    await query("UPDATE a2z_private.campaigns SET status=$2,auto_paused=false,pause_reason='',reviewed_bounces=CASE WHEN $6 THEN $3 ELSE reviewed_bounces END,reviewed_complaints=CASE WHEN $6 THEN $4 ELSE reviewed_complaints END,updated_at=$5 WHERE id=$1",[campaign.id,status,incident.bounces,incident.complaints,time(now()),review]);
    if (campaign.auto_paused) await query('UPDATE a2z_private.campaign_mailboxes SET auth_failures=0,rate_failures=0,cooldown_until=NULL,dns_checked_at=NULL,dns=NULL WHERE email=$1',[box.email]);
    await audit(query,{actor:who.actor,action:'resume',mailbox:campaign.mailbox,campaignId:campaign.id,detail:{after:campaign.pause_reason},now:now()});
    return {status};
   });
  },
  async cancel(who,input) {
   if (input.confirm!==true) throw new TypeError('Confirm the cancellation first.');
   return database().tx(async query=>{
    const campaign=await campaignFor(query,who,input.id,{lock:true});
    if (!['running','scheduled','paused'].includes(campaign.status)) throw new CampaignError('This campaign is not active.',409);
    await query("UPDATE a2z_private.campaigns SET status='cancelled',finished_at=$2,updated_at=$2 WHERE id=$1",[campaign.id,time(now())]);
    const stopped=await query("UPDATE a2z_private.campaign_recipients SET state='cancelled',detail='Campaign cancelled' WHERE campaign_id=$1 AND state='queued'",[campaign.id]);
    await audit(query,{actor:who.actor,action:'cancel',mailbox:campaign.mailbox,campaignId:campaign.id,detail:{stopped:stopped.rowCount},now:now()});
    return {status:'cancelled',stopped:stopped.rowCount};
   });
  },
  // A person settles a message whose outcome could not be proven. "resend" is the only way it can go out again.
  async resolve(who,input) {
   if (!['sent','resend','skip'].includes(input.decision)) throw new TypeError('Choose sent, resend or skip.');
   return database().tx(async query=>{
    const {rows:[row]}=await query('SELECT r.id,r.campaign_id FROM a2z_private.campaign_recipients r WHERE r.id=$1 AND r.state=\'review\' FOR UPDATE',[id(input.recipient,'recipient')]);
    if (!row) throw new CampaignError('That message no longer needs a decision.',409);
    const campaign=await campaignFor(query,who,row.campaign_id,{lock:true});
    if (input.decision==='resend'&&['cancelled','expired'].includes(campaign.status)) throw new CampaignError('This campaign has ended.',409);
    const state={sent:'accepted',resend:'queued',skip:'skipped'}[input.decision];
    await query("UPDATE a2z_private.campaign_recipients SET state=$2,sent_at=CASE WHEN $2='accepted' THEN uncertain_since ELSE sent_at END,next_attempt_at=NULL,detail=$3 WHERE id=$1",[row.id,state,'Decided by '+who.actor]);
    if (state==='queued'&&campaign.status==='completed') await query("UPDATE a2z_private.campaigns SET status='running',finished_at=NULL WHERE id=$1",[campaign.id]);
    await audit(query,{actor:who.actor,action:'resolve-'+input.decision,mailbox:campaign.mailbox,campaignId:campaign.id,recipientId:row.id,now:now()});
    return {state};
   });
  },

  // ---- Templates ----
  async templates() {
   const {rows}=await database().query(`SELECT t.id,t.category,t.name,t.active,t.version,t.seed_key IS NOT NULL AS library,v.subject,v.body FROM a2z_private.campaign_templates t
    JOIN a2z_private.campaign_template_versions v ON v.template_id=t.id AND v.version=t.version ORDER BY t.category,t.seed_key NULLS LAST,t.name`);
   return {templates:rows.map(row=>({...row,words:wordCount(row.body)})),variables};
  },
  async 'template-preview'(who,input) {
   const template=checkTemplate(input);
   return {filled:renderTemplate(template,{first_name:'Maria',company:'Harbor Builders',city:'Costa Mesa'},'Alex'),fallback:renderTemplate(template,{},'Alex'),words:wordCount(template.body)};
  },
  async 'template-save'(who,input) {
   if (input.id&&!who.admin) throw new CampaignError('Only an administrator can edit templates.',403);
   const template=checkTemplate(input),name=text(input.name,80,'a template name',{required:true}),category=text(input.category,60,'a category')||'Custom';
   return database().tx(async query=>{
    let template_id=randomUUID(),version=1;
    if (input.id) {
     const {rows:[row]}=await query('SELECT * FROM a2z_private.campaign_templates WHERE id=$1 FOR UPDATE',[id(input.id,'template')]);
     if (!row) throw new CampaignError('That template was not found.',404);
     template_id=row.id;version=row.version+1;
     await query('UPDATE a2z_private.campaign_templates SET name=$2,category=$3,version=$4,updated_by=$5,updated_at=$6 WHERE id=$1',[row.id,name,category,version,who.actor,time(now())]);
    } else await query('INSERT INTO a2z_private.campaign_templates(id,category,name,updated_by,updated_at) VALUES ($1,$2,$3,$4,$5)',[template_id,category,name,who.actor,time(now())]);
    await query('INSERT INTO a2z_private.campaign_template_versions(template_id,version,subject,body,created_by,created_at) VALUES ($1,$2,$3,$4,$5,$6)',[template_id,version,template.subject,template.body,who.actor,time(now())]);
    await audit(query,{actor:who.actor,action:'template-save',detail:{template:template_id,version,name},now:now()});
    return {id:template_id,version};
   });
  },
  async 'template-active'(who,input) {
   if (!who.admin) throw new CampaignError('Only an administrator can change templates.',403);
   const {query}=database(),result=await query('UPDATE a2z_private.campaign_templates SET active=$2,updated_by=$3,updated_at=$4 WHERE id=$1',[id(input.id,'template'),input.active===true,who.actor,time(now())]);
   if (!result.rowCount) throw new CampaignError('That template was not found.',404);
   await audit(query,{actor:who.actor,action:input.active===true?'template-enable':'template-disable',detail:{template:input.id},now:now()});
   return {ok:true};
  },
  async 'template-duplicate'(who,input) {
   if (!who.admin) throw new CampaignError('Only an administrator can duplicate templates.',403);
   const [source]=await templateChoices(database().query,[{id:input.id}],{activeOnly:false});
   return operations['template-save'](who,{name:(source.name+' (copy)').slice(0,80),category:source.category,subject:source.subject,body:source.body});
  },

  // ---- Suppression list, shared by every mailbox ----
  async suppressions(who,input) {
   const search=typeof input.search==='string'?input.search.trim().toLowerCase().slice(0,100):'';
   const {rows}=await database().query('SELECT kind,value,reason,note,created_by AS "createdBy",created_at AS "createdAt",count(*) OVER()::int AS total FROM a2z_private.campaign_suppressions WHERE $1=\'\' OR strpos(value,$1)>0 ORDER BY created_at DESC LIMIT 200',[search]);
   return {total:rows[0]?.total||0,items:rows.map(({total,...row})=>row)};
  },
  async 'suppress-add'(who,input) {
   const kind=['email','domain','company'].includes(input.kind)?input.kind:'email';
   const value=kind==='email'?normalizeEmail(input.value):kind==='company'?normalizeCompany(input.value):normalizeEmail('x@'+String(input.value||'').trim().replace(/^@/,'')).slice(2);
   if (!value) throw new TypeError('Enter a valid '+(kind==='email'?'email address':kind==='domain'?'domain, such as example.com':'company name')+'.');
   await database().tx(query=>suppress(query,{kind,value,reason:'manual',actor:who.actor,note:text(input.note,200,'note'),now:now()}));
   return {kind,value};
  },
  async 'suppress-remove'(who,input) {
   if (!who.admin) throw new CampaignError('Only an administrator can remove a suppression.',403);
   return database().tx(async query=>{
    const {rows:[row]}=await query('SELECT * FROM a2z_private.campaign_suppressions WHERE kind=$1 AND value=$2 FOR UPDATE',[String(input.kind),String(input.value)]);
    if (!row) throw new CampaignError('That entry is no longer on the list.',404);
    if (['unsubscribe','complaint'].includes(row.reason)) throw new CampaignError('This person asked not to be emailed, so the entry stays.',409);
    await query('DELETE FROM a2z_private.campaign_suppressions WHERE kind=$1 AND value=$2',[row.kind,row.value]);
    await audit(query,{actor:who.actor,action:'suppress-remove',detail:{kind:row.kind,value:row.value,reason:row.reason},now:now()});
    return {ok:true};
   });
  },

  // ---- Replies ----
  async replies(who,input) {return {replies:await listReplies(database(),{mailboxes:who.mailboxes,limit:input.limit===500?500:100})};},
  async classify(who,input) {
   return classifyReply(database(),{messageId:input.messageId,recipientId:input.recipientId?id(input.recipientId,'recipient'):null,classification:input.classification,actor:who.actor,mailboxes:who.mailboxes,now:now()});
  },
  async won(who,input) {
   const {rows:[row]}=await database().query(`UPDATE a2z_private.campaign_recipients r SET won_at=CASE WHEN $2 THEN COALESCE(won_at,$3) END FROM a2z_private.campaigns c
    WHERE c.id=r.campaign_id AND r.id=$1 AND ($4::text[] IS NULL OR c.mailbox=ANY($4)) RETURNING r.id,r.campaign_id,c.mailbox`,[id(input.recipient,'recipient'),input.won===true,time(now()),who.mailboxes]);
   if (!row) throw new CampaignError('That recipient was not found.',404);
   await audit(database().query,{actor:who.actor,action:input.won===true?'job-won':'job-won-cleared',mailbox:row.mailbox,campaignId:row.campaign_id,recipientId:row.id,now:now()});
   return {ok:true};
  },
 };

 // Senior admins only.
 const adminOperations={
  async 'admin-get'() {
   const {query}=database(),settings=await settingsRow(query),users=(await directory.list()).filter(user=>user.status==='active');
   const {rows:boxes}=await query('SELECT * FROM a2z_private.campaign_mailboxes'),{rows:managers}=await query('SELECT email,mailboxes,added_by AS "addedBy" FROM a2z_private.campaign_managers ORDER BY email');
   const {rows:events}=await query('SELECT at,actor,action,mailbox,detail FROM a2z_private.campaign_events ORDER BY id DESC LIMIT 100');
   return {settings:{pausedAll:settings.paused_all,businessName:settings.business_name,mailingAddress:settings.mailing_address,sendingEnabled:sendingEnabled(env),workerSeenAt:settings.worker_seen_at},
    limits:providerLimits,managers,events,users:users.map(user=>({email:user.email,name:user.name,role:user.role})),
    mailboxes:await Promise.all(users.map(async user=>{
     const box=boxes.find(row=>row.email===user.email);
     return {email:user.email,name:user.name,protected:protectedBox(user.email,user.role),hasPassword:Boolean(await campaignPassword(env,directory,user.email)),enabled:Boolean(box?.enabled),
      ...(box?ruleRow(box):defaults),senderName:box?.sender_name||'',replyTo:box?.reply_to||'',...(box?await capacity(query,box):{sentToday:0,sentHour:0,remainingToday:defaults.daily_limit}),
      dns:box?.dns||null,lastError:box?.last_error||''};
    }))};
  },
  async 'admin-settings'(who,input) {
   const business=text(input.businessName,100,'the business name',{required:true}),address=text(input.mailingAddress,200,'the business mailing address');
   if (address&&!/\d/.test(address)) throw new TypeError('Enter the full mailing address, with street or PO box number, city, state and ZIP.');
   await database().tx(async query=>{
    await query('UPDATE a2z_private.campaign_settings SET business_name=$1,mailing_address=$2,updated_by=$3,updated_at=$4 WHERE id=1',[business,address,who.actor,time(now())]);
    await audit(query,{actor:who.actor,action:'settings',detail:{business,address},now:now()});
   });
   return {ok:true};
  },
  async 'admin-mailbox'(who,input) {
   const email=normalizeEmail(input.email),access=email?await directory.access(email):{};
   if (!access.allowed) throw new TypeError('Choose an active mailbox from Team access.');
   return database().tx(async query=>{
    const {rows:[current]}=await query('SELECT * FROM a2z_private.campaign_mailboxes WHERE email=$1 FOR UPDATE',[email]);
    const enabled=input.enabled===undefined?Boolean(current?.enabled):input.enabled===true;
    if (enabled&&!current?.enabled) {
     if (!await campaignPassword(env,directory,email)) throw new TypeError('Save this mailbox password in Admin console > Team first.');
     if (protectedBox(email,access.role||'user')&&normalizeEmail(input.confirmEmail)!==email) throw new TypeError('This is a primary business mailbox. Type its full address to turn on campaign sending.');
    }
    const rules=cleanRules(input,current?ruleRow(current):defaults);
    const sender=input.senderName===undefined?current?.sender_name||'':text(input.senderName,80,'sender name');
    if (/[<>"@,;:\\]/.test(sender)) throw new TypeError('The sender name can have letters, numbers, spaces and simple punctuation only.');
    if (enabled&&!sender) throw new TypeError('Enter the sender name people will see.');
    const reply=input.replyTo===undefined?current?.reply_to||'':input.replyTo?normalizeEmail(input.replyTo):'';
    if (input.replyTo&&(!reply||!(await directory.access(reply)).allowed)) throw new TypeError('The reply-to address must be an active A2Z mailbox, so replies reach the inbox.');
    if (input.replyTo&&reply!==email&&!await campaignPassword(env,directory,reply)) throw new TypeError('Save the password for '+reply+' in Admin console > Team first. Unsubscribe replies are read there.');
    await query(`INSERT INTO a2z_private.campaign_mailboxes(email,enabled,daily_limit,hourly_limit,days,start_minute,end_minute,timezone,sender_name,reply_to,updated_by,updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (email) DO UPDATE SET enabled=excluded.enabled,daily_limit=excluded.daily_limit,hourly_limit=excluded.hourly_limit,days=excluded.days,
     start_minute=excluded.start_minute,end_minute=excluded.end_minute,timezone=excluded.timezone,sender_name=excluded.sender_name,reply_to=excluded.reply_to,updated_by=excluded.updated_by,updated_at=excluded.updated_at`,
    [email,enabled,rules.daily_limit,rules.hourly_limit,rules.days,rules.start_minute,rules.end_minute,rules.timezone,sender,reply===email?'':reply,who.actor,time(now())]);
    await audit(query,{actor:who.actor,action:enabled===Boolean(current?.enabled)?'mailbox-settings':enabled?'mailbox-enable':'mailbox-disable',mailbox:email,detail:{...rules,sender,reply},now:now()});
    return {ok:true,enabled};
   });
  },
  async 'admin-manager'(who,input) {
   const email=normalizeEmail(input.email);
   if (!email||(input.remove!==true&&!(await directory.access(email)).allowed)) throw new TypeError('Choose an active user from Team access.');
   const list=Array.isArray(input.mailboxes)?[...new Set(input.mailboxes.map(normalizeEmail).filter(Boolean))]:[];
   await database().tx(async query=>{
    if (input.remove===true) await query('DELETE FROM a2z_private.campaign_managers WHERE email=$1',[email]);
    else {
     if (!list.length) throw new TypeError('Choose at least one mailbox this person may send from.');
     for (const mailbox of list) if (!(await directory.access(mailbox)).allowed) throw new TypeError('Choose active mailboxes only.');
     await query('INSERT INTO a2z_private.campaign_managers(email,mailboxes,added_by) VALUES ($1,$2,$3) ON CONFLICT (email) DO UPDATE SET mailboxes=excluded.mailboxes,added_by=excluded.added_by',[email,list,who.actor]);
    }
    await audit(query,{actor:who.actor,action:input.remove===true?'manager-remove':'manager-set',detail:{email,mailboxes:list},now:now()});
   });
   return {ok:true};
  },
  async 'pause-all'(who,input) {
   const paused=input.paused===true;
   await database().tx(async query=>{
    await query('UPDATE a2z_private.campaign_settings SET paused_all=$1,paused_reason=$2,updated_by=$3,updated_at=$4 WHERE id=1',[paused,paused?'Paused by '+who.actor:'',who.actor,time(now())]);
    await audit(query,{actor:who.actor,action:paused?'pause-all':'resume-all',now:now()});
   });
   return {pausedAll:paused};
  },
 };

 return {
  async run(actor,input) {
   const op=typeof input?.op==='string'?input.op:'';
   try {
    const who=await caller(String(actor).toLowerCase());
    if (op==='access') return {status:200,body:await operations.access(who)};
    if (Object.hasOwn(adminOperations,op)) {
     if (!who.senior) throw new CampaignError('Only a senior admin can change campaign settings.',403);
     return {status:200,body:await adminOperations[op](who,input)};
    }
    if (!Object.hasOwn(operations,op)) throw new CampaignError('Unknown campaign action.',404);
    if (!who.manage) throw new CampaignError('A senior admin has not given you access to campaigns.',403);
    return {status:200,body:await operations[op](who,input)};
   } catch(error) {
    if (op==='access') return {status:200,body:{ready:false,canManage:false,admin:false,senior:false,reason:error?.code==='42P01'?'migration':'database'}};
    if (error instanceof CampaignError) return {status:error.status,body:{error:error.message}};
    if (error instanceof TypeError) return {status:400,body:{error:error.message}};
    if (error?.code==='42P01') return {status:503,body:{error:'Email campaigns are not set up yet. Apply db/006_email_campaigns.sql, db/007_campaign_templates.sql and db/008_campaign_attachments.sql.'}};
    console.warn('[Campaigns] Request failed',{op,code:error?.code||error?.name});
    return {status:502,body:{error:'The campaign request could not finish. Try again.'}};
   }
  },
 };
}
