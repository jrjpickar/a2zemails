import {v2RowFor} from './archive-index.mjs';
import {searchMode} from './search-mode.mjs';

// Copies old a2z_private.mail_search_messages rows into mail_search_v2 in small, bounded
// transactions. Safe while sync is live:
// - live writes win: INSERT ... ON CONFLICT DO NOTHING never overwrites a v2 row;
// - the folder row is locked FOR SHARE per batch, so a reset/commit cannot interleave and
//   leave stale rows behind;
// - no DELETE, no table locks, lock_timeout 2s, statement_timeout 20s per batch.
// Progress per mailbox_key+path is keyed on (uid_validity,uid). Resumable and idempotent.
// `query` is a pool object (has connect()). Only counts leave this module, never content.

const LOCK_TIMEOUT_CODES=new Set(['55P03','57014']);
// Per-row failures that skip one row: data errors (class 22) and unique violations (23505).
const skippable=error=>typeof error?.code==='string'&&(error.code.startsWith('22')||error.code==='23505');

const OLD_PAGE=`SELECT mailbox_key,path,id,uid,uid_validity,received_at,starred,unread,body_complete,data,terms
 FROM a2z_private.mail_search_messages
 WHERE mailbox_key=$1 AND path=$2 AND (uid_validity,uid)>($3::text,$4::bigint)
 ORDER BY uid_validity,uid LIMIT $5`;

const COPY=`INSERT INTO a2z_private.mail_search_v2
 (mailbox_key,path,id,uid,uid_validity,received_at,starred,unread,body_complete,body_truncated,subject,sender,recipients,project,attachments,meta,body)
 SELECT mailbox_key,path,id,uid,uid_validity,received_at,starred,unread,body_complete,body_truncated,subject,sender,recipients,project,attachments,meta,body
 FROM jsonb_to_recordset($1::jsonb) AS r(mailbox_key text,path text,id text,uid bigint,uid_validity text,received_at timestamptz,
  starred boolean,unread boolean,body_complete boolean,body_truncated boolean,subject text,sender text,recipients text,project text,
  attachments text,meta jsonb,body text)
 ON CONFLICT(mailbox_key,path,uid_validity,uid) DO NOTHING`;

// Old row to the sync-row shape, then the same v2 builder the live write path uses.
// Body source is the old terms.body (already folded); the old body_complete column is kept.
function v2DocumentForOld(old) {
 const data=old.data;
 if (!data||typeof data!=='object'||Array.isArray(data)) throw new TypeError('unreadable row');
 const raw={...data,id:old.id,uid:Number(old.uid),date:data.date??new Date(old.received_at).toISOString(),
  searchBody:old.terms?.body??undefined,bodyComplete:old.body_complete===true};
 return v2RowFor(raw,{key:old.mailbox_key,state:{path:old.path,folder:data.folder},uidValidity:old.uid_validity});
}

function toInsertJson(documents) {return JSON.stringify(documents);}

// One short transaction: pick the next unfinished folder, copy one batch, advance progress.
// Returns {copied,skipped,remaining:null,complete,retry?}. `deadlineMs` skips work once past.
export async function backfillStep({query:pool,batchSize=500,now=Date.now,deadlineMs}={}) {
 if (!pool||typeof pool.connect!=='function') throw new TypeError('pool with connect() is required');
 if (deadlineMs!==undefined&&now()>=deadlineMs) return {copied:0,skipped:0,remaining:null,complete:false};
 // Backfill only fills v2 while writes go to both tables ('dual'). 'old' and 'v2' copy nothing.
 if (await searchMode({query:(sql,params)=>pool.query(sql,params)})!=='dual') return {copied:0,skipped:0,remaining:null,complete:false,blocked:'mode'};
 const client=await pool.connect();
 let copied=0,skipped=0;
 try {
  await client.query('BEGIN');
  await client.query("SET LOCAL lock_timeout='2s'");
  await client.query("SET LOCAL statement_timeout='20s'");
  await client.query(`INSERT INTO a2z_private.mail_search_v2_progress (mailbox_key,path)
   SELECT mailbox_key,path FROM a2z_private.mail_search_folders ON CONFLICT (mailbox_key,path) DO NOTHING`);
  const next=(await client.query(`SELECT p.mailbox_key,p.path,p.last_uid_validity,p.last_uid FROM a2z_private.mail_search_v2_progress p
   WHERE NOT p.done ORDER BY p.updated_at,p.mailbox_key,p.path LIMIT 1 FOR UPDATE OF p SKIP LOCKED`)).rows[0];
  if (next) {
   // Same lock order as live commit (folder row first). Blocks a concurrent reset for this batch only.
   await client.query('SELECT 1 FROM a2z_private.mail_search_folders WHERE mailbox_key=$1 AND path=$2 FOR SHARE',[next.mailbox_key,next.path]);
   const lastValidity=next.last_uid_validity??'',lastUid=Number(next.last_uid??0);
   const batch=(await client.query(OLD_PAGE,[next.mailbox_key,next.path,lastValidity,lastUid,batchSize])).rows;
   const documents=[];
   for (const old of batch) {
    try {documents.push(v2DocumentForOld(old));} catch {skipped++;}
   }
   if (documents.length) {
    await client.query('SAVEPOINT backfill_bulk');
    try {
     copied=(await client.query(COPY,[toInsertJson(documents)])).rowCount;
     await client.query('RELEASE SAVEPOINT backfill_bulk');
    } catch(error) {
     if (!skippable(error)) throw error;
     // Bulk rolled back to its savepoint. Retry row by row; skip only the bad rows.
     await client.query('ROLLBACK TO SAVEPOINT backfill_bulk');
     await client.query('RELEASE SAVEPOINT backfill_bulk');
     copied=0;
     for (const document of documents) {
      await client.query('SAVEPOINT backfill_row');
      try {
       copied+=(await client.query(COPY,[toInsertJson([document])])).rowCount;
       await client.query('RELEASE SAVEPOINT backfill_row');
      } catch(rowError) {
       if (!skippable(rowError)) throw rowError;
       await client.query('ROLLBACK TO SAVEPOINT backfill_row');
       await client.query('RELEASE SAVEPOINT backfill_row');
       skipped++;
      }
     }
    }
   }
   // Fewer rows than a full batch means this folder has no older rows left.
   const last=batch.at(-1);
   await client.query(`UPDATE a2z_private.mail_search_v2_progress
    SET last_uid_validity=$3,last_uid=$4,done=$5,rows_copied=rows_copied+$6,updated_at=now()
    WHERE mailbox_key=$1 AND path=$2`,[next.mailbox_key,next.path,last?last.uid_validity:lastValidity,last?Number(last.uid):lastUid,
    batch.length<batchSize,copied]);
  }
  const open=(await client.query(`SELECT count(*)::int AS open FROM a2z_private.mail_search_folders f
   LEFT JOIN a2z_private.mail_search_v2_progress p ON p.mailbox_key=f.mailbox_key AND p.path=f.path
   WHERE p.done IS NOT TRUE`)).rows[0].open;
  await client.query('COMMIT');
  return {copied,skipped,remaining:null,complete:open===0};
 } catch(error) {
  await client.query('ROLLBACK').catch(()=>{});
  // Lock or statement timeout: the batch is abandoned whole; the caller retries.
  if (LOCK_TIMEOUT_CODES.has(error?.code)) return {copied:0,skipped:0,remaining:null,complete:false,retry:true};
  throw error;
 } finally {
  client.release();
}
}

// Loops backfillStep until complete or maxMs elapses. Re-run until complete is true.
export async function backfillRun({query:pool,batchSize=500,maxMs=240000,now=Date.now}={}) {
 const deadline=now()+maxMs;
 let copied=0,skipped=0,complete=false;
 while (now()<deadline) {
  const step=await backfillStep({query:pool,batchSize,now,deadlineMs:deadline});
  copied+=step.copied;
  skipped+=step.skipped;
  if (step.blocked) return {copied,skipped,remaining:null,complete:false,blocked:step.blocked};
  if (step.complete) {complete=true;break;}
  if (step.retry) await new Promise(resolve=>setTimeout(resolve,250));
 }
 return {copied,skipped,remaining:null,complete};
}
