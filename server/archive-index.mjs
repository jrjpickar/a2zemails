import {createHash,randomUUID} from 'node:crypto';
import {indexDatabase} from './intel/postgres-index-store.mjs';
import {indexRowToMessage} from './index-search.mjs';
import {projects} from '../src/model.mjs';
import {fold} from '../src/mail-search-scope.mjs';

export const mailboxKey=email=>createHash('sha256').update(email.trim().toLowerCase()).digest('hex');
export function archiveTerms(row) {
 const message=indexRowToMessage(row),assigned=projects.find(item=>item.id===message.project);
 const values={from:message.from+' '+message.name,to:message.to+' '+message.cc+' '+(message.bcc||''),subject:message.subject,
  project:assigned?[assigned.id,assigned.name,...assigned.aliases].join(' '):'',date:message.date,body:row.searchBody??row.preview??''};
 return {...Object.fromEntries(Object.entries(values).map(([key,value])=>[key,fold(value)])),attachment:message.files.map(fold),
  text:fold([...Object.values(values),...message.files,message.company,message.category,message.project].join(' '))};
}

export function archiveStore({env=process.env,pool}={}) {
 const database=()=>pool||indexDatabase(env.MAIL_INDEX_DATABASE_URL);
 const query=(sql,params)=>database().query(sql,params);
 return {query,
  async discover(email,list) {
   const key=mailboxKey(email),client=await database().connect();
   try {
    await client.query('BEGIN');
    for (const entry of list) await client.query(`INSERT INTO a2z_private.mail_search_folders (mailbox_key,path,folder,version)
     VALUES ($1,$2,$3,$4) ON CONFLICT (mailbox_key,path) DO UPDATE SET folder=excluded.folder`,[key,entry.path,entry.folder,randomUUID()]);
    await client.query('DELETE FROM a2z_private.mail_search_folders WHERE mailbox_key=$1 AND NOT(path=ANY($2::text[]))',[key,list.map(entry=>entry.path)]);
    await client.query('COMMIT');
   } catch(error) {await client.query('ROLLBACK');throw error;}
   finally {client.release();}
  },
  async folders(email) {
   return (await query(`SELECT * FROM a2z_private.mail_search_folders WHERE mailbox_key=$1
    ORDER BY last_attempt_at ASC NULLS FIRST,path`,[mailboxKey(email)])).rows;
  },
  async attempt(email,state) {
   await query('UPDATE a2z_private.mail_search_folders SET last_attempt_at=now() WHERE mailbox_key=$1 AND path=$2',[mailboxKey(email),state.path]);
  },
  async flags(email,state) {
   let rows=(await query(`SELECT uid FROM a2z_private.mail_search_messages WHERE mailbox_key=$1 AND path=$2 AND uid>$3 ORDER BY uid LIMIT 200`,
    [mailboxKey(email),state.path,state.flag_uid||0])).rows;
   if (!rows.length&&Number(state.flag_uid)) rows=(await query('SELECT uid FROM a2z_private.mail_search_messages WHERE mailbox_key=$1 AND path=$2 ORDER BY uid LIMIT 200',[mailboxKey(email),state.path])).rows;
   return rows.map(row=>Number(row.uid));
  },
  async repairs(email,state) {
   return (await query(`SELECT uid FROM a2z_private.mail_search_messages WHERE mailbox_key=$1 AND path=$2 AND NOT body_complete
    ORDER BY body_attempted_at,uid LIMIT 64`,[mailboxKey(email),state.path])).rows.map(row=>Number(row.uid));
  },
  async commit(email,state,delta,flagUids) {
   const key=mailboxKey(email),client=await database().connect();
   const fresh=delta.newHigh>=delta.uidNext-1;
   const history=delta.reset?!!delta.reachedStart:state.history_complete||!!delta.reachedStart;
   try {
    await client.query('BEGIN');
    const updated=await client.query(`UPDATE a2z_private.mail_search_folders SET uid_validity=$4,high_uid=$5,low_uid=$6,
     history_complete=$7,fresh_complete=$8,synced_at=now(),version=$9,flag_uid=$10
     WHERE mailbox_key=$1 AND path=$2 AND version=$3`,[key,state.path,state.version,delta.uidValidity,delta.newHigh,
     Number.isFinite(delta.newLow)?delta.newLow:0,history,fresh,randomUUID(),delta.reset?0:flagUids.at(-1)||0]);
    if (updated.rowCount!==1) throw Object.assign(new Error('Archive index changed. Retry sync.'),{code:'ARCHIVE_CONFLICT'});
    if (delta.reset) await client.query('DELETE FROM a2z_private.mail_search_messages WHERE mailbox_key=$1 AND path=$2',[key,state.path]);
    const documents=delta.rows.filter(row=>!row.deleted).map(row=>{
     const {searchBody,bodyComplete,...data}=row;
     const normalized={...data,folder:state.folder};
     return {mailbox_key:key,path:state.path,id:row.id,uid:row.uid,uid_validity:delta.uidValidity,
      received_at:Number.isFinite(Date.parse(row.date))?new Date(row.date).toISOString():new Date(0).toISOString(),
      data:normalized,terms:archiveTerms({...normalized,searchBody}),starred:row.flags?.includes('\\Flagged')||false,
      unread:!row.flags?.includes('\\Seen'),body_complete:bodyComplete===true};
    });
    if (documents.length) await client.query(`INSERT INTO a2z_private.mail_search_messages
     (mailbox_key,path,id,uid,uid_validity,received_at,data,terms,starred,unread,body_complete)
     SELECT mailbox_key,path,id,uid,uid_validity,received_at,data,terms,starred,unread,body_complete FROM jsonb_to_recordset($1::jsonb)
     AS r(mailbox_key text,path text,id text,uid bigint,uid_validity text,received_at timestamptz,data jsonb,terms jsonb,starred boolean,unread boolean,body_complete boolean)
     ON CONFLICT(mailbox_key,path,uid_validity,uid) DO UPDATE SET data=excluded.data,terms=excluded.terms,
      received_at=excluded.received_at,starred=excluded.starred,unread=excluded.unread,body_complete=excluded.body_complete,body_attempted_at=now()`,[JSON.stringify(documents)]);
    if (delta.flags&&!delta.reset&&flagUids.length) {
     const present=Object.keys(delta.flags).map(Number);
     await client.query('DELETE FROM a2z_private.mail_search_messages WHERE mailbox_key=$1 AND path=$2 AND uid=ANY($3::bigint[]) AND NOT(uid=ANY($4::bigint[]))',
      [key,state.path,flagUids,present]);
     if (present.length) await client.query(`UPDATE a2z_private.mail_search_messages m
      SET data=jsonb_set(m.data,'{flags}',r.flags),starred=r.starred,unread=r.unread
      FROM jsonb_to_recordset($3::jsonb) AS r(uid bigint,flags jsonb,starred boolean,unread boolean)
      WHERE m.mailbox_key=$1 AND m.path=$2 AND m.uid=r.uid`,[key,state.path,JSON.stringify(present.map(uid=>({uid,flags:delta.flags[uid],
       starred:delta.flags[uid].includes('\\Flagged'),unread:!delta.flags[uid].includes('\\Seen')})))]);
    }
    await client.query('COMMIT');
   } catch(error) {await client.query('ROLLBACK');throw error;}
   finally {client.release();}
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
 const count=store.query?Number((await store.query('SELECT count(*) AS count FROM a2z_private.mail_search_messages WHERE mailbox_key=$1',[mailboxKey(email)])).rows[0].count):0;
 return {rows:[],status:{messages:count,syncErrors:errors,folders:updated.map(state=>({folder:state.folder,complete:state.history_complete&&state.fresh_complete,
  syncedAt:state.synced_at,oldest:null})),lastSync:updated.map(state=>state.synced_at).filter(Boolean).sort().at(0)||null}};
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
