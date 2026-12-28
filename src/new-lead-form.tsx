import {useId,useEffect,useRef,useState,type FormEvent,type KeyboardEvent as ReactKeyboardEvent,type PointerEvent as ReactPointerEvent} from 'react';

export type LeadFields=Record<string,string>;
export type LeadUser={email:string;name:string};
export type AdditionalGc={contactId?:string;companyName:string;firstName?:string;lastName?:string;email?:string;phone?:string;temperature?:string};
export type LeadSubmission=Record<string,string|boolean|AdditionalGc[]|undefined>;
export type DeskMatch={id:string;source?:string;name:string;projectName?:string;address:string;company:string;contact?:string;stage?:string;status:string;reason:string};
export type DuplicateQuery={address:string;companyName:string;projectName:string;contactEmail?:string};
type LeadContact={id:string;name:string;firstName:string;lastName:string;email:string;phone:string;companyName:string;address:string;temperature:string};
export type LeadFile={part:string;name:string;size?:number};
type Lookup=(query:string,signal:AbortSignal)=>Promise<LeadContact[]>;
type Field={key:string;label:string;type?:string;required?:boolean;options?:string[];wide?:boolean};
const jobFields:Field[]=[
 {key:'projectName',label:'Project name',wide:true},
 {key:'address',label:'Job address',required:true,wide:true},
 {key:'dueDate',label:'Bid due date',type:'date',required:true},
];
const contactFields:Field[]=[
 {key:'companyName',label:'Company name',required:true,wide:true},
 {key:'firstName',label:'First name'},{key:'lastName',label:'Last name'},
 {key:'email',label:'Email',type:'email'},{key:'phone',label:'Phone',type:'tel'},
 {key:'contactType',label:'Contact type',options:['','General Contractor','Homeowner']},
 {key:'temperature',label:'Temperature',options:['','Cold','Warm','Hot','VIP']},
];
const linkFields:Field[]=[
 {key:'planhubLink',label:'PlanHub link',type:'url'},{key:'photosLink',label:'Photos link',type:'url'},
];
const reasonLabels:Record<string,string>={
 same_address_company:'Same address and company',same_address:'Same address',
 same_building:'Same building',same_project_name:'Same project name',same_contact:'Same contact',similar_name:'Similar name',
};
const norm=(value?:string)=>String(value||'').trim().toLowerCase().replace(/\s+/g,' ');
const digits10=(value?:string)=>String(value||'').replace(/\D/g,'').slice(-10);
// A match can take another GC only while it is open (not closed or lost).
export const isOpenMatch=(match:DeskMatch)=>!!match.id&&!/^(closed|lost)\b/i.test(match.status||'')&&!/\b(closed|lost)\b/i.test(match.stage||'');
// The GC is already on the parent when the company or phone matches what the Desk reported.
export const alreadyOnParent=(match:DeskMatch,gc:{companyName?:string;phone?:string})=>{
 const company=norm(gc.companyName),phone=digits10(gc.phone);
 return (!!company&&company===norm(match.company))||(phone.length===10&&digits10(match.contact)===phone);
};
// Create New Lead download links. Several files share one link, because each Desk link field holds one URL.
const fileLink=/^(https:\/\/\S+\?action=lead-file&id=)([\w-]{43}(?:,[\w-]{43})*)$/;
export function addFileLink(values:LeadFields,url:string):{values:LeadFields;field:string}|null {
 const next=fileLink.exec(url);
 for (const [key,field] of [['planhubLink','PlanHub link'],['photosLink','Photos link']]) {
  const current=(values[key]||'').trim();
  if (!current) return {values:{...values,[key]:url},field};
  const saved=fileLink.exec(current);
  if (!saved||!next||saved[1]!==next[1]) continue;
  const ids=saved[2].split(',');
  if (ids.includes(next[2])) return {values,field};
  if (ids.length<10) return {values:{...values,[key]:current+','+next[2]},field};
 }
 return null;
}
type Check={state:'idle'|'checking'|'done'|'error';matches:DeskMatch[];checked:number;partial?:boolean};

// Create New Lead: the email pre-fills what it can; the user fixes the rest and submits once.
// Non-modal and draggable so the email behind it stays readable and copyable.
export function NewLeadDialog({initial,onSubmit,onClose,findDuplicates,lookupContacts,signedInUser,loadOptions,files=[],createFileLink}:{initial:LeadFields;lookupContacts?:Lookup;
 files?:LeadFile[];createFileLink?:(file:LeadFile,signal:AbortSignal)=>Promise<string>;
 signedInUser:LeadUser;loadOptions:(signal:AbortSignal)=>Promise<{users:LeadUser[];self:LeadUser}>;
 onSubmit:(lead:LeadSubmission)=>Promise<void>;onClose:()=>void;
 findDuplicates:(query:DuplicateQuery,signal:AbortSignal)=>Promise<{matches?:DeskMatch[];checked?:number;partial?:boolean}>}) {
 const dialog=useRef<HTMLDialogElement>(null);
 const drag=useRef<{id:number;x:number;y:number;left:number;top:number}|null>(null);
 const [position,setPosition]=useState<{left:number;top:number}|null>(null);
 const [minimized,setMinimized]=useState(false);
 const [values,setValues]=useState<LeadFields>(()=>({...initial,
  temperature:fieldOption(initial.temperature),contactType:initial.contactType||'',assignedUserEmail:signedInUser.email}));
 const [users,setUsers]=useState<LeadUser[]>([signedInUser]);
 const [optionsState,setOptionsState]=useState<'loading'|'ready'|'error'>('loading');
 const [optionsRetry,setOptionsRetry]=useState(0);
 const [multipleGcs,setMultipleGcs]=useState(false);
 const [otherGcs,setOtherGcs]=useState<AdditionalGc[]>([]);
 const [manualGc,setManualGc]=useState<AdditionalGc|null>(null);
 const [pending,setPending]=useState(false);
 const [error,setError]=useState('');
 const [done,setDone]=useState(false);
 const [check,setCheck]=useState<Check>({state:'idle',matches:[],checked:0});
 const [retry,setRetry]=useState(0);
 const [confirmNew,setConfirmNew]=useState(false);
 const [deskBlocked,setDeskBlocked]=useState(false);
 const [linkTo,setLinkTo]=useState<DeskMatch|null>(null);
 const fileCopy=useRef<AbortController|null>(null);
 useEffect(()=>()=>fileCopy.current?.abort(),[]);
 const [fileLinks,setFileLinks]=useState<Record<string,{state:'working'|'done'|'error';url?:string;text?:string}>>({});
 const headings=useId();
 const valuesRef=useRef(values);
 valuesRef.current=values;
 const planFiles=files.filter(file=>/\.(pdf|zip)$/i.test(file.name));
 const creating=Object.values(fileLinks).some(item=>item.state==='working');
 const [doneText,setDoneText]=useState('Lead sent to the Estimating Desk. It can take a minute to appear.');
 useEffect(()=>{dialog.current?.show();},[]);
 useEffect(()=>{
  const controller=new AbortController();
  setOptionsState('loading');
  loadOptions(controller.signal).then(data=>{
   if (controller.signal.aborted) return;
   setUsers(data.users);setOptionsState('ready');
   setValues(current=>({...current,assignedUserEmail:data.users.some(user=>user.email===current.assignedUserEmail)?current.assignedUserEmail:data.self.email}));
  }).catch(()=>{if(!controller.signal.aborted)setOptionsState('error');});
  return ()=>controller.abort();
 },[loadOptions,optionsRetry]);

 const query={address:values.address||'',companyName:values.companyName||'',projectName:values.projectName||''};
 const queryKey=JSON.stringify(query);
 useEffect(()=>{
  if (!query.address.trim()&&!query.projectName.trim()) {setCheck({state:'idle',matches:[],checked:0});return;}
  const controller=new AbortController();
  setCheck(value=>({...value,state:'checking'}));
  const timer=setTimeout(()=>{
   findDuplicates(query,controller.signal)
    .then(result=>{if (!controller.signal.aborted) setCheck({state:'done',matches:Array.isArray(result.matches)?result.matches:[],checked:result.checked||0,partial:result.partial});})
    .catch(()=>{if (!controller.signal.aborted) setCheck({state:'error',matches:[],checked:0});});
  },600);
  return ()=>{clearTimeout(timer);controller.abort();};
 // eslint-disable-next-line react-hooks/exhaustive-deps
 },[queryKey,retry]);
 // A change to the address or company is a new question for the user.
 useEffect(()=>{setConfirmNew(false);setDeskBlocked(false);},[queryKey]);

 const exact=check.matches.some(match=>match.reason==='same_address_company')||deskBlocked;

 useEffect(()=>{
  const resize=()=>setPosition(value=>value&&clamp(value.left,value.top));
  window.addEventListener('resize',resize);
  return ()=>window.removeEventListener('resize',resize);
 },[]);
 function clamp(left:number,top:number) {
  const rect=dialog.current?.getBoundingClientRect();
  if (!rect) return {left,top};
  // Keep the whole panel, including Send, inside the window.
  return {left:Math.min(Math.max(0,window.innerWidth-rect.width),Math.max(0,left)),
   top:Math.min(Math.max(0,window.innerHeight-rect.height),Math.max(0,top))};
 }
 function begin(event:ReactPointerEvent<HTMLElement>) {
  if (window.innerWidth<=760||event.button!==0||(event.target as HTMLElement).closest('button')) return;
  const rect=dialog.current?.getBoundingClientRect();
  if (!rect) return;
  event.preventDefault();
  event.currentTarget.setPointerCapture(event.pointerId);
  drag.current={id:event.pointerId,x:event.clientX,y:event.clientY,left:rect.left,top:rect.top};
 }
 function move(event:ReactPointerEvent<HTMLElement>) {
  const point=drag.current;
  if (point?.id!==event.pointerId) return;
  setPosition(clamp(point.left+event.clientX-point.x,point.top+event.clientY-point.y));
 }
 function end(event:ReactPointerEvent<HTMLElement>) {
  if (drag.current?.id===event.pointerId) drag.current=null;
 }
 function keyDown(event:ReactKeyboardEvent<HTMLDialogElement>) {
  if (event.key!=='Escape') return;
  event.stopPropagation();
  if (!pending) dialog.current?.close();
 }

 async function makeFileLink(file:LeadFile) {
  if (!createFileLink||creating||fileCopy.current) return;
  const copy=new AbortController();
  fileCopy.current=copy;
  setFileLinks(current=>({...current,[file.part]:{state:'working'}}));
  try {
   const url=await createFileLink(file,copy.signal);
   if (copy.signal.aborted) return;
   // The user may have typed while the file was copying, so use the current fields.
   const added=addFileLink(valuesRef.current,url);
   if (added) setValues(added.values);
   setFileLinks(current=>({...current,[file.part]:{state:'done',url,text:added?'Added to '+added.field:'Both link fields are in use. Copy this link.'}}));
  } catch(failure) {
   if (copy.signal.aborted) return;
   setFileLinks(current=>({...current,[file.part]:{state:'error',text:failure instanceof Error?failure.message:'Could not create the download link.'}}));
  } finally {fileCopy.current=null;}
 }

 async function submit(event:FormEvent) {
  event.preventDefault();
  if (pending||done||creating||optionsState!=='ready') return;
  if (linkTo) {
   if (!(values.companyName||'').trim()) {setError('Company name is required.');return;}
   if (alreadyOnParent(linkTo,values)) {setError('This GC is already on '+linkTo.name+'.');return;}
   const {address:_a,projectName:_p,dueDate:_d,planhubLink:_l,photosLink:_f,assignedUserEmail:_u,...gc}=values;
   setPending(true);setError('');
   try {await onSubmit({...gc,linkToOpportunityId:linkTo.id,multipleGcs:true,other_gcs:[]});
    setDoneText('Added as another GC on '+(linkTo.name||linkTo.address||'the opportunity')+'.');setDone(true);}
   catch(failure) {setError(failure instanceof Error?failure.message:'The GC could not be added.');}
   finally {setPending(false);}
   return;
  }
  if (multipleGcs&&manualGc) {setError('Add or cancel the additional GC before sending.');return;}
  if (exact&&!confirmNew) {setError('Confirm this is a new bid before sending.');return;}
  setPending(true);setError('');
  try {await onSubmit({...values,multipleGcs,other_gcs:multipleGcs?otherGcs:[],...(exact&&confirmNew?{allowDuplicate:true}:{})});setDone(true);}
  catch(failure) {
   // The Desk refused (likely duplicate) or could not check: the user may confirm and resend.
   if (['possible_duplicate','duplicate_check_failed'].includes((failure as {reason?:string}).reason||'')) {setDeskBlocked(true);setRetry(value=>value+1);}
   setError(failure instanceof Error?failure.message:'The lead could not be sent.');
  }
  finally {setPending(false);}
 }

 const renderField=(field:Field)=><label key={field.key} className={field.wide?'wide':undefined}><span>{field.label}{field.required&&' *'}</span>
  {field.options?<select value={values[field.key]||''} onChange={e=>setValues({...values,[field.key]:e.target.value})}>
    {field.options.map(option=><option key={option} value={option}>{option||'Not set'}</option>)}</select>
   :<input type={field.type||'text'} required={field.required} maxLength={field.type==='url'?2000:300}
     placeholder={field.type==='url'?'https://':undefined} value={values[field.key]||''} onChange={e=>setValues({...values,[field.key]:e.target.value})}/>}
 </label>;

 return <dialog ref={dialog} className={'ask-ai-dialog new-lead-dialog'+(minimized?' minimized':'')} aria-label="Create New Lead"
  onClose={onClose} onKeyDown={keyDown} style={position?{left:position.left+'px',top:position.top+'px',right:'auto'}:undefined}>
  <header className="new-lead-header" onPointerDown={begin} onPointerMove={move} onPointerUp={end} onPointerCancel={end}
   onDoubleClick={()=>setPosition(null)} title="Drag to move. Double-click to reset.">
   <strong>Create New Lead</strong>
   <span className="new-lead-tools">
    <button type="button" aria-label={minimized?'Expand':'Minimize'} aria-expanded={!minimized} onClick={()=>setMinimized(value=>!value)}>{minimized?'▢':'–'}</button>
    <button type="button" aria-label="Close" disabled={pending} onClick={()=>dialog.current?.close()}>×</button>
   </span>
  </header>
  {!minimized&&(done?<div className="new-lead-body">
   <p className="new-lead-done" role="status">{doneText}</p>
   <div className="new-lead-actions"><button type="button" className="send bid-action bid-action-primary" onClick={()=>dialog.current?.close()}>Close</button></div>
  </div>:<form className="new-lead-body" onSubmit={e=>void submit(e)}>
   {linkTo?<div className="new-lead-dupes warn" role="status">
    <strong>Add GC to {linkTo.name||linkTo.address}</strong>
    <p>Address, project and due date come from this opportunity{[linkTo.address,linkTo.projectName].filter(Boolean).length?' ('+[linkTo.projectName,linkTo.address].filter(Boolean).join(' · ')+')':''}. The Desk sets where this GC starts.</p>
    <button type="button" className="link-button" disabled={pending} onClick={()=>{setLinkTo(null);setError('');}}>Create a separate opportunity instead</button>
   </div>:<DuplicateList check={check} onRetry={()=>setRetry(value=>value+1)} onLink={match=>{setLinkTo(match);setError('');}}/>}
   {!linkTo&&<section className="new-lead-section" aria-labelledby={headings+'-job'}>
    <h3 id={headings+'-job'}>Job</h3>
    <div className="new-lead-grid">
     {jobFields.map(renderField)}
     <label><span>Assigned user *</span><select required value={values.assignedUserEmail} disabled={optionsState!=='ready'}
      onChange={event=>setValues({...values,assignedUserEmail:event.target.value})}>
      {users.map(user=><option key={user.email} value={user.email}>{user.name}{user.email===signedInUser.email?' (you)':''}</option>)}
     </select></label>
    </div>
   </section>}
   <section className="new-lead-section" aria-labelledby={headings+'-contact'}>
    <h3 id={headings+'-contact'}>Company and contact</h3>
    {lookupContacts&&<ContactLookup lookup={lookupContacts} onPick={contact=>setValues(current=>({...current,
     firstName:contact.firstName||(!contact.lastName?contact.name:''),lastName:contact.lastName,
     companyName:contact.companyName,email:contact.email,phone:contact.phone,temperature:fieldOption(contact.temperature),
    }))}/>}
    <div className="new-lead-grid">{contactFields.map(renderField)}</div>
   </section>
   {!linkTo&&<section className="new-lead-section" aria-labelledby={headings+'-links'}>
    <h3 id={headings+'-links'}>Links and files</h3>
    <div className="new-lead-grid">{linkFields.map(renderField)}</div>
    {createFileLink&&planFiles.length>0&&<fieldset className="new-lead-files"><legend>PDF and ZIP files in this email</legend>
     <p>Anyone with the link can download the file. The link does not expire.</p>
     <ul>{planFiles.map(file=>{const item=fileLinks[file.part];return <li key={file.part}>
      <span>{file.name}{item?.text&&<small role={item.state==='error'?'alert':'status'}>{item.text}</small>}</span>
      {item?.state==='done'?<a className="project-tag" href={item.url} target="_blank" rel="noopener noreferrer">Open link</a>
       :<button type="button" className="project-tag" disabled={creating||pending} aria-label={'Create download link for '+file.name} onClick={()=>void makeFileLink(file)}>
        {item?.state==='working'?'Copying attachment…':item?.state==='error'?'Try again':'Create download link'}</button>}
     </li>;})}</ul>
    </fieldset>}
   </section>}
   {optionsState==='loading'&&<p role="status">Loading assigned users…</p>}
   {optionsState==='error'&&<p role="alert">Lead options could not load from the Estimating Desk. <button type="button" className="link-button" onClick={()=>setOptionsRetry(value=>value+1)}>Retry</button></p>}
   <label className="new-lead-confirm"><input type="checkbox" checked={linkTo?true:multipleGcs} disabled={!!linkTo} onChange={event=>setMultipleGcs(event.target.checked)}/>
    Multiple GCs bidding</label>
   {multipleGcs&&!linkTo&&<fieldset className="new-lead-other-gcs"><legend>Additional GCs bidding</legend>
    <p>The Company name above is the primary GC. Add the other bidding GCs below.</p>
    {otherGcs.length>0&&<ul>{otherGcs.map((gc,index)=><li key={gc.contactId||gc.companyName}>
     <span><strong>{gc.companyName}</strong>{gc.email&&<small>{gc.email}</small>}</span>
     <button type="button" className="project-tag" aria-label={'Remove '+gc.companyName} onClick={()=>setOtherGcs(current=>current.filter((_,at)=>at!==index))}>Remove</button>
    </li>)}</ul>}
    {otherGcs.length<20&&<>
     {lookupContacts&&<ContactLookup lookup={lookupContacts} label="Find an additional GC" excludedCompanies={[values.companyName||'',...otherGcs.map(gc=>gc.companyName)]}
      onPick={contact=>setOtherGcs(current=>[...current,{contactId:contact.id,companyName:contact.companyName||contact.name,
       firstName:contact.firstName,lastName:contact.lastName,email:contact.email,phone:contact.phone,temperature:fieldOption(contact.temperature)}])}/>}
     {manualGc?<div className="new-lead-grid">
      <label><span>Additional GC company *</span><input maxLength={120} value={manualGc.companyName} onChange={event=>setManualGc({...manualGc,companyName:event.target.value})}/></label>
      <label><span>Additional GC phone *</span><input type="tel" maxLength={40} value={manualGc.phone||''} onChange={event=>setManualGc({...manualGc,phone:event.target.value})}/></label>
      <button type="button" className="project-tag" onClick={()=>{
       const key=manualGc.companyName.trim().toLowerCase().replace(/\s+/g,' ');
       if(!key||!/^1?\d{10}$/.test((manualGc.phone||'').replace(/\D/g,''))){setError('Enter the additional GC company and a 10-digit phone number.');return;}
       if([values.companyName,...otherGcs.map(gc=>gc.companyName)].some(value=>String(value||'').trim().toLowerCase().replace(/\s+/g,' ')===key)){setError('This GC is already selected.');return;}
       setOtherGcs(current=>[...current,{...manualGc,companyName:manualGc.companyName.trim()}]);setManualGc(null);setError('');
      }}>Add GC</button><button type="button" className="project-tag" onClick={()=>setManualGc(null)}>Cancel GC</button>
     </div>:<button type="button" className="project-tag" onClick={()=>setManualGc({companyName:'',phone:''})}>Add a GC manually</button>}
    </>}
    {otherGcs.length>=20&&<p role="status">20 additional GCs selected.</p>}
   </fieldset>}
   {exact&&!linkTo&&<label className="new-lead-confirm"><input type="checkbox" checked={confirmNew} onChange={e=>setConfirmNew(e.target.checked)}/>
    This is a new bid, not a duplicate of an opportunity on the Desk.</label>}
   <div className="new-lead-actions">
    {error&&<p role="alert">{error}</p>}
    <button type="button" className="project-tag bid-action" disabled={pending} onClick={()=>dialog.current?.close()}>Cancel</button>
    <button type="submit" className="send bid-action bid-action-primary" disabled={pending||creating||optionsState!=='ready'||!linkTo&&(multipleGcs&&!!manualGc||(exact&&!confirmNew))}>{pending?'Sending…':linkTo?'Add as another GC':'Send to Estimating Desk'}</button>
   </div>
  </form>)}
 </dialog>;
}

function DuplicateList({check,onRetry,onLink}:{check:Check;onRetry:()=>void;onLink:(match:DeskMatch)=>void}) {
 if (check.state==='idle') return null;
 if (check.state==='error') return <div className="new-lead-dupes warn" role="status">
  Could not check the Estimating Desk for duplicates. <button type="button" className="link-button" onClick={onRetry}>Try again</button></div>;
 if (check.state==='checking'&&!check.matches.length) return <div className="new-lead-dupes" role="status">Checking the Estimating Desk for duplicates…</div>;
 if (check.partial&&!check.matches.length) return <div className="new-lead-dupes warn" role="status">Some duplicate checks could not finish. <button type="button" className="link-button" onClick={onRetry}>Try again</button></div>;
 if (!check.matches.length) return <div className="new-lead-dupes ok" role="status">No matching opportunities among {check.checked} on the Estimating Desk.</div>;
 return <div className={'new-lead-dupes warn'+(check.state==='checking'?' stale':'')} role="status">
  <strong>Possible duplicates on the Estimating Desk</strong>
  {check.partial&&<p>Some checks could not finish. <button type="button" className="link-button" onClick={onRetry}>Try again</button></p>}
  <ul>{check.matches.map(match=><li key={match.id||match.name+match.address}>
   <span className="dupe-reason">{reasonLabels[match.reason]||'Match'}</span>
   <span className="dupe-name">{match.name||match.address||'Untitled opportunity'}</span>
   <span className="dupe-meta">{[match.projectName&&match.projectName!==match.name?match.projectName:'',match.company,
    match.address&&match.address!==match.name?match.address:'',match.stage||match.status].filter(Boolean).join(' · ')}</span>
   {isOpenMatch(match)&&<button type="button" className="project-tag" aria-label={'Add as another GC on '+(match.name||match.address)} onClick={()=>onLink(match)}>Add as another GC</button>}
  </li>)}</ul>
 </div>;
}

function fieldOption(value?:string) {
 return ['Cold','Warm','Hot','VIP'].find(option=>option.toLowerCase()===String(value||'').toLowerCase())||'';
}

function ContactLookup({lookup,onPick,label='Find an existing contact',excludedCompanies=[]}:{lookup:Lookup;onPick:(contact:LeadContact)=>void;label?:string;excludedCompanies?:string[]}) {
 const id=useId();
 const [text,setText]=useState('');
 const [open,setOpen]=useState(false);
 const [active,setActive]=useState(0);
 const [result,setResult]=useState<{query:string;contacts:LeadContact[];error?:boolean}|null>(null);
 const query=text.trim();
 const searching=open&&query.length>=2;
 useEffect(()=>{
  if (!searching) return;
  const controller=new AbortController();
  const timer=setTimeout(async()=>{
   try {
    const contacts=await lookup(query,controller.signal);
    if (!controller.signal.aborted) setResult({query,contacts});
   } catch {
    if (!controller.signal.aborted) setResult({query,contacts:[],error:true});
   }
  },250);
  return ()=>{clearTimeout(timer);controller.abort();};
 },[lookup,searching,query]);
 const current=searching&&result?.query===query?result:null;
 const excluded=new Set(excludedCompanies.map(value=>value.trim().toLowerCase().replace(/\s+/g,' ')));
 const matches=(current?.contacts||[]).filter(contact=>!excluded.has((contact.companyName||contact.name).trim().toLowerCase().replace(/\s+/g,' ')));
 function choose(contact:LeadContact) {
  onPick(contact);setText('');setOpen(false);setResult(null);
 }
 return <div className="lead-contact-search">
  <label htmlFor={id}>{label}</label>
  <input id={id} role="combobox" autoComplete="off" aria-autocomplete="list" maxLength={80}
   placeholder="Name, company, phone, or email" value={text} aria-expanded={!!matches.length}
   aria-controls={id+'-options'} aria-activedescendant={matches[active]?id+'-'+active:undefined}
   onFocus={()=>setOpen(true)} onBlur={()=>setOpen(false)}
   onChange={e=>{setText(e.target.value);setOpen(true);setActive(0);if(e.target.value.trim()!==query)setResult(null);}}
   onKeyDown={e=>{
    if (e.nativeEvent.isComposing) return;
    if (e.key==='Escape'&&searching) {e.preventDefault();e.stopPropagation();setOpen(false);}
    if (e.key==='Enter') {e.preventDefault();if (matches[active]) choose(matches[active]);}
    if (matches.length&&(e.key==='ArrowDown'||e.key==='ArrowUp')) {
     e.preventDefault();setActive((active+matches.length+(e.key==='ArrowDown'?1:-1))%matches.length);
    }
   }}/>
  <div role="listbox" aria-label={label+' matches'} id={id+'-options'} hidden={!matches.length}>
   {matches.map((contact,index)=><button type="button" role="option" tabIndex={-1} key={contact.id}
    id={id+'-'+index} aria-selected={active===index} onMouseDown={e=>e.preventDefault()} onClick={()=>choose(contact)}>
    <strong>{contact.name}</strong> {[contact.companyName,contact.phone,contact.email,contact.address].filter(Boolean).join(' · ')}
   </button>)}
  </div>
  {searching&&!matches.length&&<small role="status">{!current?'Searching contacts…':current.error?
   'Contact search is unavailable. Enter the details below.':'No matching contacts. Enter the details below.'}</small>}
 </div>;
}
