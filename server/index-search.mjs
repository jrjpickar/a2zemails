import {dateOnly} from '../src/mail-search-scope.mjs';
import {matchProject,searchMail} from '../src/model.mjs';

// Instant inbox search over the mail index. Uses the same qualifiers, accent folding and negation as the
// browser filter, so index hits and live IMAP hits agree. Body matching covers the stored preview only;
// the live IMAP scan covers the full body.
const flag = (row,name) => (row.flags||[]).includes(name);

export function indexRowToMessage(row) {
 const attachments = (row.attachments||[]).map(file=>({name:file.name,type:file.type,size:file.size,part:file.part}));
 return {
  id:row.id,thread:row.inReplyTo||row.messageId||row.id,name:row.fromName||row.from||'Unknown sender',company:'',
  subject:row.subject||'(No subject)',body:row.preview||'',needsBody:true,date:row.date||new Date(0).toISOString(),
  from:row.from||'',to:row.to||'',cc:row.cc||'',bcc:row.folder==='Sent'?(row.bcc||''):'',category:row.category||'General',project:matchProject(row.subject||''),
  folder:row.folder,unread:!flag(row,'\\Seen'),star:flag(row,'\\Flagged'),
  files:attachments.map(file=>file.name),attachments,
  headers:{messageId:row.messageId||'',references:[row.inReplyTo].filter(Boolean)},
 };
}

export function searchIndex(rows,input,{limit=300}={}) {
 const {query,scope}=input||{};
 if (typeof query!=='string'||!query.trim()||query.length>512||/[\x00-\x1f\x7f]/.test(query)) throw new TypeError('Enter a mailbox search of up to 512 characters.');
 if (scope!==undefined&&(!scope||typeof scope!=='object'||Array.isArray(scope))) throw new TypeError('Invalid search filters.');
 const {folder='',field='text',fromDate:from,toDate:to}=scope||{};
 if (typeof folder!=='string'||folder.length>1024||/[\x00-\x1f\x7f]/.test(folder)||!['text','subject','from','body'].includes(field)) throw new TypeError('Invalid search filters.');
 if ((from!==undefined&&!dateOnly(from))||(to!==undefined&&!dateOnly(to))||(from&&to&&from>to)) throw new TypeError('Choose a valid date range. The end date must be on or after the start date.');
 const mail=[];
 for (const row of rows) {
  if (row.deleted||(folder&&row.folder!==folder)) continue;
  const day=String(row.date||'').slice(0,10);
  if ((from&&day<from)||(to&&day>to)) continue;
  const message=indexRowToMessage(row);
  if (searchMail(message,query,field)) mail.push(message);
 }
 mail.sort((a,b)=>Date.parse(b.date)-Date.parse(a.date));
 return {mail:mail.slice(0,limit),total:mail.length};
}

// Coverage the browser shows so an incomplete index never reads as "no matches".
export function indexCoverage(status) {
 const folders=status?.folders||[];
 return {
  messages:folders.reduce((sum,item)=>sum+(item.count||0),0),
  complete:folders.filter(item=>item.complete).length,
  folders:folders.length,
  lastSync:status?.lastSync||null,
  coverageStart:status?.coverageStart||null,
  errors:(status?.syncErrors||[]).length,
 };
}
