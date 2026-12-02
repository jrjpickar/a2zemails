import {createHash} from 'node:crypto';
import postgres from 'postgres';

// Every query this app sends to the shared A2Z `core` database (role app_inbox).
// Contract: a2z-storage/docs/APP_CONTRACT.md. Each query function takes `sql` first.
// USE_CORE_STORAGE=true turns the core paths on. Any other value keeps the GHL-only behavior.

export const coreEnabled=env=>env?.USE_CORE_STORAGE==='true';

const clients=new Map();
const missingUrl=()=>{throw new Error('CORE_DB_URL is not set');};

// Returns null when the flag is off. The client is created lazily and does not connect until the first query.
export function coreSql(env) {
 if (!coreEnabled(env)) return null;
 const url=env.CORE_DB_URL?.trim();
 if (!url) return missingUrl;
 if (!clients.has(url)) {
  try {
   clients.set(url,postgres(url,{max:1,prepare:false,idle_timeout:20,connect_timeout:10,connection:{application_name:'a2z-inbox'}}));
  } catch {
   // A malformed URL fails the core features only, not the whole function at startup.
   return ()=>{throw new Error('CORE_DB_URL is invalid');};
  }
 }
 return clients.get(url);
}

const likePattern=value=>'%'+String(value).replace(/[\\%_]/g,'\\$&')+'%';
// jsonb rejects NUL and lone surrogates; cut by code point so a pair is never split.
const clean=value=>typeof value==='string'?value.replace(/\u0000/g,'').toWellFormed():'';
const cut=(value,max)=>{const text=clean(value);const chars=Array.from(text);return chars.length>max?chars.slice(0,max).join(''):text;};
const orNull=(value,max)=>{const text=cut(value,max).trim();return text||null;};

// ---------- Contacts (replaces GHL POST /contacts/search) ----------

// Rows come back in the GHL contact shape that server/ghl-contacts.mjs already consumes.
const asGhlContact=(row,fieldId)=>({
 id:row.source_id,firstName:row.first_name||undefined,lastName:row.last_name||undefined,name:row.name||undefined,email:row.email||undefined,
 ...(fieldId?{customFields:[{id:fieldId,value:row.temperature_value??null}]}:{}),
});

export async function searchCoreContacts(sql,query,limit=12) {
 const pattern=likePattern(query);
 const rows=await sql`
  select source_id, first_name, last_name, name, email
    from core.contacts
   where source = 'ghl' and deleted_at is null and email is not null
     and (name ilike ${pattern} or email ilike ${pattern} or company_name ilike ${pattern})
   order by source_updated_at desc nulls last
   limit ${limit}`;
 return rows.map(row=>asGhlContact(row));
}

// Exact primary-email matches. Throws when the result could be incomplete, like the GHL path.
export async function coreContactsByEmail(sql,emails,fieldId,limit=1000) {
 if (!emails.length) return [];
 const rows=await sql`
  select source_id, name, email, coalesce(custom_fields ->> ${fieldId}, temperature) as temperature_value
    from core.contacts
   where source = 'ghl' and deleted_at is null and email = any(${emails}::text[])
   limit ${limit}`;
 if (rows.length>=limit) throw new Error('Incomplete core contact results.');
 return rows.map(row=>asGhlContact(row,fieldId));
}

// Full-name matches (lower-case, single spaces) for senders without an email match.
export async function coreContactsByName(sql,names,fieldId,limit=1000) {
 if (!names.length) return [];
 const rows=await sql`
  select source_id, first_name, last_name, name, email, coalesce(custom_fields ->> ${fieldId}, temperature) as temperature_value
    from core.contacts
   where source = 'ghl' and deleted_at is null
     and lower(regexp_replace(btrim(name), '\\s+', ' ', 'g')) = any(${names}::text[])
   limit ${limit}`;
 if (rows.length>=limit) throw new Error('Incomplete core contact results.');
 return rows.map(row=>asGhlContact(row,fieldId));
}

// ---------- Estimating Desk (replaces GHL pipelines, opportunity search and contact reads) ----------

export async function corePipelineIds(sql,limit=200) {
 const rows=await sql`
  select source_id from core.pipelines
   where source = 'ghl' and deleted_at is null
   order by source_id
   limit ${limit}`;
 return rows.map(row=>row.source_id);
}

// Only opportunities that can yield a dedupe key: the GHL path keys a record by a street address taken from the
// opportunity name (or address) when it starts with a house number. GC = opportunity company, else contact company, else contact name.
export async function coreDeskJobs(sql,pipelineIds,projectNameId,limit=20000) {
 if (!pipelineIds.length) return [];
 const rows=await sql`
  select j.source_id, j.name, j.address, j.assigned_to_source_id,
         j.custom_fields ->> ${projectNameId||''} as project_name,
         coalesce(nullif(j.company_name, ''), nullif(c.company_name, ''), c.name) as company
    from core.jobs j
    left join core.contacts c on c.source = 'ghl' and c.source_id = j.contact_source_id and c.deleted_at is null
   where j.source = 'ghl' and j.deleted_at is null
     and j.pipeline_source_id = any(${pipelineIds}::text[])
     and j.status is distinct from 'deleted'
     and (j.name ~ '^\\s*\\d+\\s' or j.address ~ '^\\s*\\d+\\s')
   limit ${limit}`;
 if (rows.length>=limit) throw new Error('bid_lead_core_incomplete');
 return rows;
}

// ---------- Writes ----------

export async function upsertRecords(sql,table,rows) {
 const [result]=await sql`select core.upsert_records(${table}, ${JSON.stringify(rows)}::text::jsonb) as result`;
 return result?.result;
}

export async function deadLetter(sql,entity,sourceId,payload,error) {
 await sql`select core.dead_letter('inbox', ${entity}, ${sourceId}, ${JSON.stringify(payload)}::text::jsonb, ${String(error).slice(0,4000)})`;
}

// Writes in batches. A failed batch is logged and dead-lettered (ids only) and never throws to the caller.
export async function safeUpsert(sql,table,rows,{batchSize=500,label=table,log=console}={}) {
 const totals={received:0,inserted:0,updated:0,unchanged:0,failed:0};
 for (let start=0;start<rows.length;start+=batchSize) {
  const batch=rows.slice(start,start+batchSize);
  try {
   const result=await upsertRecords(sql,table,batch);
   for (const key of ['received','inserted','updated','unchanged']) totals[key]+=Number(result?.[key]||0);
  } catch (error) {
   totals.failed+=batch.length;
   const message=String(error?.message||error).slice(0,300);
   log.warn?.('[core] '+label+' upsert failed',message);
   try { await deadLetter(sql,table,batch[0].source_id,{source_ids:batch.map(row=>row.source_id)},message); }
   catch (inner) { log.warn?.('[core] dead letter failed',String(inner?.message||inner).slice(0,200)); }
  }
 }
 return totals;
}

// ---------- IONOS email metadata -> core.messages ----------

const skipFolders=new Set(['Drafts','Spam','Trash']);
const addresses=(...lists)=>[...new Set(lists.flatMap(list=>String(list||'').split(','))
 .map(value=>value.trim().toLowerCase()).filter(value=>value.includes('@')))].slice(0,100).map(value=>cut(value,320));

// Metadata and a <=500 character plain-text snippet only. Bodies, HTML and attachment bytes are never copied.
export function messageRow(mailbox,row) {
 const owner=String(mailbox).trim().toLowerCase();
 const from=String(row.from||'').split(',')[0].trim().toLowerCase();
 const outbound=row.folder==='Sent'||(from&&from===owner);
 const sentAt=Date.parse(row.date);
 return {
  source:'ionos',source_id:cut(owner+':'+row.id,500),channel:'email',direction:outbound?'outbound':'inbound',
  thread_id:orNull(row.thread,500),mailbox:owner,from_address:orNull(from,320),to_addresses:addresses(row.to,row.cc),
  subject:orNull(row.subject,1000),snippet:orNull(clean(row.body).replace(/\s+/g,' '),500),
  has_attachments:Boolean(row.attachments?.length||row.files?.length),
  sent_at:Number.isFinite(sentAt)&&sentAt>0?new Date(sentAt).toISOString():null,
 };
}

export function messageRows(mailbox,mail) {
 return (mail||[]).filter(row=>typeof row?.id==='string'&&row.id&&!skipFolders.has(row.folder)).map(row=>messageRow(mailbox,row));
}

export function writeMessageMetadata(sql,mailbox,mail,options) {
 return safeUpsert(sql,'messages',messageRows(mailbox,mail),{label:'messages',...options});
}

// ---------- Bid leads -> core.bids ----------

// Same id as bid-import.mjs leadId(): sha256 of [project, gc].
export const bidSourceId=entry=>createHash('sha256').update(JSON.stringify([entry.project,entry.gc])).digest('hex');
// Same text as bid-import.mjs bidAddress() (duplicated to avoid a circular import).
const leadAddress=lead=>[lead.street,lead.city,[lead.state,lead.zip].filter(Boolean).join(' ')].filter(Boolean).join(', ');

export function bidRow(entry,{status,mailbox}) {
 const lead=entry.lead||{};
 const address=leadAddress(lead);
 return {
  source:'inbox',source_id:bidSourceId(entry),status,
  project_name:orNull(lead.project_name||address,500),company_name:orNull(lead.gc_company,300),
  contact_email:orNull(lead.email?.toLowerCase(),320),address:orNull(address,500),
  due_at:/^\d{4}-\d{2}-\d{2}$/.test(lead.due_date||'')?lead.due_date:null,
  plan_url:orNull(lead.planhub_link,2000),
  details:{
   first_name:orNull(lead.first_name,200),last_name:orNull(lead.last_name,200),phone:orNull(lead.phone,40),
   photos_link:orNull(lead.photos_link,2000),lead_type:lead.lead_type||null,contact_type:lead.contact_type||null,
   size_sf:Number.isFinite(lead.size_sf)?lead.size_sf:null,distance_mi:Number.isFinite(entry.distance)?entry.distance:null,
   multiple_gcs:Boolean(entry.multipleGcsBidding),due_date:lead.due_date||null,
   mailbox:mailbox?String(mailbox).toLowerCase():null,source_message_id:entry.sourceMessageId||null,
  },
 };
}

// Bids already moved past 'new' (booked, declined ...) are not reset by a later report.
export async function advancedBidIds(sql,ids) {
 if (!ids.length) return new Set();
 const rows=await sql`
  select source_id from core.bids
   where source = 'inbox' and source_id = any(${ids}::text[]) and status <> 'new'
   limit ${ids.length}`;
 return new Set(rows.map(row=>row.source_id));
}

// Never throws: a core failure must not change the report or booking result.
export async function writeQualifiedBids(sql,entries,{mailbox,log=console}={}) {
 try {
  const rows=[...new Map(entries.filter(entry=>entry?.status==='qualified'&&entry.lead&&entry.project&&entry.gc)
   .map(entry=>{const row=bidRow(entry,{status:'new',mailbox});return [row.source_id,row];})).values()];
  if (!rows.length) return {received:0};
  const advanced=await advancedBidIds(sql,rows.map(row=>row.source_id));
  return await safeUpsert(sql,'bids',rows.filter(row=>!advanced.has(row.source_id)),{label:'bids',log});
 } catch (error) {
  log.warn?.('[core] bids write failed',String(error?.message||error).slice(0,300));
  return {failed:entries.length};
 }
}

export async function writeBookedBid(sql,entry,{mailbox,log=console}={}) {
 try { return await safeUpsert(sql,'bids',[bidRow(entry,{status:'booked',mailbox})],{label:'bids',log}); }
 catch (error) { log.warn?.('[core] booked bid write failed',String(error?.message||error).slice(0,300)); return {failed:1}; }
}
