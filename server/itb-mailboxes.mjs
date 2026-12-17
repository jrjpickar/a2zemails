import {mailboxKey} from './archive-index.mjs';
import {roleOf} from './mailbox-roles.mjs';
import {searchMode,tablesForMode} from './search-mode.mjs';

const clean=value=>String(value||'').trim().toLowerCase();
const unavailable=()=>({available:false,mailboxes:[],match:null});
const forbidden=()=>Object.assign(new Error('Admin access is required.'),{status:403});
// Table and JSON column for ITB lookups: v2 keeps messageId in meta, the old table in data.
async function itbTable(query) {
 const {readTable}=tablesForMode(await searchMode({query}));
 return readTable==='mail_search_v2'?{table:readTable,column:'meta'}:{table:readTable,column:'data'};
}
const validMessageId=value=>typeof value==='string'&&value.length<=998&&/^<[^<>\s@]+@[^<>\s@]+>$/.test(value);

// Only identities are returned. Exact Message-ID proves shared delivery; matching
// a similar subject/project alone could mislabel distinct invitations as duplicates.
export async function findItbMailboxes({actorEmail,email,id,directory,env={},query}) {
 const actor=clean(actorEmail),source=clean(email);
 const access=await directory.access(actor);
 if (!access?.allowed||!['admin','senior'].includes(access.role)) throw forbidden();
 const users=(await directory.list()).filter(user=>user.status==='active');
 const eligible=users.filter(user=>access.role==='senior'||(user.role||roleOf(env,user.email))!=='senior');
 if (source!==actor&&!eligible.some(user=>clean(user.email)===source)) throw forbidden();
 if (typeof id!=='string'||!id||id.length>4096||/[\x00-\x1f\x7f]/.test(id)) throw new TypeError('Choose an ITB message.');
 if (!query) return unavailable();
 try {
  const {table,column}=await itbTable(query);
  const found=await query(`SELECT ${column} AS data FROM a2z_private.${table}
   WHERE mailbox_key=$1 AND id=$2 AND COALESCE(${column}->>'deleted','false')<>'true' LIMIT 1`,[mailboxKey(source),id]);
  const message=found.rows[0]?.data;
  if (!message) return unavailable();
  if (message.category!=='Bid Invitations') return {available:true,mailboxes:[],match:null};
  if (!validMessageId(message.messageId)) return unavailable();
  const candidates=eligible.filter(user=>clean(user.email)!==source);
  if (!candidates.length) return {available:true,mailboxes:[],match:'message-id'};
  const keys=[...new Set(candidates.map(user=>mailboxKey(user.email)))];
  const matched=await query(`SELECT DISTINCT mailbox_key FROM a2z_private.${table}
   WHERE mailbox_key=ANY($1::text[]) AND ${column}->>'messageId'=$2
   AND COALESCE(${column}->>'deleted','false')<>'true'`,[keys,message.messageId]);
  const hits=new Set(matched.rows.map(row=>row.mailbox_key));
  const identities=new Map();
  for (const user of candidates) if (hits.has(mailboxKey(user.email))) {
   const email=clean(user.email);
   identities.set(email,{email,name:String(user.name||email).slice(0,160)});
  }
  return {available:true,mailboxes:[...identities.values()].sort((a,b)=>a.name.localeCompare(b.name)||a.email.localeCompare(b.email)),match:'message-id'};
 } catch {return unavailable();}
}

// One source lookup and one target lookup for a visible page. Missing/unindexed
// sources are omitted: an empty/partial result never proves absence elsewhere.
export async function findItbMailboxBatch({actorEmail,email,ids,directory,env={},query}) {
 const actor=clean(actorEmail),source=clean(email);
 const access=await directory.access(actor);
 if (!access?.allowed||!['admin','senior'].includes(access.role)) throw forbidden();
 const users=(await directory.list()).filter(user=>user.status==='active');
 const eligible=users.filter(user=>access.role==='senior'||(user.role||roleOf(env,user.email))!=='senior');
 if (source!==actor&&!eligible.some(user=>clean(user.email)===source)) throw forbidden();
 if (!Array.isArray(ids)||ids.length>60||ids.some(id=>typeof id!=='string'||!id||id.length>4096||/[\x00-\x1f\x7f]/.test(id))) throw new TypeError('Choose up to 60 ITB messages.');
 if (!query) return {available:false,matches:{}};
 if (!ids.length) return {available:true,matches:{}};
 try {
  const {table,column}=await itbTable(query);
  const found=await query(`SELECT id,${column} AS data FROM a2z_private.${table}
   WHERE mailbox_key=$1 AND id=ANY($2::text[]) AND COALESCE(${column}->>'deleted','false')<>'true'`,[mailboxKey(source),[...new Set(ids)]]);
  const requested=new Set(ids);
  const sources=found.rows.filter(row=>requested.has(row.id)&&row.data?.category==='Bid Invitations'&&validMessageId(row.data.messageId));
  const matches=Object.fromEntries(sources.map(row=>[row.id,[]]));
  const candidates=eligible.filter(user=>clean(user.email)!==source);
  if (!sources.length||!candidates.length) return {available:true,matches};
  const keys=[...new Set(candidates.map(user=>mailboxKey(user.email)))];
  const messageIds=[...new Set(sources.map(row=>row.data.messageId))];
  const matched=await query(`SELECT DISTINCT mailbox_key,${column}->>'messageId' AS message_id FROM a2z_private.${table}
   WHERE mailbox_key=ANY($1::text[]) AND ${column}->>'messageId'=ANY($2::text[])
   AND COALESCE(${column}->>'deleted','false')<>'true'`,[keys,messageIds]);
  const identities=new Map(candidates.map(user=>[mailboxKey(user.email),{email:clean(user.email),name:String(user.name||user.email).slice(0,160)}]));
  const byMessage=new Map(messageIds.map(id=>[id,new Map()]));
  for (const row of matched.rows) {
   const identity=identities.get(row.mailbox_key);
   if (identity&&byMessage.has(row.message_id)) byMessage.get(row.message_id).set(identity.email,identity);
  }
  for (const row of sources) matches[row.id]=[...byMessage.get(row.data.messageId).values()].sort((a,b)=>a.name.localeCompare(b.name)||a.email.localeCompare(b.email));
  return {available:true,matches};
 } catch {return {available:false,matches:{}};}
}
