import {createHash} from 'node:crypto';
import {fold,searchTerms,splitNegation} from '../src/mail-search-scope.mjs';
import {searchIndex,indexRowToMessage} from './index-search.mjs';

const hash=value=>createHash('sha256').update(value).digest('hex');
const literal=value=>'%'+value.replace(/[\\%_]/g,'\\$&')+'%';
const invalidCursor=()=>new TypeError('Invalid search page. Start the search again.');

export function buildArchiveSearch(email,input) {
 searchIndex([],input); // Shared strict query/scope validation.
 const scope=input.scope||{};
 const pageSize=input.pageSize??100;
 if (!Number.isInteger(pageSize)||pageSize<1||pageSize>200) throw new TypeError('Search page size must be between 1 and 200.');
 const mailboxKey=hash(email.trim().toLowerCase());
 const binding=hash(JSON.stringify([mailboxKey,input.query,scope.folder||'',scope.field||'text',scope.fromDate||'',scope.toDate||'']));
 const params=[mailboxKey];
 const bind=value=>{params.push(value);return '$'+params.length;};
 const where=['m.mailbox_key=$1'];
 if (scope.folder) where.push('f.folder='+bind(scope.folder));
 if (scope.fromDate) where.push('m.received_at >= '+bind(scope.fromDate+'T00:00:00.000Z')+'::timestamptz');
 if (scope.toDate) where.push("m.received_at < ("+bind(scope.toDate+'T00:00:00.000Z')+"::timestamptz + interval '24 hours')");
 let bodyQuery=false,negatedBodyQuery=false;
 for (const raw of searchTerms(input.query)) {
  const {negated,term}=splitNegation(raw);
  const match=term.match(/^(from|to|subject|project|date|attachment|is):(.*)$/i);
  const key=match?.[1].toLowerCase()||scope.field||'text';
  const value=fold((match?.[2]??term).replaceAll('"','').trim());
  if (!value) continue;
  let predicate;
  if (key==='is') predicate=value==='starred'?'m.starred':value==='unread'?'m.unread':value==='read'?'NOT m.unread':'TRUE';
  else {
   const parameter=bind(literal(value));
   if (key==='attachment') predicate="EXISTS (SELECT 1 FROM jsonb_array_elements_text(COALESCE(m.terms->'attachment','[]'::jsonb)) AS attachment(name) WHERE name LIKE "+parameter+" ESCAPE E'\\\\')";
   else {
    bodyQuery ||= key==='body'||key==='text';
    negatedBodyQuery ||= negated&&(key==='body'||key==='text');
    const column=key==='text'?'m.search_text':"(m.terms->>'"+key+"')";
    predicate=column+' LIKE '+parameter+" ESCAPE E'\\\\'";
   }
  }
  where.push(negated?'NOT ('+predicate+')':'('+predicate+')');
 }
 // Absence in a truncated body cannot prove a negative match. Let IONOS verify it.
 if (negatedBodyQuery) where.push('m.body_complete');
 if (input.cursor!==undefined&&input.cursor!==null) {
  if (typeof input.cursor!=='string'||input.cursor.length>4096) throw invalidCursor();
  let cursor;
  try {cursor=JSON.parse(Buffer.from(input.cursor,'base64url').toString('utf8'));} catch {throw invalidCursor();}
  if (!cursor||cursor.binding!==binding||typeof cursor.id!=='string'||!cursor.id||cursor.id.length>2048||typeof cursor.at!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(cursor.at)||!Number.isFinite(Date.parse(cursor.at))||new Date(cursor.at).toISOString()!==cursor.at) throw invalidCursor();
  where.push('(m.received_at,m.id) < ('+bind(cursor.at)+'::timestamptz,'+bind(cursor.id)+')');
 }
 const sql=`SELECT m.data,m.received_at,m.id FROM a2z_private.mail_search_messages m
 JOIN a2z_private.mail_search_folders f ON f.mailbox_key=m.mailbox_key AND f.path=m.path
 WHERE ${where.join(' AND ')} ORDER BY m.received_at DESC,m.id DESC LIMIT ${bind(pageSize+1)}`;
 return {sql,params,pageSize,binding,bodyQuery,scope,mailboxKey};
}

export async function searchArchive({email,input,query,now=Date.now}) {
 const plan=buildArchiveSearch(email,input);
 const coverageParams=[plan.mailboxKey];
 let folderClause='';
 if (plan.scope.folder) {coverageParams.push(plan.scope.folder);folderClause=' AND f.folder=$2';}
 const bodyDates=[];
 const coverageBind=value=>{coverageParams.push(value);return '$'+coverageParams.length;};
 if (plan.scope.fromDate) bodyDates.push('m.received_at >= '+coverageBind(plan.scope.fromDate+'T00:00:00.000Z')+'::timestamptz');
 if (plan.scope.toDate) bodyDates.push('m.received_at < ('+coverageBind(plan.scope.toDate+'T00:00:00.000Z')+"::timestamptz + interval '24 hours')");
 const bodyFilter=bodyDates.length?' FILTER (WHERE '+bodyDates.join(' AND ')+')':'';
 // Counts cover whole stored folders. Body completeness only covers selected dates.
 // Page retrieval never loads the archive into JS.
 const coverageSql=`SELECT count(*)::int AS folders,
 count(*) FILTER (WHERE f.history_complete AND f.fresh_complete)::int AS complete,
 CASE WHEN count(*) FILTER (WHERE f.synced_at IS NULL)>0 THEN NULL ELSE min(f.synced_at) END AS last_sync,
 COALESCE(sum(s.messages),0)::bigint AS messages,
 min(s.oldest) AS oldest,
 COALESCE(bool_or(s.body_incomplete),false) AS body_incomplete
 FROM a2z_private.mail_search_folders f LEFT JOIN LATERAL
 (SELECT count(*) AS messages,min(m.received_at) AS oldest,bool_or(NOT m.body_complete)${bodyFilter} AS body_incomplete
 FROM a2z_private.mail_search_messages m WHERE m.mailbox_key=f.mailbox_key AND m.path=f.path) s ON true
 WHERE f.mailbox_key=$1${folderClause}`;
 const [page,summary]=await Promise.all([query(plan.sql,plan.params),query(coverageSql,coverageParams)]);
 const stats=summary.rows[0]||{};
 const folders=Number(stats.folders)||0,complete=Number(stats.complete)||0;
 const lastSync=stats.last_sync?new Date(stats.last_sync).toISOString():null;
 const reason=!folders||complete<folders?'index-incomplete':!lastSync||now()-Date.parse(lastSync)>15*60*1000?'index-stale':plan.bodyQuery&&stats.body_incomplete?'body-incomplete':null;
 const rows=page.rows.slice(0,plan.pageSize);
 const last=rows.at(-1);
 const next=page.rows.length>plan.pageSize&&last?Buffer.from(JSON.stringify({binding:plan.binding,at:new Date(last.received_at).toISOString(),id:last.id})).toString('base64url'):null;
 return {mail:rows.map(row=>indexRowToMessage(row.data)),next,
  coverage:{messages:Number(stats.messages)||0,complete,folders,lastSync,coverageStart:complete<folders&&stats.oldest?new Date(stats.oldest).toISOString():null,errors:0},needsFallback:!!reason,reason};
}
