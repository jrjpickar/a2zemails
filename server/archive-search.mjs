import {createHash} from 'node:crypto';
import {fold,searchTerms,splitNegation} from '../src/mail-search-scope.mjs';
import {searchIndex,indexRowToMessage} from './index-search.mjs';
import {cleanText} from './text-sanitize.mjs';
import {queryPieces,tsQueryText} from './search-tokens.mjs';
import {searchMode} from './search-mode.mjs';

const hash=value=>createHash('sha256').update(value).digest('hex');
const literal=value=>'%'+value.replace(/[\\%_]/g,'\\$&')+'%';
const ESCAPE=" ESCAPE E'\\\\'";
// Each expression matches a 005a/003 trigram index so plain-text Search can use BitmapOr.
const TEXT_FIELDS=["(m.terms->>'subject')","(m.terms->>'from')","(m.terms->>'to')","(m.terms->>'body')","(m.terms->>'project')","((m.terms->'attachment')::text)"];
// Search v2 columns for the same qualifiers. Body search uses the GIN tsvector index on m.body.
const V2_FIELDS=['m.subject','m.sender','m.recipients','m.project','m.attachments'];
const V2_COLUMN={subject:'m.subject',from:'m.sender',to:'m.recipients',project:'m.project',attachment:'m.attachments'};
const OLD_TABLE='mail_search_messages',V2_TABLE='mail_search_v2';
const DOMAIN_TERM=/^[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+$/u;
// v2 only: a phone written with spaces or punctuation is one term. Collapse it to digits before
// splitting on whitespace, so "(555) 123-4567" matches the normalized 10-digit token.
const PHONE_IN_QUERY=/(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}/g;
const collapsePhones=text=>text.replace(PHONE_IN_QUERY,match=>{const digits=match.replace(/\D/g,'');return digits.length>=10&&digits.length<=11?digits:match;});
const invalidCursor=()=>new TypeError('Invalid search page. Start the search again.');

// Body predicate for v2. Only letters/digits from queryPieces reach the tsquery text, and it is
// always a bound parameter. Quoted phrases use phraseto_tsquery and never prefix-match.
function v2BodyPredicate(value,quoted,bind) {
 if (quoted) {
  const phrase=cleanText(value).trim();
  if (!/[\p{L}\p{N}]/u.test(phrase)) return 'FALSE';
  return "(to_tsvector('simple',m.body) @@ phraseto_tsquery('simple',"+bind(phrase)+"))";
 }
 const tsquery=tsQueryText(queryPieces(value).groups);
 // Indexed domains and hosts are one lexeme (example.test), so a dotted term also matches exactly.
 const parts=[];
 if (tsquery) parts.push("(to_tsvector('simple',m.body) @@ to_tsquery('simple',"+bind(tsquery)+"))");
 if (DOMAIN_TERM.test(value)) parts.push("(to_tsvector('simple',m.body) @@ phraseto_tsquery('simple',"+bind(value)+"))");
 return parts.length?'('+parts.join(' OR ')+')':'FALSE';
}

// Search v2 row to the same data shape the old table stored, so indexRowToMessage is unchanged.
// Flags come from the starred/unread columns; the stored flags list is ignored.
export function v2RowData(row) {
 const meta=row.meta&&typeof row.meta==='object'?row.meta:{};
 const flags=[];
 if (!row.unread) flags.push('\\Seen');
 if (row.starred) flags.push('\\Flagged');
 return {...meta,id:row.id,folder:row.folder,subject:meta.subject??row.subject,date:meta.date||new Date(row.received_at).toISOString(),flags};
}

export function buildArchiveSearch(email,input,{mode='old'}={}) {
 searchIndex([],input); // Shared strict query/scope validation.
 const v2=mode==='v2';
 const table=v2?V2_TABLE:OLD_TABLE;
 const scope=input.scope||{};
 const pageSize=input.pageSize??100;
 if (!Number.isInteger(pageSize)||pageSize<1||pageSize>200) throw new TypeError('Search page size must be between 1 and 200.');
 const mailboxKey=hash(email.trim().toLowerCase());
 // Mode-independent binding: a cursor stays valid when the read table switches.
 const binding=hash(JSON.stringify([mailboxKey,input.query,scope.folder||'',scope.field||'text',scope.fromDate||'',scope.toDate||'']));
 const params=[mailboxKey];
 const bind=value=>{params.push(value);return '$'+params.length;};
 const where=['m.mailbox_key=$1'];
 if (scope.folder) where.push('f.folder='+bind(scope.folder));
 if (scope.fromDate) where.push('m.received_at >= '+bind(scope.fromDate+'T00:00:00.000Z')+'::timestamptz');
 if (scope.toDate) where.push("m.received_at < ("+bind(scope.toDate+'T00:00:00.000Z')+"::timestamptz + interval '24 hours')");
 let bodyQuery=false,negatedBodyQuery=false;
 for (const raw of searchTerms(v2?collapsePhones(input.query):input.query)) {
  const {negated,term}=splitNegation(raw);
  const match=term.match(/^(from|to|subject|project|date|attachment|is):(.*)$/i);
  const key=match?.[1].toLowerCase()||scope.field||'text';
  const quoted=/"/.test(match?.[2]??term);
  const value=fold((match?.[2]??term).replaceAll('"','').trim());
  if (!value) continue;
  let predicate;
  if (key==='is') predicate=value==='starred'?'m.starred':value==='unread'?'m.unread':value==='read'?'NOT m.unread':'TRUE';
  else if (v2) {
   bodyQuery ||= key==='body'||key==='text';
   negatedBodyQuery ||= negated&&(key==='body'||key==='text');
   if (key==='body') predicate=v2BodyPredicate(value,quoted,bind);
   else if (key==='text') {
    const like=bind(literal(value));
    predicate=V2_FIELDS.map(column=>'('+column+' LIKE '+like+ESCAPE+')').join(' OR ')+' OR '+v2BodyPredicate(value,quoted,bind);
    predicate='('+predicate+')';
   }
   else if (key==='date') predicate="(to_char(m.received_at AT TIME ZONE 'UTC','YYYY-MM-DD') LIKE "+bind(literal(value))+ESCAPE+')';
   else predicate='('+V2_COLUMN[key]+' LIKE '+bind(literal(value))+ESCAPE+')';
  }
  else {
   const parameter=bind(literal(value));
   if (key==='attachment') predicate="EXISTS (SELECT 1 FROM jsonb_array_elements_text(COALESCE(m.terms->'attachment','[]'::jsonb)) AS attachment(name) WHERE name LIKE "+parameter+" ESCAPE E'\\\\')";
   else {
    bodyQuery ||= key==='body'||key==='text';
    negatedBodyQuery ||= negated&&(key==='body'||key==='text');
    // Plain text ORs the indexed fields with one shared parameter (no search_text copy).
    predicate=key==='text'?TEXT_FIELDS.map(column=>'('+column+' LIKE '+parameter+" ESCAPE E'\\\\')").join(' OR '):"(m.terms->>'"+key+"') LIKE "+parameter+" ESCAPE E'\\\\'";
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
 const select=v2?'SELECT m.meta,m.subject,m.starred,m.unread,f.folder,m.received_at,m.id':'SELECT m.data,m.received_at,m.id';
 const sql=`${select} FROM a2z_private.${table} m
 JOIN a2z_private.mail_search_folders f ON f.mailbox_key=m.mailbox_key AND f.path=m.path
 WHERE ${where.join(' AND ')} ORDER BY m.received_at DESC,m.id DESC LIMIT ${bind(pageSize+1)}`;
 return {sql,params,pageSize,binding,bodyQuery,scope,mailboxKey,mode:v2?'v2':'old',table};
}

export async function searchArchive({email,input,query,now=Date.now}) {
 const mode=await searchMode({query});
 const plan=buildArchiveSearch(email,input,{mode});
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
 FROM a2z_private.${plan.table} m WHERE m.mailbox_key=f.mailbox_key AND m.path=f.path) s ON true
 WHERE f.mailbox_key=$1${folderClause}`;
 const [page,summary]=await Promise.all([query(plan.sql,plan.params),query(coverageSql,coverageParams)]);
 const stats=summary.rows[0]||{};
 const folders=Number(stats.folders)||0,complete=Number(stats.complete)||0;
 const lastSync=stats.last_sync?new Date(stats.last_sync).toISOString():null;
 const reason=!folders||complete<folders?'index-incomplete':!lastSync||now()-Date.parse(lastSync)>15*60*1000?'index-stale':plan.bodyQuery&&stats.body_incomplete?'body-incomplete':null;
 const rows=page.rows.slice(0,plan.pageSize);
 const last=rows.at(-1);
 const next=page.rows.length>plan.pageSize&&last?Buffer.from(JSON.stringify({binding:plan.binding,at:new Date(last.received_at).toISOString(),id:last.id})).toString('base64url'):null;
 return {mail:rows.map(row=>indexRowToMessage(plan.mode==='v2'?v2RowData(row):row.data)),next,
  coverage:{messages:Number(stats.messages)||0,complete,folders,lastSync,coverageStart:complete<folders&&stats.oldest?new Date(stats.oldest).toISOString():null,errors:0},needsFallback:!!reason,reason};
}
