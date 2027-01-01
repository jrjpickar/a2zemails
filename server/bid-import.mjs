import {duplicateQueries,mergeDuplicateMatches} from './duplicate-queries.mjs';
import {createHash} from 'node:crypto';
import {bidLeadConfig,bidReportStore,readDesk,dayInCalifornia,qualify,dryRunBidLeads} from './bid-leads.mjs';

export const bidHeaders=[
 'Project Name','Job Address','PlanHub Link','Photos Link','Due Date','Company Name','First Name','Last Name','Email',
 'Client Phone Number','Temperature','Assigned User','Multiple GCs Bidding','Contact Type','Lead Type','Distance (mi)',
 'Size (SF)','Demo Scope Evidence','Source','Notes',
];
const hash=value=>createHash('sha256').update(value).digest('hex');
const leadId=entry=>hash(JSON.stringify([entry.project,entry.gc]));
export const bidAddress=lead=>[
 lead.street,lead.city,[lead.state,lead.zip].filter(Boolean).join(' '),
].filter(Boolean).join(', ');
const deskName=lead=>lead.contact_type==='general_contractor'?'General Contractor':lead.contact_type==='homeowner'?'Homeowner':'';
const source=entry=>/(^|@|\.)planhub\.com$/i.test(entry.sender||'')?'PlanHub':
 ['Email',entry.sender||'',entry.subject||''].filter(Boolean).join(' · ');

function quote(value) {
 let str=String(value??'');
 // Protect CSV importers that open exported files as spreadsheets.
 if (/^[\t\r\n]|^\s*[=+\-@]/.test(str)&&!/^\+1?\d{10}$/.test(str)) str="'"+str;
 return /["\r\n,]/.test(str)?'"'+str.replaceAll('"','""')+'"':str;
}

export function qualifiedBidCsv(entries) {
 const rows=entries.map(entry=>{
  const {lead}=entry;
  const [year,month,day]=lead.due_date.split('-');
  return [lead.project_name,bidAddress(lead),lead.planhub_link,lead.photos_link,
   month+'/'+day+'/'+year,lead.gc_company,lead.first_name,lead.last_name,lead.email,lead.phone,'','',
   entry.multipleGcsBidding?'Yes':'No',deskName(lead),lead.lead_type==='commercial_ti'?'Commercial TI':'Residential',
   entry.distance?.toFixed(1),lead.size_sf,lead.demo_scope_evidence,source(entry),''];
 });
 return '\uFEFF'+[bidHeaders,...rows].map(row=>row.map(quote).join(',')).join('\r\n')+'\r\n';
}

export async function qualifiedBids(email,store=bidReportStore(),date=new Date()) {
 const state=await store.get(hash(email.toLowerCase())+'/report',{type:'json'});
 if (!state?.complete) return null;
 const today=dayInCalifornia(date);
 return state.summary.leads.filter(entry=>entry.status==='qualified'&&entry.lead&&entry.project&&entry.gc&&
  qualify(entry.lead,today,entry.distance)[0]==='qualified');
}

export function bidImportSettings(env) {
 try {
  const url=new URL('/.netlify/functions/inbox-lead-booking',env.ESTIMATING_DESK_URL);
  const secret=env.ESTIMATING_DESK_IMPORT_SECRET?.trim();
  return url.protocol==='https:'&&!url.username&&!url.password&&secret?.length>=32?
   {url:url.href,duplicatesUrl:new URL('/.netlify/functions/inbox-lead-duplicates',url).href,
    optionsUrl:new URL('/.netlify/functions/inbox-lead-options',url).href,
    proposalSentUrl:new URL('/.netlify/functions/inbox-proposal-sent',url).href,
    followUpStageUrl:new URL('/.netlify/functions/inbox-follow-up-stage',url).href,secret}:null;
 } catch {return null;}
}

const singleKey=(email,id)=>'single/'+hash(JSON.stringify([email.toLowerCase(),id]));
const validMailId=id=>typeof id==='string'&&/^INBOX:\d{1,20}:[1-9]\d{0,9}$/i.test(id);
export async function oneEmailBids(email,id,store=bidReportStore(),date=new Date()) {
 if (!validMailId(id)) return null;
 const stored=await store.get(singleKey(email,id),{type:'json'});
 const batch=await qualifiedBids(email,store,date);
 const leads=new Map([...batch?.filter(entry=>entry.sourceMessageId===id)||[],...stored?.leads||[]]
  .filter(entry=>entry.status==='qualified'&&entry.project&&entry.gc&&qualify(entry.lead,dayInCalifornia(date),entry.distance)[0]==='qualified')
  .map(entry=>[leadId(entry),entry]));
 return batch||stored?[...leads.values()]:null;
}

export async function inspectBidEmail({email,id,mailbox,env,store=bidReportStore(),fetcher=fetch}) {
 if (!validMailId(id)) return {status:400,error:'Select an Inbox email.'};
 const metadata=await mailbox.messageInfo(id);
 if (!metadata||metadata.flags?.includes('\\Deleted')) return {status:404,error:'This email is no longer in the Inbox.'};
 if (!metadata.date||Date.parse(metadata.date)<Date.now()-30*86400000) {
  return {status:400,error:'This email is outside the 30-day bid scan window.'};
 }
 let state,version=0;
 const probe={
  async getWithMetadata(){return state?{data:state,etag:String(version)}:null;},
  async setJSON(_key,data){state=data;return {modified:true,etag:String(++version)};},
 };
 const summary=await dryRunBidLeads({
  email,mailbox:{recentInbox:async()=>[metadata],body:(...args)=>mailbox.body(...args)},
  config:bidLeadConfig(env),store:probe,fetcher,
 });
 if (summary.retryable&&summary.review.some(item=>item.reason==='waiting_for_hermes')) return {status:200,waiting:true,counts:summary.counts,reasons:summary.reasons};
 await store.setJSON(singleKey(email,id),{leads:summary.leads,counts:summary.counts,reasons:summary.reasons});
 return {status:200,counts:summary.counts,reasons:summary.reasons};
}

export async function currentQualifiedBids(email,env,store=bidReportStore(),fetcher=fetch) {
 const entries=await qualifiedBids(email,store);
 if (!entries?.length) return entries;
 const {desk}=bidLeadConfig(env);
 if (!desk) throw new Error('Estimating Desk lookup is unavailable.');
 const {records}=await readDesk(desk,fetcher);
 const direct=new Set(records.map(item=>JSON.stringify([item.project,item.gc])));
 const groups=new Map();
 for (const {project,gc} of records) {
  if (!groups.has(project)) groups.set(project,new Set());
  if (gc) groups.get(project).add(gc);
 }
 return entries.filter(entry=>!direct.has(JSON.stringify([entry.project,entry.gc])))
  .map(entry=>({...entry,multipleGcsBidding:entry.multipleGcsBidding||
   [...(groups.get(entry.project)||[])].some(gc=>gc!==entry.gc)}));
}

export function bidPreview(entry) {
 const {lead}=entry;
 return {id:leadId(entry),project:lead.project_name||bidAddress(lead),address:bidAddress(lead),
  company:lead.gc_company,date:lead.due_date,contact:[lead.first_name,lead.last_name].filter(Boolean).join(' '),
  email:lead.email,phone:lead.phone,multipleGcs:entry.multipleGcsBidding};
}

export async function bookQualifiedBid({email,id,message,env,store=bidReportStore(),fetcher=fetch}) {
 const settings=bidImportSettings(env);
 const {desk}=bidLeadConfig(env);
 if (!settings||!desk) return {status:503,error:'Estimating Desk booking is not configured.'};
 if (typeof id!=='string'||!/^[a-f0-9]{64}$/.test(id)) return {status:400,error:'Invalid lead selection.'};
 const entries=message ? await oneEmailBids(email,message,store) : await qualifiedBids(email,store);
 const entry=entries?.find(value=>leadId(value)===id);
 if (!entry) return {status:404,error:'This lead is no longer qualified. Refresh the report.'};
 const {records}=await readDesk(desk,fetcher);
 if (records.some(item=>item.project===entry.project&&item.gc===entry.gc)) {
  return {status:409,error:'This project and GC are already on the Estimating Desk.'};
 }
 const key='booking/'+hash(desk.locationId+':'+id);
 const reserved=await store.setJSON(key,{status:'pending',at:new Date().toISOString()},{onlyIfNew:true});
 if (!reserved.modified) return {status:409,error:'A booking was already attempted. Check the Estimating Desk before trying again.'};
 const {lead}=entry;
 try {
  const result=await fetcher(settings.url,{
   method:'POST',headers:{Authorization:'Bearer '+settings.secret,'Content-Type':'application/json'},
   signal:AbortSignal.timeout(18000),
   body:JSON.stringify({
    requestedBy:email,id,locationId:desk.locationId,address:bidAddress(lead),projectName:lead.project_name||'',
    dueDate:lead.due_date,companyName:lead.gc_company,firstName:lead.first_name||'',lastName:lead.last_name||'',
    email:lead.email||'',phone:lead.phone||'',contactType:deskName(lead),planhubLink:lead.planhub_link||'',
    photosLink:lead.photos_link||'',multipleGcs:Boolean(entry.multipleGcsBidding||records.some(item=>item.project===entry.project&&item.gc&&item.gc!==entry.gc)),
   }),
  });
  if (result.status===409) {
   // The Desk found this address and company already booked; nothing was written.
   await store.delete(key);
   return {status:409,error:'This address and company are already on the Estimating Desk.'};
  }
  if ([400,401,403,404].includes(result.status)) {
   // The booking bridge performs these checks before dispatching any write.
   await store.delete(key);
   return {status:result.status===403?403:502,error:result.status===403?'This mailbox user has no Estimating Desk access.':'Estimating Desk booking could not be authorized. Check its configuration.'};
  }
  if (!result.ok||(await result.json()).ok!==true) throw new Error('Booking not confirmed');
  await store.setJSON(key,{status:'accepted',at:new Date().toISOString()},{onlyIfMatch:reserved.etag});
  return {status:202,accepted:true};
 } catch {
  // Keep the reservation if the remote side might already have acted.
  return {status:502,error:'Booking was not confirmed. Check the Estimating Desk before attempting another import.'};
 }
}

// ---- Create New Lead form (one email, edited by the user, submitted once) ----
const clean=(value,max=2000)=>typeof value==='string'?value.replace(/[\u0000-\u001f\u007f]/g,' ').trim().slice(0,max):'';
const httpsLink=value=>{
 if (!value) return '';
 try {const url=new URL(value);return url.protocol==='https:'&&!url.username&&!url.password?url.href:null;} catch {return null;}
};
const temperatures={cold:'Cold',warm:'Warm',hot:'Hot',vip:'VIP'};

export function manualLeadFields(input) {
 // Linked booking: the Desk copies address, project, due date and assignee from the parent opportunity.
 const linkId=typeof input?.linkToOpportunityId==='string'?input.linkToOpportunityId.trim():'';
 if (input?.linkToOpportunityId!==undefined&&!/^[A-Za-z0-9_:.-]{1,100}$/.test(linkId)) return {error:'Choose a valid opportunity to add this GC to.'};
 const lead={
  firstName:clean(input?.firstName,100),lastName:clean(input?.lastName,100),email:clean(input?.email,254).toLowerCase(),
  phone:clean(input?.phone,40),companyName:clean(input?.companyName,200),projectName:clean(input?.projectName,300),
  address:clean(input?.address,300),dueDate:clean(input?.dueDate,10),
  contactType:/^homeowner$/i.test(clean(input?.contactType,40))?'Homeowner':/^general contractor$/i.test(clean(input?.contactType,40))?'General Contractor':'',
  temperature:temperatures[clean(input?.temperature,10).toLowerCase()]||'',
  planhubLink:httpsLink(clean(input?.planhubLink,2000)),photosLink:httpsLink(clean(input?.photosLink,2000)),
 };
 const digits=lead.phone.replace(/\D/g,'');
 if (lead.phone) {
  if (!/^1?\d{10}$/.test(digits)) return {error:'Enter a 10-digit phone number.'};
  lead.phone='+1'+digits.slice(-10);
 }
 if (!lead.address&&!linkId) return {error:'Job address is required.'};
 if (!lead.companyName) return {error:'Company name is required.'};
 if (!linkId&&(!/^\d{4}-\d{2}-\d{2}$/.test(lead.dueDate)||Number.isNaN(Date.parse(lead.dueDate+'T00:00:00Z')))) return {error:'Enter a valid bid due date.'};
 if (lead.email&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(lead.email)) return {error:'Enter a valid email address.'};
 if (lead.planhubLink===null||lead.photosLink===null) return {error:'Links must start with https://.'};
 if (input?.multipleGcs!==undefined&&typeof input.multipleGcs!=='boolean') return {error:'Choose whether multiple GCs are bidding.'};
 if (linkId&&(input?.multipleGcs!==true||(input?.other_gcs?.length||0)>0||input?.allowDuplicate!==undefined)) return {error:'Adding a GC to an opportunity cannot be combined with other GCs or a duplicate override.'};
 const other=input?.other_gcs??[];
 if (!Array.isArray(other)||other.length>20) return {error:'Choose up to 20 additional GCs.'};
 if (other.length&&input?.multipleGcs!==true) return {error:'Select Multiple GCs bidding to add other GCs.'};
 const seen=new Set([lead.companyName.toLowerCase().replace(/\s+/g,' ')]),additional=[];
 const limits={contactId:64,companyName:120,firstName:60,lastName:60,email:160,phone:20,temperature:10};
 for (const gc of other) {
  if (!gc||typeof gc!=='object'||Array.isArray(gc)) return {error:'Choose a valid additional GC.'};
  if (Object.entries(gc).some(([key,value])=>!Object.hasOwn(limits,key)||typeof value!=='string'||value.length>limits[key]||/[\x00-\x1f\x7f]/.test(value))) return {error:'Additional GC details are invalid or too long.'};
  const row={contactId:clean(gc.contactId,64),companyName:clean(gc.companyName,120),firstName:clean(gc.firstName,60),
   lastName:clean(gc.lastName,60),email:clean(gc.email,160).toLowerCase(),phone:clean(gc.phone,20),temperature:temperatures[clean(gc.temperature,10).toLowerCase()]||''};
  if (!row.companyName||row.contactId&&!/^[A-Za-z0-9_-]{1,64}$/.test(row.contactId)) return {error:'Choose a valid additional GC.'};
  if (row.email&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(row.email)) return {error:'Enter a valid additional GC email address.'};
  const digits=row.phone.replace(/\D/g,'');
  if (row.phone&&!/^1?\d{10}$/.test(digits)) return {error:'Enter a 10-digit phone number for each additional GC.'};
  if (row.phone) row.phone='+1'+digits.slice(-10);
  if (!row.contactId&&!row.phone) return {error:'Choose an existing contact or enter a phone number for each additional GC.'};
  const key=row.companyName.toLowerCase().replace(/\s+/g,' ');
  if (seen.has(key)) return {error:'Each bidding GC must be different from the primary GC and the other GCs.'};
  seen.add(key);additional.push(row);
 }
 const assigned=clean(input?.assignedUserEmail,254).toLowerCase();
 if (assigned&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(assigned)) return {error:'Choose a valid assigned user.'};
 Object.assign(lead,{...(linkId?{linkToOpportunityId:linkId}:{}),multipleGcs:input?.multipleGcs===true,other_gcs:additional,...(assigned?{assignedUserEmail:assigned}:{})});
 return {lead};
}

// A proposal drafted by the Desk was sent: move its opportunity to Proposal Sent.
// The Desk ignores a repeat, so one quick retry after a server or network error is safe.
export async function markProposalSent({email,opportunityId,env,fetcher=fetch}) {
 const settings=bidImportSettings(env),{desk}=bidLeadConfig(env);
 if (!settings||!desk) return {status:'failed',error:'The Estimating Desk connection is not configured.'};
 const signal=AbortSignal.timeout(18000);
 for (let attempt=0;attempt<2&&!signal.aborted;attempt++) {
  try {
   const response=await fetcher(settings.proposalSentUrl,{method:'POST',headers:{Authorization:'Bearer '+settings.secret,'Content-Type':'application/json'},
    signal,body:JSON.stringify({requestedBy:email,locationId:desk.locationId,opportunityId})});
   if (response.status===403) return {status:'failed',error:'This user has no Estimating Desk access.'};
   const data=await response.json().catch(()=>null);
   if (response.ok&&data?.ok===true) return {status:data.moved===true?'moved':'unchanged'};
   if (response.status<500) break;
  } catch { /* Retry once, then report. */ }
 }
 return {status:'failed',error:'The Estimating Desk did not confirm the move.'};
}

export async function leadFormOptions({email,env,fetcher=fetch}) {
 const settings=bidImportSettings(env),{desk}=bidLeadConfig(env);
 if (!settings||!desk) return {status:503,error:'Estimating Desk lead options are not configured.'};
 try {
  const response=await fetcher(settings.optionsUrl,{method:'POST',headers:{Authorization:'Bearer '+settings.secret,'Content-Type':'application/json'},
   signal:AbortSignal.timeout(8000),body:JSON.stringify({requestedBy:email,locationId:desk.locationId})});
  if (response.status===403) return {status:403,error:'This signed-in user has no Estimating Desk access.'};
  if (!response.ok) throw new Error('Options unavailable');
  const data=await response.json(),users=[];
  for (const user of Array.isArray(data.users)?data.users:[]) {
   const address=clean(user?.email,254).toLowerCase();
   if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)&&!users.some(row=>row.email===address)) users.push({email:address,name:clean(user.name,160)||address});
  }
  const self=users.find(user=>user.email===email.trim().toLowerCase());
  if (!self) throw new Error('Signed-in user unavailable');
  return {status:200,users,self};
 } catch {return {status:503,error:'Lead options are unavailable. Check the Estimating Desk bridge update and try again.'};}
}

// Create New Lead: ask the Estimating Desk which of its opportunities (and
// bookings not yet in GHL) may already cover this lead.
export async function findLeadDuplicates({email,input,env,fetcher=fetch}) {
 const settings=bidImportSettings(env);
 const {desk}=bidLeadConfig(env);
 if (!settings||!desk) return {status:503,error:'The Estimating Desk duplicate check is not configured.'};
 const query={address:clean(input?.address,300),companyName:clean(input?.companyName,200),projectName:clean(input?.projectName,300)};
 const contactEmail=clean(input?.contactEmail,254).toLowerCase();
 if (!query.address&&!query.projectName) return {status:200,matches:[],checked:0};
 const probes=duplicateQueries(query);
 // The sender only needs asking once, with the original words.
 if (contactEmail) probes[0]={...probes[0],query:{...probes[0].query,contactEmail}};
 async function probe(item) {
  const result=await fetcher(settings.duplicatesUrl,{
   method:'POST',headers:{Authorization:'Bearer '+settings.secret,'Content-Type':'application/json'},
   signal:AbortSignal.timeout(15000),body:JSON.stringify({requestedBy:email,locationId:desk.locationId,...item.query}),
  });
  if (result.status===403) return {denied:true};
  const data=await result.json().catch(()=>null);
  if (!result.ok||!data||!Array.isArray(data.matches)) throw new Error('Duplicate check failed');
  return {matches:data.matches.map(deskMatch),checked:Math.max(0,Number(data.checked)||0),broader:item.broader};
 }
 // Authorize the original query before running broader checks.
 let first;
 try {first=await probe(probes[0]);}
 catch {return {status:502,error:'The Estimating Desk could not be checked for duplicates.'};}
 if (first.denied) return {status:403,error:'This mailbox user has no Estimating Desk access.'};
 const extra=await Promise.allSettled(probes.slice(1).map(probe));
 if (extra.some(item=>item.status==='fulfilled'&&item.value.denied)) return {status:403,error:'This mailbox user has no Estimating Desk access.'};
 const successful=[first,...extra.filter(item=>item.status==='fulfilled').map(item=>item.value)];
 return {status:200,matches:mergeDuplicateMatches(successful),checked:Math.max(...successful.map(item=>item.checked)),
  partial:extra.some(item=>item.status==='rejected')};
}

const text=(value,max)=>typeof value==='string'?value.slice(0,max):'';
const validCalendarDate=value=>/^\d{4}-\d{2}-\d{2}$/.test(value)&&
 Number.isFinite(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value;
const deskMatch=match=>({id:text(match?.id,100),source:text(match?.source,20),name:text(match?.name,300),projectName:text(match?.projectName,300),
 address:text(match?.address,300),company:text(match?.company,200),contact:text(match?.contact,200),stage:text(match?.stage,100),
 status:text(match?.status,20),reason:text(match?.reason,40),
 ...(match?.source==='opportunity'&&Object.hasOwn(match,'pipelineStage')?{
  pipelineStage:text(match.pipelineStage,100),
  value:typeof match.value==='number'&&Number.isFinite(match.value)?match.value:null,
  dueDate:validCalendarDate(text(match.dueDate,20))?match.dueDate:'',
 }:{})});

export async function bookManualLead({email,input,env,store=bidReportStore(),fetcher=fetch}) {
 const settings=bidImportSettings(env);
 const {desk}=bidLeadConfig(env);
 if (!settings||!desk) return {status:503,error:'Estimating Desk booking is not configured.'};
 const {lead,error}=manualLeadFields(input);
 if (error) return {status:400,error};
 lead.assignedUserEmail ||= email.trim().toLowerCase();
 // The same lead from the same user maps to one id, so a double click or a retry cannot book twice.
 const id=hash(JSON.stringify(['manual',email.toLowerCase(),lead.address.toLowerCase(),lead.companyName.toLowerCase(),
  lead.projectName.toLowerCase(),lead.dueDate,...(lead.linkToOpportunityId?[lead.linkToOpportunityId]:[])]));
 const key='booking/'+hash(desk.locationId+':'+id);
 const reserved=await store.setJSON(key,{status:'pending',at:new Date().toISOString()},{onlyIfNew:true});
 if (!reserved.modified) return {status:409,error:'This lead was already submitted. Check the Estimating Desk before trying again.'};
 try {
  const result=await fetcher(settings.url,{
   method:'POST',headers:{Authorization:'Bearer '+settings.secret,'Content-Type':'application/json'},
   signal:AbortSignal.timeout(18000),
   body:JSON.stringify({requestedBy:email,id,locationId:desk.locationId,
    ...lead,planhubLink:lead.planhubLink||'',photosLink:lead.photosLink||'',
    // The Desk refuses a same address + company booking unless the user confirmed it.
    ...(input?.allowDuplicate===true&&!lead.linkToOpportunityId?{allowDuplicate:true}:{})}),
  });
  if (result.status===409) {
   // Nothing was booked: free the reservation so a confirmed retry can go through.
   await store.delete(key);
   const data=await result.json().catch(()=>({}));
   const reason=['possible_duplicate','duplicate_check_failed'].includes(data?.reason)?data.reason:'possible_duplicate';
   return {status:409,reason,error:typeof data?.error==='string'?data.error.slice(0,300):'This lead may already be on the Estimating Desk.',
    matches:Array.isArray(data?.matches)?data.matches.slice(0,8).map(deskMatch):[]};
  }
  if ([400,401,403,404].includes(result.status)) {
   await store.delete(key);
   return {status:result.status===403?403:502,error:result.status===403?'This mailbox user has no Estimating Desk access.':'Estimating Desk booking could not be authorized. Check its configuration.'};
  }
  if (!result.ok||(await result.json()).ok!==true) throw new Error('Booking not confirmed');
  await store.setJSON(key,{status:'accepted',at:new Date().toISOString()},{onlyIfMatch:reserved.etag});
  return {status:202,accepted:true};
 } catch {
  return {status:502,error:'Booking was not confirmed. Check the Estimating Desk before submitting again.'};
 }
}

// A fresh Desk check is required before a follow-up can be sent or reviewed.
export async function checkFollowUpStage({env,fetcher=fetch,proposal,requestedBy=proposal?.requestedBy}) {
 const settings=bidImportSettings(env), {desk}=bidLeadConfig(env);
 if (!settings||!desk||!proposal?.opportunityId||!requestedBy) return {status:'hold',reason:'desk_unavailable',authorized:false};
 try {
  const response=await fetcher(settings.followUpStageUrl,{method:'POST',redirect:'error',headers:{
   Authorization:'Bearer '+settings.secret,'Content-Type':'application/json'
  },signal:AbortSignal.timeout(12000),body:JSON.stringify({locationId:desk.locationId,requestedBy,
   opportunityId:proposal.opportunityId,gcEmail:proposal.gcEmail})});
  if (response.status===403) return {status:'hold',reason:'desk_access',authorized:false};
  if (!response.ok) return {status:'hold',reason:'desk_unavailable',authorized:false};
  const data=await response.json();
  if (data?.authorized!==true||!['eligible','stop','hold'].includes(data.status)) return {status:'hold',reason:'desk_unavailable',authorized:false};
  return {status:data.status,reason:typeof data.reason==='string'?data.reason:'',authorized:true,
   ...(typeof data.stageName==='string'?{stageName:data.stageName.slice(0,100)}:{})};
 } catch {return {status:'hold',reason:'desk_unavailable',authorized:false};}
}
