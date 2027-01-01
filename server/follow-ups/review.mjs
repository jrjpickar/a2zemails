import {createHash} from 'node:crypto';
import {getStore} from '@netlify/blobs';
import {findLeadDuplicates,checkFollowUpStage} from '../bid-import.mjs';
import {renderFollowUpTemplate} from '../../src/proposal-follow-up-templates.mjs';
import {proposalFollowUpStarters} from '../../src/proposal-follow-up-starters.mjs';

const hash=value=>createHash('sha256').update(value).digest('hex');
const address=/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
const messageId=/^<[^<>\s]+>$/;
const cleanEmail=value=>String(value||'').trim().toLowerCase();
const split=value=>String(value||'').split(/[,;]/).map(cleanEmail).filter(v=>address.test(v));
const fail=(status,error)=>({status,error});
const encode=(id,gc)=>Buffer.from(JSON.stringify([id,gc])).toString('base64url');
function decode(id) {
 if(typeof id!=='string'||id.length>1500||!/^[A-Za-z0-9_-]+$/.test(id)) return null;
 try {
  const [source,gc]=JSON.parse(Buffer.from(id,'base64url').toString());
  if(typeof source!=='string'||!/^.{1,1024}:\d+:\d+$/u.test(source)||/[\r\n\x00]/.test(source)||!address.test(gc)||encode(source,gc)!==id) return null;
  return {source,gc};
 } catch {return null;}
}
function draftId(mailbox,id) {
 const h=hash(mailbox+'\n'+id).slice(0,32).split('');
 h[12]='5';h[16]=((parseInt(h[16],16)&3)|8).toString(16);
 const s=h.join('');return [s.slice(0,8),s.slice(8,12),s.slice(12,16),s.slice(16,20),s.slice(20)].join('-');
}
// Require a proposal signal and derive only a search term. Desk checks establish the actual link.
export function proposalReviewHint(row) {
 const subject=String(row?.subject||'').trim();
 if(!subject||/^(?:re|fw|fwd)\s*:/i.test(subject)) return '';
 const files=(row.attachments||[]).filter(f=>/\.pdf$/i.test(f.name||''));
 const file=files.find(f=>/(?:a2z|demolition|demo).*(?:proposal|bid)|(?:proposal|bid).*(?:a2z|demolition|demo)/i.test(f.name));
 const strong=/(?:a2z|demolition|demo).*(?:proposal|bid)|(?:proposal|bid).*(?:a2z|demolition|demo)/i.test(subject);
 const generic=files.find(f=>/\b(?:proposal|bid)\b/i.test(f.name||''));
 if(!file&&!strong&&!(generic&&/\b(?:proposal|bid)\b/i.test(subject))) return '';
 const strip=value=>value.replace(/\.pdf$/i,'').replace(/[_|]+/g,' ')
  .replace(/\b(?:a2z(?: construction services)?|demolition|demo|proposal|bid|estimate|quote)\b/gi,' ')
  .replace(/^[\s:|_–—-]+|[\s:|_–—-]+$/g,'').replace(/\s+/g,' ').trim();
 const raw=strip(subject)||strip((file||generic)?.name||'');
 return raw.slice(0,300);
}
function sourceShape(row) {
 return {id:row.id,folder:'Sent',subject:row.subject,date:row.sentAt||row.date,from:row.from||'',messageId:row.messageId||'',excerpt:''};
}
function cursorValue(value) {
 if(value==null) return {};
 if(typeof value!=='string'||!/^\d+:\d+$/.test(value)) throw new TypeError('Invalid review cursor.');
 const [generation,before]=value.split(':');
 if(!Number.isSafeInteger(Number(before))||Number(before)<1) throw new TypeError('Invalid review cursor.');
 return {generation,before:Number(before)};
}
async function limitedMap(items,fn) {
 const result=new Array(items.length);let next=0;
 await Promise.all(Array.from({length:Math.min(3,items.length)},async()=>{
  while(next<items.length) {const i=next++;result[i]=await fn(items[i]);}
 }));
 return result;
}
export async function handleProposalFollowUpReview({email,actor=email,mailbox,env,input,preferences,store,fetcher=fetch,
 findMatches=findLeadDuplicates,stageCheck=checkFollowUpStage,alreadyScheduled=async()=>false,now=Date.now}) {
 email=cleanEmail(email);actor=cleanEmail(actor);
 if(!address.test(email)||!address.test(actor)) return fail(403,'Mailbox access is required.');
 store ||= getStore({name:'proposal-follow-up-review',consistency:'strong'});
 const prefix=hash(email)+'/';
 const stateKey=id=>prefix+hash(id);
 const readState=async id=>(await store.getWithMetadata(stateKey(id),{type:'json'}))||null;
 async function writeState(id,value,current) {
  return store.setJSON(stateKey(id),value,current?.etag?{onlyIfMatch:current.etag}:{onlyIfNew:true});
 }
 async function inspect(row,gc) {
  const hint=proposalReviewHint(row);
  if(!hint||!split(row.to).includes(gc)) return null;
  if(row.messageId&&await alreadyScheduled(row.messageId)) return null;
  const id=encode(row.id,gc);
  let result;
  try {result=await findMatches({email:actor,input:{projectName:hint,contactEmail:gc},env,fetcher});}
  catch {result={status:502};}
  if(result.status===403) return null;
  const matches=[];
  if(result.status===200) {
   const candidates=(result.matches||[]).filter(m=>m.source==='opportunity'&&/^[A-Za-z0-9_-]{1,128}$/.test(m.id||''));
   for(const m of candidates.slice(0,8)) {
    let stage;
    try {stage=await stageCheck({env,fetcher,proposal:{opportunityId:m.id,gcEmail:gc},requestedBy:actor});}
    catch {continue;}
    // Never return opportunity names or identifiers without a positive permission check.
    if(stage?.authorized!==true) continue;
    matches.push({id:m.id,name:m.projectName||m.name||hint,stage:stage.stageName||m.pipelineStage||m.stage||'',status:stage.status,reason:typeof stage.reason==='string'?stage.reason.slice(0,100):''});
   }
  }
  const state=await readState(id);
  let activity={status:'unknown',reason:'Mailbox activity could not be verified.'};
  if(messageId.test(row.messageId||'')) {
   try {
    const value=await mailbox.threadActivity({messageIds:[row.messageId],mailbox:email,gcEmail:gc,since:row.sentAt||row.date,subject:row.subject});
    if(value?.status==='stop'&&value.manualFollowUp) activity={status:'manual-follow-up'};
    else if(value?.status==='stop'&&value.replied) activity={status:'replied'};
    else if(value?.status==='stop') activity={status:'stopped'};
    else if(value?.status==='clear') activity={status:'unanswered'};
    else if(value?.reason) activity={status:'unknown',reason:String(value.reason).slice(0,200)};
   } catch {}
  }
  const saved=state?.data||{};
  const disposition=saved.disposition==='deferred'&&Date.parse(saved.until)<=now()?'':saved.disposition||'';
  return {id,source:sourceShape(row),gc,matches,activity:activity.status,uncertain:matches.length!==1||result.status!==200||Boolean(result.partial)||(result.matches||[]).length>8||Boolean(matches.length===1&&(result.matches||[]).find(m=>m.id===matches[0].id)?.reason&&!['same_address_company','same_address','same_project_name'].includes((result.matches||[]).find(m=>m.id===matches[0].id)?.reason)),
   reason:activity.reason||((result.status!==200)?'Estimating Desk could not be checked.':matches.length!==1?'No unique authorized opportunity match.':result.partial?'Some opportunity checks were unavailable.':matches[0]?.status!=='eligible'?'The opportunity is not currently in Proposal Sent.':''),
   disposition,until:saved.until||'',draftId:saved.draftId||'',draftState:saved.draftState||'',canDraft:messageId.test(row.messageId||'')&&activity.status==='unanswered'&&matches.some(m=>m.status==='eligible')};
 }
 if(!input||input.operation==='scan') {
  let cursor;
  try {cursor=cursorValue(input?.cursor);} catch(e) {return fail(400,e.message);}
  const folders=await mailbox.exportFolders();
  const sent=folders.find(f=>f.folder==='Sent');
  if(!sent) return fail(503,'The Sent folder could not be found.');
  const page=await mailbox.messagePage(sent.path,{...cursor,limit:40});
  if(page.resetRequired) return fail(409,'The Sent folder changed. Refresh the review queue.');
  const cutoff=now()-7*86400000;
  const selected=[];let count=0,lastIndex=-1;
  for(let i=0;i<(page.messages||[]).length;i++) {
   const row=page.messages[i];
   if(Date.parse(row.sentAt||row.date)<=cutoff&&proposalReviewHint(row)&&row.id.startsWith(sent.path+':')) {
    const recipients=split(row.to);
    if(recipients.length&&recipients.length<=4) {
     const unique=[...new Set(recipients)];
     if(count+unique.length>6&&count) break;
     selected.push({row,recipients:unique});count+=unique.length;
    }
   }
   lastIndex=i;
   if(selected.length>=6) break;
  }
  const pairs=selected.flatMap(({row,recipients})=>recipients.map(gc=>({row,gc})));
  const rows=await limitedMap(pairs,({row,gc})=>inspect(row,gc));
  const candidates=rows.filter(x=>x&&!['replied','manual-follow-up','stopped'].includes(x.activity));
  let next=null;
  if(lastIndex>=0&&lastIndex<(page.messages||[]).length-1) next=page.uidValidity+':'+Number(page.messages[lastIndex].id.split(':').at(-1));
  else if(page.hasMore&&page.next) next=page.uidValidity+':'+page.next;
  return {status:200,candidates,next};
 }
 if(!['create-draft','recover-draft','defer','dismiss','restore'].includes(input.operation)) return fail(400,'Unknown review action.');
 const ref=decode(input.id);
 if(!ref) return fail(400,'Invalid review item.');
 const folders=await mailbox.exportFolders();
 const sent=folders.find(f=>f.folder==='Sent');
 if(!sent||ref.source.replace(/:\d+:\d+$/,'')!==sent.path) return fail(404,'This proposal is no longer available for review.');
 const row=await mailbox.messageInfo(ref.source,true);
 if(!row||row.id!==ref.source||!split(row.to).includes(ref.gc)||!proposalReviewHint(row)||
    !(Date.parse(row.sentAt||row.date)<=now()-7*86400000)) return fail(404,'This proposal is no longer available for review.');
 const item=await inspect(row,ref.gc);
 if(!item) return fail(403,'This proposal is not available to this user.');
 const current=await readState(item.id);
 if(!['create-draft','recover-draft'].includes(input.operation)) {
  const disposition=input.operation==='defer'?'deferred':input.operation==='dismiss'?'dismissed':'';
  const value={...current?.data,disposition,until:disposition==='deferred'?new Date(now()+7*86400000).toISOString():''};
  const written=await writeState(item.id,value,current);
  if(written?.modified===false) return fail(409,'This review changed. Refresh and try again.');
  return {status:200,item:{...item,disposition,until:value.until}};
 }
 if(!item.canDraft||['dismissed','deferred'].includes(item.disposition)) return fail(409,'This proposal needs review before a draft can be created.');
 const selection=typeof input.selection==='string'?input.selection:'';
 const match=selection?item.matches.find(m=>m.id===selection&&m.status==='eligible'):!item.uncertain&&item.matches.length===1&&item.matches[0].status==='eligible'?item.matches[0]:null;
 if(!match) return fail(409,'Select an authorized, eligible opportunity first.');
 const id=draftId(email,item.id);
 if(current?.data?.opportunityId&&current.data.opportunityId!==match.id) return fail(409,'An editable draft already belongs to another opportunity selection.');
 const old=current?.data;
 if(old?.draftState) {
  const existing=await preferences.loadDraft(id);
  if(existing) {
   if(old.draftState==='creating') await writeState(item.id,{...old,draftState:'created'},current);
   return {status:200,draftId:id};
  }
  if(old.draftState==='created') return fail(409,'The follow-up draft was already created and is no longer in Drafts.');
  if(input.operation!=='recover-draft') return fail(409,'Draft creation was interrupted. Use Recover interrupted draft to retry.');
 } else if(input.operation==='recover-draft') return fail(409,'There is no interrupted draft to recover.');
 // Reserve the selection before creating the draft so concurrent reviewers cannot choose different matches.
 const value={...old,disposition:'',until:'',draftId:id,opportunityId:match.id,draftState:'creating'};
 const reservation=await writeState(item.id,value,current);
 if(reservation?.modified===false) return fail(409,'This review changed. Refresh and try again.');
 const body=renderFollowUpTemplate(proposalFollowUpStarters[0].body,{projectName:match.name,requestedBy:actor,senderName:actor.split('@')[0].replace(/[._-]+/g,' ').replace(/\b\w/g,c=>c.toUpperCase())});
 // Only RFC threading headers can contribute references. Unfold continuation lines first.
 const unfolded=String(row.headers||'').replace(/\r?\n[ \t]+/g,' ');
 const refs=unfolded.split(/\r?\n/).filter(line=>/^(?:references|in-reply-to)\s*:/i.test(line))
  .flatMap(line=>[...line.matchAll(/<[^<>\s]+>/g)].map(m=>m[0])).filter(x=>x!==row.messageId).slice(-29);
 const saved=await preferences.saveDraft({id,to:ref.gc,cc:'',bcc:'',subject:row.subject,
  body,includeSignature:false,parent:{project:match.name,headers:{messageId:row.messageId,references:refs}}},
  {createOnly:true});
 if(!saved&&!await preferences.loadDraft(id)) return fail(409,'The draft could not be created. Refresh and recover it.');
 const latest=await readState(item.id);
 if(latest?.data?.opportunityId===match.id) await writeState(item.id,{...latest.data,draftState:'created'},latest);
 return {status:200,draftId:id};
}
