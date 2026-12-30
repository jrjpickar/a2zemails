import {useCallback,useEffect,useRef,useState} from 'react';
import {Plus,RotateCcw} from 'lucide-react';
import {isoToLocal,localToIso} from './campaign-time.mjs';
import {ConfirmButton,NumberField,Panel,RuleFields,Stat,count,errorText,replyTypes,when,type CampaignRequest,type Rules,type Stats} from './campaign-ui';

export type CampaignReply={messageId:string;inboxId:string;recipientId:string;campaign:string;mailbox:string;inboxMailbox:string;sender:string;subject:string;excerpt:string;receivedAt:string;classification:string;classifiedBy:string|null;company:string;email:string;wonAt:string|null};
type Access={canManage:boolean;admin:boolean;senior:boolean};
type Box=Rules&{email:string;enabled:boolean;senderName:string;replyTo:string;sentToday:number;sentHour:number;remainingToday:number;windowOpen:boolean;dns:Record<string,{status:string;detail:string}>|null;dnsCheckedAt:string|null;
 authFailures:number;rateFailures:number;cooldownUntil:string|null;lastError:string;lastScan:string|null;scanError:string;stats:Stats};
type Row={id:string;name:string;mailbox:string;status:string;mode:string;startAt:string|null;expiresAt:string|null;pauseReason:string;autoPaused:boolean;stats:Stats;estimate:string|null};
type Overview={access:Access;mailboxes:Box[];campaigns:Row[];templates:{id:string;name:string;version:number;stats:Stats}[];
 settings:{pausedAll:boolean;pausedReason:string;mailingAddress:string;workerSeenAt:string|null;sendingEnabled:boolean;unsubscribeReady:boolean};defaults:Rules};
type Template={id:string;category:string;name:string;active:boolean;version:number;library:boolean;subject:string;body:string;words:number};
type Pick={id:string;weight:number};
type LeadContact={id:string;name:string;email:string;companyName?:string};
type Lookup=(query:string,signal:AbortSignal)=>Promise<LeadContact[]>;
type Tab='Campaigns'|'Create Campaign'|'Scheduled'|'Templates'|'Suppression List'|'Sending Health';
const tabs:Tab[]=['Campaigns','Create Campaign','Scheduled','Templates','Suppression List','Sending Health'];
const statusTone:Record<string,string>={draft:'gray',scheduled:'gold',running:'green',paused:'rose',completed:'green',cancelled:'gray',expired:'gray'};
const words=(value:string)=>value[0].toUpperCase()+value.slice(1).replaceAll('_',' ');

function download(filename:string,text:string) {
 const url=URL.createObjectURL(new Blob([text],{type:'text/csv;charset=utf-8'})),link=document.createElement('a');
 link.href=url;link.download=filename;document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);
}
function ResultStats({stats}:{stats:Stats}) {
 return <div className="admin-stats">
  <Stat label="Replies" value={stats.replies}/><Stat label="Bid opportunities" value={stats.bidOpportunities}/><Stat label="Jobs won" value={stats.jobsWon}/><Stat label="Positive replies" value={stats.positiveReplies}/>
  <Stat label="Accepted by IONOS" value={stats.accepted}/><Stat label="Confirmed delivered" value={stats.delivered}/><Stat label="Queued" value={stats.queued}/><Stat label="Eligible" value={stats.eligible}/><Stat label="Total" value={stats.total}/>
  <Stat label="Failed" value={stats.failed} warn={!!stats.failed}/><Stat label="Hard bounces" value={stats.hardBounces} warn={!!stats.hardBounces}/><Stat label="Soft bounces" value={stats.softBounces}/>
  <Stat label="Unsubscribes" value={stats.unsubscribes}/><Stat label="Known complaints" value={stats.complaints} warn={!!stats.complaints}/>
 </div>;
}

// Shown here and next to an open message in the normal inbox.
export function ReplyType({reply,disabled,onChange}:{reply:CampaignReply;disabled?:boolean;onChange:(classification:string)=>void}) {
 return <label className="campaign-reply-type"><span>Reply type</span><select value={reply.classification} disabled={disabled} onChange={event=>onChange(event.target.value)}>{replyTypes.map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></label>;
}
function Replies({replies,account,busy,act,onOpen}:{replies:CampaignReply[];account:string;busy:boolean;act:(op:string,input:object)=>Promise<any>;onOpen:(reply:CampaignReply)=>void}) {
 if (!replies.length) return <p>No replies yet. Replies arrive in the normal inbox and show here within 5 minutes.</p>;
 return <ul className="campaign-list">{replies.map(reply=><li key={reply.messageId+reply.recipientId} className="campaign-reply">
  <div><b>{reply.company||reply.sender||reply.email}</b> <small>{reply.email} · {reply.campaign} · {when(reply.receivedAt)}</small><p>{reply.excerpt||'No text in this reply.'}</p></div>
  <div className="campaign-actions"><ReplyType reply={reply} disabled={busy} onChange={classification=>void act('classify',{messageId:reply.messageId,recipientId:reply.recipientId,classification})}/>
   {reply.inboxMailbox===account?<button type="button" className="project-tag" onClick={()=>onOpen(reply)}>Open in inbox</button>:<small>In {reply.inboxMailbox}</small>}
   <button type="button" className="project-tag" disabled={busy} aria-pressed={!!reply.wonAt} onClick={()=>void act('won',{recipient:reply.recipientId,won:!reply.wonAt})}>{reply.wonAt?'Job won ✓':'Mark job won'}</button></div>
 </li>)}</ul>;
}

function CampaignRows({rows,onOpen,onEdit}:{rows:Row[];onOpen:(id:string)=>void;onEdit:(id:string)=>void}) {
 return <ul className="campaign-list">{rows.map(row=><li key={row.id}><button type="button" className="campaign-row" onClick={()=>row.status==='draft'?onEdit(row.id):onOpen(row.id)}>
  <span><b>{row.name}</b><small>{row.mailbox} · {count(row.stats.accepted)} of {count(row.stats.eligible)} accepted by IONOS{row.status!=='draft'&&' · Replies: '+count(row.stats.replies)}
   {row.status==='scheduled'&&' · Starts '+when(row.startAt)}{row.estimate&&' · Done about '+when(row.estimate)}{row.status==='paused'&&' · '+row.pauseReason}</small></span>
  <span className={'tag '+statusTone[row.status]}>{words(row.status)}</span></button></li>)}</ul>;
}

function Detail({id,request,access,account,timezone,onBack,onOpenReply}:{id:string;request:CampaignRequest;access:Access;account:string;timezone?:string;onBack:()=>void;onOpenReply:(reply:CampaignReply)=>void}) {
 const [data,setData]=useState<any>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false),[reviewed,setReviewed]=useState(false);
 const load=useCallback(async()=>setData(await request('campaign',{id})),[id,request]);
 useEffect(()=>{load().catch(failure=>setError(errorText(failure,'Could not load this campaign.')));const timer=setInterval(()=>void load().catch(()=>{}),30000);return ()=>clearInterval(timer);},[load]);
 async function act(op:string,input:object) {
  setBusy(true);setError('');
  try {await request(op,input);setReviewed(false);await load();} catch(failure) {setError(errorText(failure,'The change did not save.'));} finally {setBusy(false);}
 }
 if (!data) return <p role={error?'alert':'status'}>{error||'Loading campaign…'}</p>;
 const {campaign,stats,recipients}=data,review=recipients.filter((row:any)=>row.state==='review');
 return <>
  <div className="campaign-actions"><button type="button" className="project-tag" onClick={onBack}>Back to campaigns</button><span className={'tag '+statusTone[campaign.status]}>{words(campaign.status)}</span>
   {['running','scheduled'].includes(campaign.status)&&<button type="button" className="project-tag" disabled={busy} onClick={()=>void act('pause',{id})}>Pause</button>}
   {campaign.status==='paused'&&<button type="button" className="project-tag" disabled={busy||(data.needsReview&&(!access.admin||!reviewed))} onClick={()=>void act('resume',{id,reviewed})}>Resume</button>}
   {['running','scheduled','paused'].includes(campaign.status)&&<ConfirmButton label="Cancel campaign" question="Stop this campaign for good?" confirm="Cancel campaign" disabled={busy} onConfirm={()=>void act('cancel',{id,confirm:true})}/>}
  </div>
  <h2>{campaign.name}</h2><p>{campaign.mailbox} · {campaign.mode==='drip'?campaign.perInterval+' every '+campaign.intervalMinutes+' minutes':'Paced through each hour'} · up to {campaign.hourly_limit} an hour and {campaign.daily_limit} a day</p>
  {error&&<p role="alert">{error}</p>}
  {campaign.status==='paused'&&<p role="alert">Paused: {campaign.pauseReason}</p>}
  {data.needsReview&&data.reviewReason&&data.reviewReason!==campaign.pauseReason&&<p role="alert">{data.reviewReason}</p>}
  {data.needsReview&&(access.admin?<label className="campaign-check"><input type="checkbox" checked={reviewed} onChange={event=>setReviewed(event.target.checked)}/> I reviewed the cause and it is safe to resume</label>:<p>An administrator must review this before it can resume.</p>)}
  <ResultStats stats={stats}/>
  <small>"Accepted by IONOS" means the mail server took the message. It does not prove inbox delivery. "Not available" means nothing has been measured yet.</small>
  {review.length>0&&<Panel title={'Needs your decision ('+review.length+')'}><p>The connection dropped while these were being sent, and no Sent copy was found. Check with the recipient or your Sent folder before you send again.</p>
   <ul className="campaign-list">{review.map((row:any)=><li key={row.id} className="campaign-reply"><b>{row.email}</b><div className="campaign-actions">
    <button type="button" className="project-tag" disabled={busy} onClick={()=>void act('resolve',{recipient:row.id,decision:'sent'})}>It was sent</button>
    <ConfirmButton label="Send again" question="This person may get it twice." confirm="Send again" disabled={busy} onConfirm={()=>void act('resolve',{recipient:row.id,decision:'resend'})}/>
    <button type="button" className="project-tag" disabled={busy} onClick={()=>void act('resolve',{recipient:row.id,decision:'skip'})}>Skip</button></div></li>)}</ul></Panel>}
  <Panel title="Replies"><Replies replies={data.replies} account={account} busy={busy} act={act} onOpen={onOpenReply}/></Panel>
  {data.templates.length>0&&<Panel title="By template"><TemplateStats rows={data.templates}/></Panel>}
  <Panel title={'Recipients'+(stats.total>200?' (first 200 of '+count(stats.total)+')':'')} actions={campaign.importSummary?.total!==campaign.importSummary?.valid&&<button type="button" className="project-tag" onClick={()=>void request('rejected-csv',{id}).then(file=>download(file.filename,file.csv)).catch(failure=>setError(errorText(failure,'The file did not download.')))}>Download rejected rows</button>}>
   <div className="campaign-scroll"><table className="admin-table"><thead><tr><th>Email</th><th>Company</th><th>Template</th><th>Status</th><th>Sent</th></tr></thead><tbody>{recipients.map((row:any)=><tr key={row.id}><td title={row.email}>{row.email}</td><td>{row.company}</td><td>{row.template?row.template+' v'+row.template_version:''}</td>
    <td title={row.detail}>{row.replied_at?'Replied':row.unsubscribed_at?'Unsubscribed':row.bounce?words(row.bounce)+' bounce':row.delivered_at?'Delivered':words(row.state)}</td><td>{row.sent_at?when(row.sent_at,timezone):''}</td></tr>)}</tbody></table></div></Panel>
  <details><summary>History</summary><ul className="admin-events">{data.events.map((event:any,index:number)=><li key={index}><small>{when(event.at)}</small> {event.actor} · {event.action.replaceAll('-',' ')}</li>)}</ul></details>
 </>;
}
function TemplateStats({rows}:{rows:{id:string;name:string;version:number;stats:Stats}[]}) {
 return <div className="campaign-scroll"><table className="admin-table"><thead><tr><th>Template</th><th>Accepted</th><th>Replies</th><th>Bids</th><th>Won</th><th>Unsubscribes</th><th>Hard bounces</th></tr></thead>
  <tbody>{rows.map(row=><tr key={row.id+row.version}><td>{row.name} v{row.version}</td>{['accepted','replies','bidOpportunities','jobsWon','unsubscribes','hardBounces'].map(key=><td key={key}>{count(row.stats[key])}</td>)}</tr>)}</tbody></table></div>;
}

const fieldNames:[string,string][]=[['email','Email'],['first_name','First name'],['last_name','Last name'],['company','Company'],['phone','Phone'],['city','City'],['contact_type','Contact type'],['source','Source'],['permission','Marketing permission']];
const steps=['Setup','Recipients','Message','Schedule','Review'];
function Builder({draftId,overview,request,lookup,account,onSaved,onLaunched,onDeleted}:{draftId:string;overview:Overview;request:CampaignRequest;lookup?:Lookup;account:string;onSaved:(id:string)=>void;onLaunched:(id:string)=>void;onDeleted:()=>void}) {
 const boxes=overview.mailboxes.filter(box=>box.enabled),first=boxes[0];
 const [id,setId]=useState(draftId),[step,setStep]=useState(0),[busy,setBusy]=useState(false),[error,setError]=useState(''),[note,setNote]=useState('');
 const [form,setForm]=useState({name:'',mailbox:first?.email||'',mode:'now',startAt:'',expiresAt:'',perInterval:2,intervalMinutes:30,rotation:'single',templates:[] as Pick[],rules:(first?pickRules(first):overview.defaults) as Rules});
 const [library,setLibrary]=useState<Template[]>([]),[category,setCategory]=useState(''),[file,setFile]=useState<any>(null),[mapping,setMapping]=useState<Record<string,number>>({}),[summary,setSummary]=useState<any>(null);
 const [detail,setDetail]=useState<any>(null),[preview,setPreview]=useState<any>(null),[testTo,setTestTo]=useState(account),[testOk,setTestOk]=useState(false),[basis,setBasis]=useState(''),[eligible,setEligible]=useState(false),[launchOk,setLaunchOk]=useState(false);
 const [search,setSearch]=useState(''),[found,setFound]=useState<LeadContact[]>([]),[chosen,setChosen]=useState<string[]>([]);
 const set=(patch:Partial<typeof form>)=>setForm(current=>({...current,...patch}));
 useEffect(()=>{request('templates').then(result=>setLibrary(result.templates.filter((item:Template)=>item.active))).catch(failure=>setError(errorText(failure,'Could not load templates.')));},[request]);
 useEffect(()=>{if (draftId) request('campaign',{id:draftId}).then(result=>{const row=result.campaign;setDetail(result);setSummary(row.importSummary);
  setForm({name:row.name,mailbox:row.mailbox,mode:row.mode,startAt:isoToLocal(row.startAt,row.timezone),expiresAt:isoToLocal(row.expiresAt,row.timezone),perInterval:row.perInterval,intervalMinutes:row.intervalMinutes,rotation:row.rotation,templates:row.templates,rules:pickRules(row)});})
  .catch(failure=>setError(errorText(failure,'Could not load this draft.')));},[draftId]);
 useEffect(()=>{
  if (!lookup||search.trim().length<2) {setFound([]);return;}
  const controller=new AbortController(),timer=setTimeout(()=>void lookup(search.trim(),controller.signal).then(rows=>setFound(rows.filter(row=>row.email))).catch(()=>{}),300);
  return ()=>{clearTimeout(timer);controller.abort();};
 },[search,lookup]);
 async function run<T>(work:()=>Promise<T>) {
  setBusy(true);setError('');setNote('');
  try {return await work();} catch(failure) {setError(errorText(failure,'That did not work. Try again.'));return undefined;} finally {setBusy(false);}
 }
 async function save() {
  const zone=form.rules.timezone;
  const saved=await request('save',{id:id||undefined,...form,startAt:form.mode==='now'?null:localToIso(form.startAt,zone),expiresAt:localToIso(form.expiresAt,zone)});
  if (!id) {setId(saved.id);onSaved(saved.id);}
  return saved.id as string;
 }
 const refresh=async(campaign=id)=>{const result=await request('campaign',{id:campaign});setDetail(result);return result;};
 async function go(next:number) {
  await run(async()=>{
   const saved=await save();
   if (next===1||next===4) await refresh(saved);
   if (next===4) {setPreview(await request('preview',{id:saved}));setLaunchOk(false);}
   setStep(next);
  });
 }
 async function readFile(input:File|undefined) {
  if (!input) return;
  setSummary(null);
  await run(async()=>{
   if (input.size>2*1024*1024) throw new Error('The CSV is larger than 2 MB. Split it into smaller files.');
   const csv=await input.text(),result=await request('csv-inspect',{csv});
   setFile({name:input.name,csv,...result});setMapping(result.mapping);
  });
 }
 async function addAttachment(file:File) {
  await run(async()=>{
   if (file.size>3*1024*1024||!file.size) throw new Error('Choose a nonempty file of up to 3 MB.');
   const files=detail?.campaign?.attachments||[];
   if (files.length>=5||files.reduce((sum:number,item:any)=>sum+item.size,0)+file.size>3*1024*1024) throw new Error('Attach up to 5 files totaling 3 MB.');
   const content=await new Promise<string>((resolve,reject)=>{
    const reader=new FileReader();reader.onload=()=>resolve(String(reader.result).split(',')[1]);reader.onerror=()=>reject(new Error('Could not read the file.'));reader.readAsDataURL(file);
   });
   const saved=await save();await request('attachment-add',{id:saved,filename:file.name,content});await refresh(saved);setLaunchOk(false);setTestOk(false);
  });
 }
 async function removeAttachment(attachment:string) {
  await run(async()=>{await request('attachment-remove',{id,attachment});await refresh(id);setLaunchOk(false);setTestOk(false);});
 }
 const picked=(template:Template)=>form.templates.find(item=>item.id===template.id);
 function choose(template:Template) {
  const templates=picked(template)?form.templates.filter(item=>item.id!==template.id):[...form.templates,{id:template.id,weight:1}];
  set({templates,rotation:templates.length<2?'single':form.rotation==='single'?'round_robin':form.rotation});
 }
 if (!boxes.length) return <p role="status">No mailbox is approved for campaigns yet. A senior admin turns one on in Admin console, Email Campaigns.</p>;
 const total=detail?.stats?.total||0,eligibility=detail?.campaign?.eligibility,categories=[...new Set(library.map(item=>item.category))];
 const blockers=[!overview.settings.sendingEnabled&&'Campaign sending is turned off on this deployment.',!overview.settings.mailingAddress&&'A senior admin must add the business mailing address.',overview.settings.pausedAll&&'All campaigns are paused.',!overview.settings.unsubscribeReady&&'The unsubscribe link needs the site HTTPS address.'].filter(Boolean) as string[];
 return <div className="signature-fields campaign-builder">
  <ol className="campaign-steps">{steps.map((label,index)=><li key={label}><button type="button" className="project-tag" aria-current={step===index?'step':undefined} disabled={busy||(!form.name.trim()&&index>0)||(index>=4&&(!total||!form.templates.length))} onClick={()=>void go(index)}>{index+1}. {label}</button></li>)}</ol>
  {error&&<p role="alert">{error}</p>}{note&&<p role="status">{note}</p>}
  {step===0&&<>
   <label>Campaign name<input value={form.name} maxLength={120} autoFocus onChange={event=>set({name:event.target.value})} placeholder="Example: Irvine TI contractors, January"/></label>
   <label>Send from<select value={form.mailbox} onChange={event=>{const box=boxes.find(item=>item.email===event.target.value)!;set({mailbox:box.email,rules:pickRules(box)});}}>{boxes.map(box=><option key={box.email} value={box.email}>{box.senderName?box.senderName+' ('+box.email+')':box.email}</option>)}</select></label>
   <button type="button" className="send" disabled={busy||!form.name.trim()} onClick={()=>void go(1)}>Next: recipients</button>
  </>}
  {step===1&&<>
   <Panel title="Upload a CSV"><p>One row per contact, up to 5,000. A CSV does not prove permission: an administrator confirms eligibility before launch. A new file replaces the current list.</p>
    <label>CSV file<input type="file" accept=".csv,text/csv" disabled={busy} onChange={event=>{void readFile(event.target.files?.[0]);event.target.value='';}}/></label>
    {file&&<><p>{file.name}: {file.rows.toLocaleString('en-US')} rows. Check that each field uses the right column.</p>
     <div className="campaign-grid">{fieldNames.map(([key,label])=><label key={key}>{label}<select value={mapping[key]??-1} onChange={event=>setMapping({...mapping,[key]:Number(event.target.value)})}><option value={-1}>Not in this file</option>{file.headers.map((header:string,index:number)=><option key={index} value={index}>{header||'Column '+(index+1)}{file.sample[0]?.[index]?' (e.g. '+file.sample[0][index].slice(0,30)+')':''}</option>)}</select></label>)}</div>
     <small>Other columns are kept as custom fields. Use them in a template as {'{{custom.column_name}}'}.</small>
     <button type="button" className="send" disabled={busy||(mapping.email??-1)<0} onClick={()=>void run(async()=>{const result=await request('import',{id,csv:file.csv,mapping,file:file.name});setSummary(result.summary);setFile(null);await refresh();})}>Check and import</button></>}
   </Panel>
   {lookup&&<Panel title="Add HighLevel contacts"><label>Search by name, company or email<input value={search} onChange={event=>setSearch(event.target.value)}/></label>
    {found.length>0&&<><fieldset className="note-skip"><legend>Results</legend>{found.map(row=><label key={row.id}><input type="checkbox" checked={chosen.includes(row.id)} onChange={()=>setChosen(chosen.includes(row.id)?chosen.filter(item=>item!==row.id):[...chosen,row.id])}/> {row.name} <small>{row.companyName} {row.email}</small></label>)}</fieldset>
     <button type="button" className="project-tag" disabled={busy||!chosen.length} onClick={()=>void run(async()=>{const result=await request('add-contacts',{id,contacts:found.filter(row=>chosen.includes(row.id)).map(row=>({address:row.email,name:row.name,companyName:row.companyName}))});
      setChosen([]);setNote('Added '+result.summary.valid+'. Left out '+(result.summary.total-result.summary.valid)+' (duplicate, invalid or suppressed).');await refresh();})}>Add chosen contacts</button></>}</Panel>}
   {summary&&<Panel title="Last import" actions={summary.total>summary.valid&&<button type="button" className="project-tag" onClick={()=>void run(async()=>{const result=await request('rejected-csv',{id});download(result.filename,result.csv);})}>Download rejected rows</button>}>
    <div className="admin-stats"><Stat label="Total rows" value={summary.total}/><Stat label="Valid" value={summary.valid}/><Stat label="Duplicates" value={summary.duplicates}/><Stat label="Invalid" value={summary.invalid}/><Stat label="Suppressed" value={summary.suppressed}/><Stat label="Ineligible" value={summary.ineligible}/></div></Panel>}
   <p role="status">{total?total.toLocaleString('en-US')+' recipients in this campaign'+(detail.unconfirmed?', '+detail.unconfirmed.toLocaleString('en-US')+' without a permission value.':'.'):'No recipients yet.'}</p>
   {total>0&&<ul className="campaign-list campaign-compact">{detail.recipients.slice(0,10).map((row:any)=><li key={row.id}>{row.email} <small>{[row.first_name,row.last_name].filter(Boolean).join(' ')} {row.company}</small></li>)}</ul>}
   <button type="button" className="send" disabled={busy||!total} onClick={()=>void go(2)}>Next: message</button>
  </>}
  {step===2&&<>
   <Panel title="Attachments">
    <p>These files go to every recipient and are included in test emails.</p>
    <label>Add a file<input type="file" disabled={busy||(detail?.campaign?.attachments?.length||0)>=5} accept=".pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.csv,.png,.jpg,.jpeg,.zip" onChange={event=>{const file=event.target.files?.[0];event.target.value='';if(file) void addAttachment(file);}}/></label>
    <small>Up to 5 files, 3 MB combined. PDF, Office, text, CSV, PNG, JPEG or ZIP.</small>
    <ul className="campaign-list">{(detail?.campaign?.attachments||[]).map((file:any)=><li key={file.id} className="campaign-actions"><span>{file.filename} · {Math.ceil(file.size/1024)} KB</span><button type="button" className="project-tag" disabled={busy} onClick={()=>void removeAttachment(file.id)}>Remove</button></li>)}</ul>
   </Panel>
   <div className="campaign-grid"><label>Show templates for<select value={category} onChange={event=>setCategory(event.target.value)}><option value="">All categories</option>{categories.map(item=><option key={item}>{item}</option>)}</select></label>
    {form.templates.length>1&&<label>Rotation<select value={form.rotation} onChange={event=>set({rotation:event.target.value})}><option value="round_robin">Take turns</option><option value="random">Random A/B split</option><option value="weighted">Weighted split</option></select></label>}</div>
   <p>{form.templates.length?form.templates.length+(form.templates.length===1?' template chosen.':' templates chosen. Each person gets one, and it does not change after launch.'):'Choose one template, or several to compare.'}</p>
   <ul className="campaign-list">{library.filter(item=>!category||item.category===category||picked(item)).map(item=><li key={item.id} className="campaign-template"><label className="campaign-check"><input type="checkbox" checked={!!picked(item)} onChange={()=>choose(item)}/> <b>{item.name}</b> <small>{item.category}</small></label>
    {form.rotation==='weighted'&&picked(item)&&<NumberField label="Weight" min={1} max={100} value={picked(item)!.weight} onChange={weight=>set({templates:form.templates.map(pick=>pick.id===item.id?{...pick,weight}:pick)})}/>}
    <p><b>{item.subject}</b></p><p className="campaign-body">{item.body}</p></li>)}</ul>
   <button type="button" className="send" disabled={busy||!form.templates.length} onClick={()=>void go(3)}>Next: schedule</button>
  </>}
  {step===3&&<>
   <fieldset className="note-skip"><legend>When to send</legend>{[['now','Start now'],['scheduled','Schedule a start time'],['drip','Drip: a few at a time']].map(([value,label])=><label key={value}><input type="radio" name="mode" checked={form.mode===value} onChange={()=>set({mode:value})}/> {label}</label>)}</fieldset>
   {form.mode==='now'&&<small>Starts a paced queue in the next sending window. It never sends everything at once.</small>}
   <div className="campaign-grid">
    {form.mode!=='now'&&<label>{form.mode==='drip'?'First email (optional)':'Start time'}<input type="datetime-local" value={form.startAt} onChange={event=>set({startAt:event.target.value})}/></label>}
    {form.mode==='drip'&&<><NumberField label="Emails each interval" min={1} max={50} value={form.perInterval} onChange={perInterval=>set({perInterval})}/><NumberField label="Interval in minutes" min={5} max={10080} value={form.intervalMinutes} onChange={intervalMinutes=>set({intervalMinutes})}/></>}
    <label>End date (optional)<input type="datetime-local" value={form.expiresAt} onChange={event=>set({expiresAt:event.target.value})}/></label></div>
   <RuleFields rules={form.rules} onChange={rules=>set({rules})}/>
   <small>Times use the timezone above. The mailbox limits set by the senior admin always apply too.</small>
   <button type="button" className="send" disabled={busy||!total||(form.mode==='scheduled'&&!form.startAt)} onClick={()=>void go(4)}>Next: review</button>
   {!total&&<small>Add recipients before the review.</small>}
  </>}
  {step===4&&preview&&<>
   <div className="admin-stats"><Stat label="Recipients to email" value={preview.sendable}/><Stat label="Without a permission value" value={preview.unconfirmed} warn={!!preview.unconfirmed}/><Stat label="Estimated finish" value={preview.estimate?when(preview.estimate,form.rules.timezone):'Not possible with these limits'}/></div>
   <p>From {boxes.find(box=>box.email===form.mailbox)?.senderName?boxes.find(box=>box.email===form.mailbox)?.senderName+' ('+form.mailbox+')':form.mailbox}. {form.mode==='drip'?form.perInterval+' every '+form.intervalMinutes+' minutes':'Paced through each hour'}, up to {form.rules.hourly_limit} an hour and {form.rules.daily_limit} a day.</p>
   {preview.endsBeforeDone&&<p role="alert">The end date comes before the estimated finish, so some people will not be emailed.</p>}
   {blockers.map(text=><p key={text} role="alert">{text}</p>)}
   <Panel title="Message preview">{preview.messages.map((item:any,index:number)=><article key={index} className="campaign-message"><small>{item.template} · to {item.to}</small><p><b>{item.subject}</b></p><p className="campaign-body">{item.body}</p></article>)}
    <small>Your sender name (if set), business name, mailing address and an unsubscribe link are added below each message.</small></Panel>
   <Panel title="Attachments">{(detail?.campaign?.attachments||[]).length?<ul>{detail.campaign.attachments.map((file:any)=><li key={file.id}>{file.filename}</li>)}</ul>:<p>No attachments.</p>}</Panel>
   <Panel title="Send a test"><label>Send the test to an A2Z mailbox<input type="email" value={testTo} onChange={event=>setTestTo(event.target.value)}/></label>
    <label className="campaign-check"><input type="checkbox" checked={testOk} onChange={event=>setTestOk(event.target.checked)}/> Send one real test email to this address</label>
    <button type="button" className="project-tag" disabled={busy||!testOk||!testTo} onClick={()=>void run(async()=>{await request('test',{id,to:testTo,confirm:true});setTestOk(false);setNote('Test email sent to '+testTo+'.');})}>Send test email</button></Panel>
   <Panel title="Recipient eligibility">{eligibility?<p>Confirmed by {eligibility.by} on {when(eligibility.at)}: {eligibility.basis}</p>:overview.access.admin?<>
     <label>How were these contacts checked?<input value={basis} maxLength={300} onChange={event=>setBasis(event.target.value)} placeholder="Example: Business addresses from our own bid history, reviewed by Dana"/></label>
     <label className="campaign-check"><input type="checkbox" checked={eligible} onChange={event=>setEligible(event.target.checked)}/> I confirm these recipients may be emailed under the law and the IONOS acceptable use policy</label>
     <button type="button" className="project-tag" disabled={busy||!eligible||!basis.trim()} onClick={()=>void run(async()=>{await request('confirm',{id,confirm:true,basis,listKey:detail.listKey});await refresh();setNote('Eligibility confirmed.');})}>Confirm eligibility</button></>:<p role="alert">An administrator must open this draft and confirm that the recipients are eligible.</p>}</Panel>
   <Panel title="Launch"><label className="campaign-check"><input type="checkbox" checked={launchOk} disabled={!eligibility||blockers.length>0} onChange={event=>setLaunchOk(event.target.checked)}/> I reviewed the message, the recipients and the schedule. Email {preview.sendable.toLocaleString('en-US')} people.</label>
    <button type="button" className="send" disabled={busy||!launchOk||!preview.sendable} onClick={()=>void run(async()=>{await request('launch',{id,confirm:true,recipients:preview.sendable});onLaunched(id);})}>{form.mode==='now'?'Launch campaign':'Schedule campaign'}</button>
    <small>It keeps running with the browser closed.</small></Panel>
  </>}
  {id&&<ConfirmButton label="Delete draft" question="Delete this draft and its recipient list?" confirm="Delete" disabled={busy} onConfirm={()=>void run(async()=>{await request('delete-draft',{id});onDeleted();})}/>}
 </div>;
}
function pickRules({daily_limit,hourly_limit,days,start_minute,end_minute,timezone}:Rules):Rules {return {daily_limit,hourly_limit,days,start_minute,end_minute,timezone};}

function Templates({request,admin}:{request:CampaignRequest;admin:boolean}) {
 const [items,setItems]=useState<Template[]|null>(null),[category,setCategory]=useState(''),[edit,setEdit]=useState<{id?:string;name:string;category:string;subject:string;body:string}|null>(null),[shown,setShown]=useState<any>(null),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const load=async()=>setItems((await request('templates')).templates);
 useEffect(()=>{load().catch(failure=>setError(errorText(failure,'Could not load templates.')));},[request]);
 async function run(work:()=>Promise<void>) {setBusy(true);setError('');try {await work();} catch(failure) {setError(errorText(failure,'The template did not save.'));} finally {setBusy(false);}}
 if (edit) return <form className="signature-fields" onSubmit={event=>{event.preventDefault();void run(async()=>{await request('template-save',edit);setEdit(null);setShown(null);await load();});}}>
  {error&&<p role="alert">{error}</p>}
  <div className="campaign-grid"><label>Name<input required maxLength={80} value={edit.name} onChange={event=>setEdit({...edit,name:event.target.value})}/></label><label>Category<input maxLength={60} value={edit.category} onChange={event=>setEdit({...edit,category:event.target.value})}/></label></div>
  <label>Subject<input required maxLength={150} value={edit.subject} onChange={event=>setEdit({...edit,subject:event.target.value})}/></label>
  <label>Message<textarea required rows={10} maxLength={5000} value={edit.body} onChange={event=>setEdit({...edit,body:event.target.value})}/></label>
  <small>Fields: {'{{first_name}} {{last_name}} {{company}} {{city}} {{contact_type}} {{sender_name}} {{custom.column_name}}'}. Add a fallback like {'{{city|Orange County}}'}. The signature, address and unsubscribe link are added for you.</small>
  {shown&&<div className="campaign-message"><small>{shown.words} words. With contact details:</small><p><b>{shown.filled.subject}</b></p><p className="campaign-body">{shown.filled.body}</p><small>With no details:</small><p><b>{shown.fallback.subject}</b></p><p className="campaign-body">{shown.fallback.body}</p></div>}
  <div className="campaign-actions"><button type="button" className="project-tag" onClick={()=>{setEdit(null);setShown(null);}}>Close</button><button type="button" className="project-tag" disabled={busy} onClick={()=>void run(async()=>setShown(await request('template-preview',edit)))}>Preview</button><button className="send" disabled={busy}>{edit.id?'Save new version':'Save template'}</button></div>
 </form>;
 return <>{error&&<p role="alert">{error}</p>}{!items&&!error&&<p role="status">Loading templates…</p>}
  {items&&<><div className="admin-toolbar"><label>Category <select value={category} onChange={event=>setCategory(event.target.value)}><option value="">All ({items.length})</option>{[...new Set(items.map(item=>item.category))].map(name=><option key={name}>{name}</option>)}</select></label>
   <button type="button" className="project-tag" onClick={()=>setEdit({name:'',category:'Custom',subject:'',body:''})}><Plus size={14}/> New template</button></div>
   <ul className="campaign-list">{items.filter(item=>!category||item.category===category).map(item=><li key={item.id} className="campaign-template"><div className="campaign-actions"><b>{item.name}</b><small>{item.category} · v{item.version} · {item.words} words</small>{!item.active&&<span className="tag gray">Off</span>}</div>
    <p><b>{item.subject}</b></p><p className="campaign-body">{item.body}</p>
    {admin&&<div className="campaign-actions"><button type="button" className="project-tag" disabled={busy} onClick={()=>setEdit(item)}>Edit</button><button type="button" className="project-tag" disabled={busy} onClick={()=>void run(async()=>{await request('template-duplicate',{id:item.id});await load();})}>Duplicate</button>
     <button type="button" className="project-tag" disabled={busy} onClick={()=>void run(async()=>{await request('template-active',{id:item.id,active:!item.active});await load();})}>{item.active?'Turn off':'Turn on'}</button></div>}</li>)}</ul></>}</>;
}

function Suppressions({request,admin}:{request:CampaignRequest;admin:boolean}) {
 const [data,setData]=useState<any>(null),[search,setSearch]=useState(''),[kind,setKind]=useState('email'),[value,setValue]=useState(''),[note,setNote]=useState(''),[error,setError]=useState(''),[busy,setBusy]=useState(false);
 const load=useCallback(async()=>setData(await request('suppressions',{search})),[request,search]);
 useEffect(()=>{const timer=setTimeout(()=>void load().catch(failure=>setError(errorText(failure,'Could not load the list.'))),200);return ()=>clearTimeout(timer);},[load]);
 async function change(op:string,input:object) {setBusy(true);setError('');try {await request(op,input);await load();return true;} catch(failure) {setError(errorText(failure,'The change did not save.'));return false;} finally {setBusy(false);}}
 return <div className="signature-fields"><p>No campaign from any mailbox emails anyone on this list. Unsubscribes, hard bounces and complaints are added on their own.</p>{error&&<p role="alert">{error}</p>}
  <form className="campaign-grid" onSubmit={event=>{event.preventDefault();void change('suppress-add',{kind,value,note}).then(done=>{if(done){setValue('');setNote('');}});}}>
   <label>Block<select value={kind} onChange={event=>setKind(event.target.value)}><option value="email">One email address</option><option value="domain">A whole email domain</option><option value="company">A company name</option></select></label>
   <label>{kind==='email'?'Email address':kind==='domain'?'Domain':'Company name'}<input required maxLength={254} value={value} onChange={event=>setValue(event.target.value)}/></label>
   <label>Note (optional)<input maxLength={200} value={note} onChange={event=>setNote(event.target.value)}/></label><button className="send" disabled={busy}>Add to list</button></form>
  <label>Search the list<input value={search} onChange={event=>setSearch(event.target.value)}/></label>
  {data&&<><small>{data.total.toLocaleString('en-US')} {data.total===1?'entry':'entries'}{data.total>200&&', newest 200 shown'}</small><div className="campaign-scroll"><table className="admin-table"><thead><tr><th>Blocked</th><th>Type</th><th>Reason</th><th>Added</th><th/></tr></thead><tbody>{data.items.map((item:any)=><tr key={item.kind+item.value}><td title={item.note||item.value}>{item.value}</td><td>{words(item.kind)}</td><td>{words(item.reason)}</td><td>{when(item.createdAt)}</td>
   <td>{admin&&!['unsubscribe','complaint'].includes(item.reason)&&<ConfirmButton label="Remove" question="Allow email again?" confirm="Remove" disabled={busy} onConfirm={()=>void change('suppress-remove',{kind:item.kind,value:item.value})}/>}</td></tr>)}</tbody></table></div></>}</div>;
}

function SendingHealth({overview}:{overview:Overview}) {
 const {settings}=overview,late=!settings.workerSeenAt||Date.now()-Date.parse(settings.workerSeenAt)>20*60000;
 return <><p className={late?'campaign-late':undefined}>The sending worker last ran: {when(settings.workerSeenAt)}{late&&'. It should run every 5 minutes, so check the campaign-worker functions in Netlify.'}</p>
  {!settings.sendingEnabled&&<p role="alert">Campaign sending is turned off on this deployment.</p>}{settings.pausedAll&&<p role="alert">{settings.pausedReason||'All campaigns are paused.'}</p>}
  {!overview.mailboxes.length&&<p>No mailbox is set up for campaigns.</p>}
  {overview.mailboxes.map(box=><Panel key={box.email} title={box.email} actions={<span className={'tag '+(box.enabled?'green':'gray')}>{box.enabled?'Sending on':'Sending off'}</span>}>
   <div className="admin-stats"><Stat label={'Sent today (limit '+box.daily_limit+')'} value={box.sentToday}/><Stat label="Left today" value={box.remainingToday}/><Stat label={'Sent this hour (limit '+box.hourly_limit+')'} value={box.sentHour}/><Stat label="Accepted by IONOS" value={box.stats.accepted}/>
    <Stat label="Replies" value={box.stats.replies}/><Stat label="Bid opportunities" value={box.stats.bidOpportunities}/><Stat label="Hard bounces" value={box.stats.hardBounces} warn={!!box.stats.hardBounces}/><Stat label="Soft bounces" value={box.stats.softBounces}/><Stat label="Unsubscribes" value={box.stats.unsubscribes}/><Stat label="Known complaints" value={box.stats.complaints} warn={!!box.stats.complaints}/></div>
   <ul className="campaign-checks">{(['spf','dkim','dmarc'] as const).map(name=>{const item=box.dns?.[name];return <li key={name}><span className={'tag '+({ok:'green',warn:'gold',fail:'rose'}[item?.status||'']||'gray')}>{name.toUpperCase()} {item?item.status==='ok'?'OK':item.status==='fail'?'Failed':item.status==='warn'?'Check':'Unknown':'Not checked'}</span> <small>{item?.detail}</small></li>;})}
    <li><span className={'tag '+(box.scanError?'rose':box.lastScan?'green':'gray')}>Bounce and reply check</span> <small>{box.scanError||'Last run: '+when(box.lastScan)}</small></li>
    <li><span className={'tag '+(box.authFailures||box.rateFailures?'rose':'green')}>IONOS sending</span> <small>{box.lastError||(box.authFailures||box.rateFailures?'Recent failures':'No recent failures')}{box.cooldownUntil&&Date.parse(box.cooldownUntil)>Date.now()&&'. Waiting until '+when(box.cooldownUntil)}</small></li></ul></Panel>)}
  <small>IONOS does not pass on every spam complaint, so "0" complaints means none are known.</small></>;
}

export function CampaignsView({request,account,lookup,onOpenReply,onClassified}:{request:CampaignRequest;account:string;lookup?:Lookup;onOpenReply:(reply:CampaignReply)=>void;onClassified?:()=>void}) {
 const [tab,setTab]=useState<Tab>('Campaigns'),[overview,setOverview]=useState<Overview|null>(null),[replies,setReplies]=useState<CampaignReply[]>([]),[open,setOpen]=useState(''),[draft,setDraft]=useState(''),[session,setSession]=useState(0),[error,setError]=useState(''),[busy,setBusy]=useState(false);
 const alive=useRef(true);
 const load=useCallback(async()=>{const [next,list]=await Promise.all([request('overview'),request('replies')]);if (alive.current) {setOverview(next);setReplies(list.replies);setError('');}},[request]);
 useEffect(()=>{alive.current=true;const refresh=()=>void load().catch(failure=>{if (alive.current) setError(errorText(failure,'Could not load campaigns.'));});refresh();const timer=setInterval(refresh,60000);return ()=>{alive.current=false;clearInterval(timer);};},[load]);
 async function act(op:string,input:object) {setBusy(true);setError('');try {await request(op,input);await load();onClassified?.();} catch(failure) {setError(errorText(failure,'The change did not save.'));} finally {setBusy(false);}}
 const show=(next:Tab)=>{setTab(next);setOpen('');if (next==='Create Campaign') {setDraft('');setSession(value=>value+1);}void load().catch(()=>{});};
 const edit=(id:string)=>{setDraft(id);setSession(value=>value+1);setOpen('');setTab('Create Campaign');};
 const sum=(key:string)=>overview?.campaigns.filter(row=>row.status!=='draft').reduce<number|null>((total,row)=>row.stats[key]===null?total:(total||0)+Number(row.stats[key]),null)??null;
 const totals=Object.fromEntries(['total','eligible','queued','accepted','delivered','failed','hardBounces','softBounces','replies','positiveReplies','bidOpportunities','jobsWon','unsubscribes','complaints'].map(key=>[key,sum(key)]));
 return <div className="dashboard campaigns"><h1>Campaigns</h1>
  <div className="team-tabs campaign-tabs" role="tablist" aria-label="Campaign sections">{tabs.map(name=><button key={name} type="button" role="tab" aria-selected={tab===name} className={'project-tag'+(tab===name?' active':'')} onClick={()=>show(name)}>{name}</button>)}
   <button type="button" className="project-tag" aria-label="Refresh campaigns" onClick={()=>void load().catch(failure=>setError(errorText(failure,'Could not load campaigns.')))}><RotateCcw size={14}/></button></div>
  {error&&<p role="alert">{error}</p>}
  {!overview?!error&&<p role="status">Loading campaigns…</p>:<div className="campaign-content">
   {overview.settings.pausedAll&&tab!=='Sending Health'&&<p role="alert">All campaigns are paused by a senior admin.</p>}
   {tab==='Campaigns'&&(open?<Detail key={open} id={open} request={request} access={overview.access} account={account} timezone={overview.mailboxes[0]?.timezone} onBack={()=>{setOpen('');void load().catch(()=>{});}} onOpenReply={onOpenReply}/>:<>
    {overview.campaigns.some(row=>row.status!=='draft')&&<ResultStats stats={totals}/>}
    {overview.campaigns.length?<Panel title="All campaigns"><CampaignRows rows={overview.campaigns} onOpen={setOpen} onEdit={edit}/></Panel>:<div className="empty"><p>No campaigns yet.</p><button type="button" className="send" onClick={()=>show('Create Campaign')}>Create campaign</button></div>}
    <Panel title="Replies"><Replies replies={replies} account={account} busy={busy} act={act} onOpen={onOpenReply}/></Panel>
    {overview.templates.length>0&&<Panel title="Results by template"><TemplateStats rows={overview.templates}/></Panel>}</>)}
   {tab==='Create Campaign'&&<Builder key={session} draftId={draft} overview={overview} request={request} lookup={lookup} account={account} onSaved={()=>void load().catch(()=>{})} onLaunched={id=>{setTab('Campaigns');setOpen(id);void load().catch(()=>{});}} onDeleted={()=>show('Campaigns')}/>}
   {tab==='Scheduled'&&(overview.campaigns.some(row=>['scheduled','running'].includes(row.status))?<Panel title="Scheduled and running"><CampaignRows rows={overview.campaigns.filter(row=>['scheduled','running'].includes(row.status))} onOpen={id=>{setTab('Campaigns');setOpen(id);}} onEdit={edit}/></Panel>:<p>Nothing is scheduled or running.</p>)}
   {tab==='Templates'&&<Templates request={request} admin={overview.access.admin}/>}
   {tab==='Suppression List'&&<Suppressions request={request} admin={overview.access.admin}/>}
   {tab==='Sending Health'&&<SendingHealth overview={overview}/>}
  </div>}
 </div>;
}
