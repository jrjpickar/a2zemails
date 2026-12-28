import {createHash,randomUUID} from 'node:crypto';
import {indexDatabase} from './intel/postgres-index-store.mjs';
import {indexRowToMessage} from './index-search.mjs';
import {cleanDeep,cleanText} from './text-sanitize.mjs';
import {projects} from '../src/model.mjs';
import {fold} from '../src/mail-search-scope.mjs';
import {searchMode,tablesForMode,SEARCH_TABLES} from './search-mode.mjs';
import {prepareBody} from './search-tokens.mjs';

export const mailboxKey=email=>createHash('sha256').update(email.trim().toLowerCase()).digest('hex');
export function archiveTerms(row) {
 const message=indexRowToMessage(row),assigned=projects.find(item=>item.id===message.project);
 const values={from:message.from+' '+message.name,to:message.to+' '+message.cc+' '+(message.bcc||''),subject:message.subject,
  project:assigned?[assigned.id,assigned.name,...assigned.aliases].join(' '):'',date:message.date,body:row.searchBody??row.preview??''};
 return {...Object.fromEntries(Object.entries(values).map(([key,value])=>[key,fold(value)])),attachment:message.files.map(fold),
  text:fold([...Object.values(values),...message.files,message.company,message.category,message.project].join(' '))};
}

const INSERT_DOCUMENTS=`INSERT INTO a2z_private.mail_search_messages
 (mailbox_key,path,id,uid,uid_validity,received_at,data,terms,starred,unread,body_complete)
 SELECT mailbox_key,path,id,uid,uid_validity,received_at,data,terms,starred,unread,body_complete FROM jsonb_to_recordset($1::jsonb)
 AS r(mailbox_key text,path text,id text,uid bigint,uid_validity text,received_at timestamptz,data jsonb,terms jsonb,starred boolean,unread boolean,body_complete boolean)
 ON CONFLICT(mailbox_key,path,uid_validity,uid) DO UPDATE SET data=excluded.data,terms=excluded.terms,
  received_at=excluded.received_at,starred=excluded.starred,unread=excluded.unread,body_complete=excluded.body_complete,body_attempted_at=now()`;

// Search v2: one text copy. Column set matches db/005b_search_v2.sql.
const INSERT_V2=`INSERT INTO a2z_private.mail_search_v2
 (mailbox_key,path,id,uid,uid_validity,received_at,starred,unread,body_complete,body_truncated,subject,sender,recipients,project,attachments,meta,body)
 SELECT mailbox_key,path,id,uid,uid_validity,received_at,starred,unread,body_complete,body_truncated,subject,sender,recipients,project,attachments,meta,body FROM jsonb_to_recordset($1::jsonb)
 AS r(mailbox_key text,path text,id text,uid bigint,uid_validity text,received_at timestamptz,starred boolean,unread boolean,body_complete boolean,body_truncated boolean,
  subject text,sender text,recipients text,project text,attachments text,meta jsonb,body text)
 ON CONFLICT(mailbox_key,path,uid_validity,uid) DO UPDATE SET id=excluded.id,received_at=excluded.received_at,starred=excluded.starred,unread=excluded.unread,
  body_complete=excluded.body_complete,body_truncated=excluded.body_truncated,subject=excluded.subject,sender=excluded.sender,recipients=excluded.recipients,
  project=excluded.project,attachments=excluded.attachments,meta=excluded.meta,body=excluded.body,body_attempted_at=now()`;
const INSERT_BY_TABLE={[SEARCH_TABLES.old]:INSERT_DOCUMENTS,[SEARCH_TABLES.v2]:INSERT_V2};
const FIELD_BY_TABLE={[SEARCH_TABLES.old]:'old',[SEARCH_TABLES.v2]:'v2'};

// SQLSTATE class 22 = data exception (includes 22P05 NUL/Unicode escape and 22003 out of range).
// Only these skip one message. Connection, lock and conflict errors still fail the batch.
const isDataError=error=>typeof error?.code==='string'&&error.code.startsWith('22');

// Small metadata kept for result rows and exact Message-ID lookup. Preview is cut by code point.
function v2MetaFor(normalized) {
 const {id,uid,folder,date,subject,messageId,inReplyTo,from,fromName,to,cc,bcc,category,flags,preview,attachments}=normalized;
 // subject keeps original case; the v2 subject column is folded for search only.
 return {id,uid,folder,date,subject,messageId,inReplyTo,from,fromName,to,cc,bcc,category,flags,
  preview:Array.from(String(preview||'')).slice(0,300).join(''),
  attachments:(attachments||[]).map(({name,type,size,part})=>({name,type,size,part}))};
}

// One v2 row from a sanitized-or-raw sync row. Shared by live writes and the backfill, so both
// produce identical rows. Returns a plain object (not serialized). Throws for an unreadable row.
export function v2RowFor(raw,{key,state,uidValidity}) {
 const row=cleanDeep(raw);
 const {searchBody,bodyComplete,...data}=row;
 const normalized={...data,folder:state.folder};
 const received=Number.isFinite(Date.parse(row.date))?new Date(row.date).toISOString():new Date(0).toISOString();
 const terms=archiveTerms({...normalized,searchBody});
 const starred=row.flags?.includes('\\Flagged')||false,unread=!row.flags?.includes('\\Seen'),complete=bodyComplete===true;
 const body=prepareBody(searchBody??normalized.preview??'');
 return {mailbox_key:key,path:state.path,id:row.id,uid:row.uid,uid_validity:uidValidity,received_at:received,starred,unread,
  body_complete:complete&&!body.truncated,body_truncated:body.truncated,subject:terms.subject,sender:terms.from,recipients:terms.to,
  project:terms.project,attachments:terms.attachment.join('\n'),meta:v2MetaFor(normalized),body:body.text};
}

// Builds serialized documents for the requested fields ('old' and/or 'v2') from one sanitized row.
// Throws for an unreadable row; caller skips that row in every table.
function documentFor(raw,{key,state,delta,fields}) {
 const row=cleanDeep(raw);
 const {searchBody,bodyComplete,...data}=row;
 const normalized={...data,folder:state.folder};
 const received=Number.isFinite(Date.parse(row.date))?new Date(row.date).toISOString():new Date(0).toISOString();
 const terms=archiveTerms({...normalized,searchBody});
 const starred=row.flags?.includes('\\Flagged')||false,unread=!row.flags?.includes('\\Seen'),complete=bodyComplete===true;
 const out={};
 if (fields.includes('old')) out.old=JSON.stringify({mailbox_key:key,path:state.path,id:row.id,uid:row.uid,uid_validity:delta.uidValidity,
  received_at:received,data:normalized,terms,starred,unread,body_complete:complete});
 if (fields.includes('v2')) out.v2=JSON.stringify(v2RowFor(raw,{key,state,uidValidity:delta.uidValidity}));
 return out;
}

export function archiveStore({env=process.env,pool}={}) {
 const database=()=>pool||indexDatabase(env.MAIL_INDEX_DATABASE_URL);
 const query=(sql,params)=>database().query(sql,params);
 // Mode is read outside transactions; errors resolve to 'old' inside searchMode.
 const tables=()=>searchMode({query}).then(tablesForMode);
 return {query,
  async discover(email,list) {
   const key=mailboxKey(email),entries=list.map(entry=>({path:cleanText(entry.path),folder:cleanText(entry.folder)})),client=await database().connect();
   try {
    await client.query('BEGIN');
    for (const entry of entries) await client.query(`INSERT INTO a2z_private.mail_search_folders (mailbox_key,path,folder,version)
     VALUES ($1,$2,$3,$4) ON CONFLICT (mailbox_key,path) DO UPDATE SET folder=excluded.folder`,[key,entry.path,entry.folder,randomUUID()]);
    await client.query('DELETE FROM a2z_private.mail_search_folders WHERE mailbox_key=$1 AND NOT(path=ANY($2::text[]))',[key,entries.map(entry=>entry.path)]);
    await client.query('COMMIT');
   } catch(error) {await client.query('ROLLBACK');throw error;}
   finally {client.release();}
  },
  async folders(email) {
   return (await query(`SELECT * FROM a2z_private.mail_search_folders WHERE mailbox_key=$1
    ORDER BY last_attempt_at ASC NULLS FIRST,path`,[mailboxKey(email)])).rows;
  },
  async attempt(email,state) {
   await query('UPDATE a2z_private.mail_search_folders SET last_attempt_at=now() WHERE mailbox_key=$1 AND path=$2',[mailboxKey(email),cleanText(state.path)]);
  },
  // Table reads come from in the current mode (old in 'old' and 'dual', v2 in 'v2').
  async readTable() {return (await tables()).readTable;},
  async flags(email,state) {
   const path=cleanText(state.path),table=(await tables()).readTable;
   let rows=(await query(`SELECT uid FROM a2z_private.${table} WHERE mailbox_key=$1 AND path=$2 AND uid>$3 ORDER BY uid LIMIT 200`,
    [mailboxKey(email),path,state.flag_uid||0])).rows;
   if (!rows.length&&Number(state.flag_uid)) rows=(await query(`SELECT uid FROM a2z_private.${table} WHERE mailbox_key=$1 AND path=$2 ORDER BY uid LIMIT 200`,[mailboxKey(email),path])).rows;
   return rows.map(row=>Number(row.uid));
  },
  async repairs(email,state) {
   const {readTable:table}=await tables();
   // v2 bodies past the cap are deterministic: re-fetching them cannot make them complete.
   const notTruncated=table===SEARCH_TABLES.v2?' AND NOT body_truncated':'';
   return (await query(`SELECT uid FROM a2z_private.${table} WHERE mailbox_key=$1 AND path=$2 AND NOT body_complete${notTruncated}
    ORDER BY body_attempted_at,uid LIMIT 64`,[mailboxKey(email),cleanText(state.path)])).rows.map(row=>Number(row.uid));
  },
  // Immediate removal after a move or permanent delete. Mailbox-scoped and generation-scoped (CAS):
  // a stale uid_validity or another mailbox never matches. Same-folder moves are a no-op (destination
  // equal to the indexed folder). Removes from every write table of the current mode in one transaction.
  // Returns the number of messages removed (max over tables). Malformed ids return 0.
  async removeMessage(email,{id,destination}={}) {
   const parsed=parseIndexedId(id);
   if (!parsed) return 0;
   const key=mailboxKey(email),{writeTables}=await tables(),client=await database().connect();
   try {
    await client.query('BEGIN');
    // Same folder row the backfill batch holds FOR SHARE. A delete waits for a running batch,
    // so a backfill step cannot copy the row after this delete commits.
    await client.query('SELECT 1 FROM a2z_private.mail_search_folders WHERE mailbox_key=$1 AND path=$2 FOR UPDATE',[key,parsed.path]);
    if (destination) {
     const indexed=await client.query('SELECT folder FROM a2z_private.mail_search_folders WHERE mailbox_key=$1 AND path=$2',[key,parsed.path]);
     if (indexed.rows[0]?.folder===destination) {await client.query('COMMIT');return 0;}
    }
    let removed=0;
    for (const table of writeTables) {
     const result=await client.query(`DELETE FROM a2z_private.${table} WHERE mailbox_key=$1 AND path=$2 AND uid_validity=$3 AND uid=$4`,
      [key,parsed.path,parsed.uidValidity,parsed.uid]);
     removed=Math.max(removed,Number(result.rowCount)||0);
    }
    await client.query('COMMIT');
    return removed;
   } catch(error) {await client.query('ROLLBACK');throw error;}
   finally {client.release();}
  },
  // Returns {skipped}: rows that could not be stored. Their count is logged; their content is not.
  // A skipped row is skipped in every write table of the current mode.
  async commit(email,rawState,delta,flagUids) {
   const key=mailboxKey(email),tables_=await tables(),fields=tables_.writeTables.map(table=>FIELD_BY_TABLE[table]);
   const client=await database().connect();
   const state={...rawState,path:cleanText(rawState.path),folder:cleanText(rawState.folder)};
   const fresh=delta.newHigh>=delta.uidNext-1;
   const history=delta.reset?!!delta.reachedStart:state.history_complete||!!delta.reachedStart;
   let skipped=0;
   const insertAll=async(batch)=>{
    for (const table of tables_.writeTables) await client.query(INSERT_BY_TABLE[table],['['+batch.map(document=>document[FIELD_BY_TABLE[table]]).join(',')+']']);
   };
   try {
    await client.query('BEGIN');
    const updated=await client.query(`UPDATE a2z_private.mail_search_folders SET uid_validity=$4,high_uid=$5,low_uid=$6,
     history_complete=$7,fresh_complete=$8,synced_at=now(),version=$9,flag_uid=$10
     WHERE mailbox_key=$1 AND path=$2 AND version=$3`,[key,state.path,state.version,delta.uidValidity,delta.newHigh,
     Number.isFinite(delta.newLow)?delta.newLow:0,history,fresh,randomUUID(),delta.reset?0:flagUids.at(-1)||0]);
    if (updated.rowCount!==1) throw Object.assign(new Error('Archive index changed. Retry sync.'),{code:'ARCHIVE_CONFLICT'});
    if (delta.reset) for (const table of tables_.writeTables) await client.query(`DELETE FROM a2z_private.${table} WHERE mailbox_key=$1 AND path=$2`,[key,state.path]);
    // One unreadable row must not fail the batch: build each document in isolation.
    const documents=[];
    for (const row of delta.rows) {
     try {
      if (row.deleted) continue;
      documents.push(documentFor(row,{key,state,delta,fields}));
     } catch {skipped++;}
    }
    if (documents.length) {
     await client.query('SAVEPOINT archive_bulk');
     try {
      await insertAll(documents);
      await client.query('RELEASE SAVEPOINT archive_bulk');
     } catch(error) {
      if (!isDataError(error)) throw error;
      // Bulk statement rolled back to its savepoint. Retry row by row; skip only bad rows.
      await client.query('ROLLBACK TO SAVEPOINT archive_bulk');
      await client.query('RELEASE SAVEPOINT archive_bulk');
      for (const document of documents) {
       await client.query('SAVEPOINT archive_row');
       try {
        await insertAll([document]);
        await client.query('RELEASE SAVEPOINT archive_row');
       } catch(rowError) {
        if (!isDataError(rowError)) throw rowError;
        await client.query('ROLLBACK TO SAVEPOINT archive_row');
        await client.query('RELEASE SAVEPOINT archive_row');
        skipped++;
       }
      }
     }
    }
    if (delta.flags&&!delta.reset&&flagUids.length) {
     const flags=cleanDeep(delta.flags),present=Object.keys(flags).map(Number);
     // Write only rows whose flags changed (order ignored). Rewriting every checked row bloats the indexes.
     for (const table of tables_.writeTables) {
      const column=table===SEARCH_TABLES.v2?'meta':'data';
      await client.query(`DELETE FROM a2z_private.${table} WHERE mailbox_key=$1 AND path=$2 AND uid=ANY($3::bigint[]) AND NOT(uid=ANY($4::bigint[]))`,
       [key,state.path,flagUids,present]);
      if (present.length) await client.query(`UPDATE a2z_private.${table} m
       SET ${column}=jsonb_set(m.${column},'{flags}',r.flags),starred=r.starred,unread=r.unread
       FROM jsonb_to_recordset($3::jsonb) AS r(uid bigint,flags jsonb,starred boolean,unread boolean)
       WHERE m.mailbox_key=$1 AND m.path=$2 AND m.uid=r.uid
        AND (m.starred IS DISTINCT FROM r.starred OR m.unread IS DISTINCT FROM r.unread
         OR (m.${column}->'flags' @> r.flags AND r.flags @> (m.${column}->'flags')) IS NOT TRUE)`,[key,state.path,JSON.stringify(present.map(uid=>({uid,flags:flags[uid],
        starred:flags[uid].includes('\\Flagged'),unread:!flags[uid].includes('\\Seen')})))]);
     }
    }
    await client.query('COMMIT');
   } catch(error) {await client.query('ROLLBACK');throw error;}
   finally {client.release();}
   if (skipped) console.warn('[Archive sync] skipped',skipped,'message(s)');
   return {skipped};
  },
 };
}

// Each round handles a bounded number of folder pages. The next round starts at the
// least recently synced folder, so large/many-folder archives do not starve history.
export async function syncArchive({email,mailbox,store=archiveStore(),timeBudget=60000,pageSize=250,maxFolders=8,now=Date.now}) {
 const started=now();
 await store.discover(email,await mailbox.indexFolders());
 const folders=await store.folders(email),errors=[];
 for (const state of folders.slice(0,maxFolders)) {
  if (now()-started>=timeBudget) break;
  try {
   if (store.attempt) await store.attempt(email,state);
   const flagUids=await store.flags(email,state);
   const bodyUids=store.repairs?await store.repairs(email,state):[];
   const delta=await mailbox.indexFolder(state.path,{uidValidity:state.uid_validity,highUid:Number(state.high_uid),lowUid:Number(state.low_uid),
    newLimit:pageSize,backfillLimit:state.history_complete?0:pageSize,flagUids,bodyUids,archive:true});
   await store.commit(email,state,delta,flagUids);
  } catch(error) {
   // Another scheduled/request sync won the atomic cursor update. Its committed
   // data is authoritative; retry from that cursor without raising a false alert.
   if (error?.code!=='ARCHIVE_CONFLICT') errors.push({folder:state.folder,error:'Archive sync failed. Check database and IONOS access.'});
  }
 }
 const updated=await store.folders(email);
 const table=store.readTable?await store.readTable():SEARCH_TABLES.old;
 const count=store.query?Number((await store.query(`SELECT count(*) AS count FROM a2z_private.${table} WHERE mailbox_key=$1`,[mailboxKey(email)])).rows[0].count):0;
 return {rows:[],status:{messages:count,syncErrors:errors,folders:updated.map(state=>({folder:state.folder,complete:state.history_complete&&state.fresh_complete,
  syncedAt:state.synced_at,oldest:null})),lastSync:updated.map(state=>state.synced_at).filter(Boolean).sort().at(0)||null}};
}

// App message id is "<path>:<uid_validity>:<uid>" (same shape as server/ionos.mjs update()).
// Returns null for anything else, so a malformed id can never widen a DELETE.
export function parseIndexedId(id) {
 const match=typeof id==='string'&&id.match(/^(.+):(\d+):(\d+)$/s);
 if (!match) return null;
 const uid=Number(match[3]);
 if (!Number.isSafeInteger(uid)||uid<1||!match[1].trim()) return null;
 return {path:cleanText(match[1]),uidValidity:match[2],uid};
}

const IMMEDIATE_REMOVE_MS=2000;
// Called after a successful IONOS move or permanent delete. Bounded to 2 s and never throws:
// the rotating reconcile is the backstop. Logs a fixed string only (no ids, no content).
export async function removeIndexedAfterUpdate({env=process.env,email,input,store,timeoutMs=IMMEDIATE_REMOVE_MS}={}) {
 const action=input?.action;
 if (action!=='move'&&action!=='delete-forever') return 0;
 if (!env?.MAIL_INDEX_DATABASE_URL||typeof email!=='string'||!email) return 0;
 const target=store||archiveStore({env});
 const options=action==='move'?{id:input.id,destination:input.destination}:{id:input.id};
 let timer;
 try {
  return await Promise.race([
   Promise.resolve().then(()=>target.removeMessage(email,options)),
   new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('timeout')),timeoutMs);}),
  ]);
 } catch {
  console.warn('[Archive] immediate delete failed');
  return 0;
 } finally {clearTimeout(timer);}
}

// One resumable background job at a time. Lease expires after an interrupted run;
// cursor advances before mailbox work so later users still get turns after timeout.
export function archiveRunState({env=process.env,pool}={}) {
 const query=(sql,params)=>(pool||indexDatabase(env.MAIL_INDEX_DATABASE_URL)).query(sql,params);
 const owner=randomUUID();
 return {
  async claim() {
   const result=await query(`INSERT INTO a2z_private.mail_search_sync_runs (name,owner,lease_until) VALUES ('archive',$1,now()+interval '14 minutes')
    ON CONFLICT(name) DO UPDATE SET owner=excluded.owner,lease_until=excluded.lease_until
    WHERE mail_search_sync_runs.lease_until<=now() RETURNING cursor_key`,[owner]);
   return result.rows.length?{acquired:true,cursor:result.rows[0].cursor_key}:{acquired:false};
  },
  async checkpoint(email) {await query("UPDATE a2z_private.mail_search_sync_runs SET cursor_key=$2 WHERE name='archive' AND owner=$1",[owner,mailboxKey(email)]);},
  async release() {await query("UPDATE a2z_private.mail_search_sync_runs SET lease_until=now() WHERE name='archive' AND owner=$1",[owner]);},
 };
}
