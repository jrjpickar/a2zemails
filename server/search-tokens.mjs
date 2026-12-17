import {cleanText} from './text-sanitize.mjs';
import {fold} from '../src/mail-search-scope.mjs';

// Body preparation and token normalization for search v2. Pure functions, shared by
// index time (archive-index.mjs) and query time (archive-search.mjs). No user text reaches SQL here.
const PHONE=/(?<![\p{N}])(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}(?![\p{N}])/gu;
const PHONE_FULL=/^\+?[\d\s().-]+$/;
const EMAIL=/[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}/gu;
const EMAIL_FULL=/^[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}$/u;
const URL_RE=/https?:\/\/[^\s<>"'()]+|www\.[^\s<>"'()]+/giu;
const PART=/(?<![\p{L}\p{N}])[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)+(?![\p{L}\p{N}])/gu;
const PART_FULL=/^[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)+$/u;
const HISTORY=[
 /^\s*-{2,}\s*original message\s*-{2,}/i,
 /^\s*On\b.*\bwrote:\s*$/i,
];
const isPart=value=>/\p{L}/u.test(value)&&/\p{N}/u.test(value);

// Removes quoted history: '>' lines, and everything from a reply/forward marker onward.
export function visibleText(text) {
 const lines=String(text??'').split(/\r\n|\r|\n/),kept=[];
 for (let index=0;index<lines.length;index++) {
  const line=lines[index];
  if (HISTORY.some(pattern=>pattern.test(line))) break;
  // "From: ... / Sent: ..." header block that starts a forwarded or replied message.
  if (/^\s*From:\s/i.test(line)&&lines.slice(index+1,index+5).some(next=>/^\s*(Sent|Date):\s/i.test(next))) break;
  if (/^\s*>/.test(line)) continue;
  kept.push(line);
 }
 return kept.join('\n');
}

function emailParts(address) {
 const [local,domain]=address.split('@');
 const parts=local.split(/[._%+-]+/).filter(Boolean);
 const labels=domain.split('.').slice(0,-1);
 return {local,parts,domain,labels};
}

// Normalized tokens appended to indexed text so that phone numbers, email parts, URL parts
// and part numbers match in every written form. Input is folded here.
export function extraTokens(text) {
 const value=fold(cleanText(String(text??'')));
 const tokens=new Set();
 for (const match of value.matchAll(PHONE)) {
  const digits=match[0].replace(/\D/g,'');
  if (digits.length>=10) tokens.add(digits.slice(-10));
 }
 for (const match of value.matchAll(EMAIL)) {
  const {local,parts,domain,labels}=emailParts(match[0]);
  tokens.add(local);
  for (const part of parts) tokens.add(part);
  tokens.add(domain);
  for (const label of labels) tokens.add(label);
 }
 for (const match of value.matchAll(URL_RE)) {
  const raw=match[0].startsWith('www.')?'http://'+match[0]:match[0];
  let url;
  try {url=new URL(raw);} catch {continue;}
  const host=url.hostname;
  if (!host) continue;
  tokens.add(host);
  for (const label of host.split('.')) if (label) tokens.add(label);
  for (const segment of url.pathname.split('/').filter(Boolean)) {
   const decoded=fold(decodeURIComponent(segment).replace(/[^\p{L}\p{N}-]+/gu,' ')).trim();
   if (decoded) tokens.add(decoded.replace(/\s+/g,'-'));
  }
 }
 for (const match of value.matchAll(PART)) {
  const part=match[0];
  if (!isPart(part)) continue;
  tokens.add(part.replace(/-/g,''));
  for (const segment of part.split('-')) tokens.add(segment);
 }
 return [...tokens].filter(token=>token&&!/[\s\n]/.test(token)).join(' ');
}

// Returns {text, truncated}. Text is folded, quoted history removed, whitespace collapsed,
// capped at `cap` characters on a word boundary. Normalized tokens follow a newline and do
// not count toward the cap. truncated=true only when visible text was cut.
export function prepareBody(text,{cap=20000}={}) {
 let body=fold(visibleText(cleanText(String(text??'')))).replace(/\s+/g,' ').trim();
 let truncated=false;
 if (body.length>cap) {
  let cut=body.slice(0,cap);
  const space=cut.lastIndexOf(' ');
  if (space>cap*0.5) cut=cut.slice(0,space);
  // Never end on a high surrogate.
  if (/[\uD800-\uDBFF]$/.test(cut)) cut=cut.slice(0,-1);
  body=cut.trimEnd();
  truncated=true;
 }
 const extras=extraTokens(body);
 return {text:extras?body+'\n'+extras:body,truncated};
}

// Query-side pieces. Returns {groups}: groups are OR-ed; pieces inside a group are AND-ed.
// Each piece is letters/digits only, with prefix=true when it is at least 3 characters.
// Phone, email and part-number forms match their normalized (exact) tokens.
export function queryPieces(term) {
 const value=fold(cleanText(String(term??''))).trim();
 if (!value) return {groups:[]};
 if (EMAIL_FULL.test(value)) {
  const {parts,labels}=emailParts(value);
  return {groups:[[...new Set([...parts,...labels])].filter(Boolean).map(text=>({text:alnum(text),prefix:false})).filter(piece=>piece.text)]};
 }
 const digits=value.replace(/\D/g,'');
 if (PHONE_FULL.test(value)&&digits.length>=10&&digits.length<=11) return {groups:[[{text:digits.slice(-10),prefix:false}]]};
 if (PART_FULL.test(value)&&isPart(value)) {
  const segments=value.split('-').map(alnum).filter(Boolean).map(text=>({text,prefix:false}));
  return {groups:[[{text:alnum(value),prefix:false}],segments]};
 }
 const bare=value.replace(/^https?:\/\//,'').replace(/^www\./,'');
 const pieces=bare.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
 return {groups:pieces.length?[pieces.map(text=>({text,prefix:text.length>=3}))]:[]};
}

function alnum(value) {
 return String(value).replace(/[^\p{L}\p{N}]/gu,'');
}

// Builds a to_tsquery('simple') expression from queryPieces groups. Safe: only letters and
// digits reach the expression. Still pass it as a bound parameter, never concatenated into SQL.
export function tsQueryText(groups) {
 return groups
  .map(group=>group.map(({text,prefix})=>({text:alnum(text),prefix})).filter(piece=>piece.text))
  .filter(group=>group.length)
  .map(group=>'('+group.map(({text,prefix})=>text+(prefix?':*':'')).join(' & ')+')')
  .join(' | ');
}

