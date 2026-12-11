import {useId,useEffect,useRef,useState,type FormEvent,type KeyboardEvent as ReactKeyboardEvent,type PointerEvent as ReactPointerEvent} from 'react';

export type LeadFields=Record<string,string>;
export type DeskMatch={id:string;source?:string;name:string;projectName?:string;address:string;company:string;contact?:string;stage?:string;status:string;reason:string};
export type DuplicateQuery={address:string;companyName:string;projectName:string};
type LeadContact={id:string;name:string;firstName:string;lastName:string;email:string;phone:string;companyName:string;address:string;temperature:string};
type Lookup=(query:string,signal:AbortSignal)=>Promise<LeadContact[]>;
type Field={key:string;label:string;type?:string;required?:boolean;options?:string[]};
const fields:Field[]=[
 {key:'projectName',label:'Project name'},
 {key:'address',label:'Job address',required:true},
 {key:'companyName',label:'Company name',required:true},
 {key:'dueDate',label:'Bid due date',type:'date',required:true},
 {key:'firstName',label:'First name'},{key:'lastName',label:'Last name'},
 {key:'email',label:'Email',type:'email'},{key:'phone',label:'Phone',type:'tel'},
 {key:'contactType',label:'Contact type',options:['','General Contractor','Homeowner']},
 {key:'temperature',label:'Temperature',options:['','Cold','Warm','Hot','VIP']},
 {key:'planhubLink',label:'PlanHub link',type:'url'},{key:'photosLink',label:'Photos link',type:'url'},
];
const reasonLabels:Record<string,string>={
 same_address_company:'Same address and company',same_address:'Same address',
 same_building:'Same building',same_project_name:'Same project name',
};
type Check={state:'idle'|'checking'|'done'|'error';matches:DeskMatch[];checked:number;partial?:boolean};

// Create New Lead: the email pre-fills what it can; the user fixes the rest and submits once.
// Non-modal and draggable so the email behind it stays readable and copyable.
export function NewLeadDialog({initial,onSubmit,onClose,findDuplicates,lookupContacts}:{initial:LeadFields;lookupContacts?:Lookup;
 onSubmit:(lead:LeadFields)=>Promise<void>;onClose:()=>void;
 findDuplicates:(query:DuplicateQuery,signal:AbortSignal)=>Promise<{matches?:DeskMatch[];checked?:number;partial?:boolean}>}) {
 const dialog=useRef<HTMLDialogElement>(null);
 const drag=useRef<{id:number;x:number;y:number;left:number;top:number}|null>(null);
 const [position,setPosition]=useState<{left:number;top:number}|null>(null);
 const [minimized,setMinimized]=useState(false);
 const [values,setValues]=useState<LeadFields>(()=>({...initial,
  temperature:fieldOption(initial.temperature),contactType:initial.contactType||''}));
 const [pending,setPending]=useState(false);
 const [error,setError]=useState('');
 const [done,setDone]=useState(false);
 const [check,setCheck]=useState<Check>({state:'idle',matches:[],checked:0});
 const [retry,setRetry]=useState(0);
 const [confirmNew,setConfirmNew]=useState(false);
 const [deskBlocked,setDeskBlocked]=useState(false);
 useEffect(()=>{dialog.current?.show();},[]);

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

 async function submit(event:FormEvent) {
  event.preventDefault();
  if (pending||done) return;
  if (exact&&!confirmNew) {setError('Confirm this is a new bid before sending.');return;}
  setPending(true);setError('');
  try {await onSubmit(exact&&confirmNew?{...values,allowDuplicate:true} as unknown as LeadFields:values);setDone(true);}
  catch(failure) {
   // The Desk refused (likely duplicate) or could not check: the user may confirm and resend.
   if (['possible_duplicate','duplicate_check_failed'].includes((failure as {reason?:string}).reason||'')) {setDeskBlocked(true);setRetry(value=>value+1);}
   setError(failure instanceof Error?failure.message:'The lead could not be sent.');
  }
  finally {setPending(false);}
 }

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
   <p role="status">Lead sent to the Estimating Desk. It can take a minute to appear.</p>
   <div className="qualified-bid-pages"><button type="button" className="send bid-action bid-action-primary" onClick={()=>dialog.current?.close()}>Close</button></div>
  </div>:<form className="new-lead-body" onSubmit={e=>void submit(e)}>
   {lookupContacts&&<ContactLookup lookup={lookupContacts} onPick={contact=>setValues(current=>({...current,
    firstName:contact.firstName||(!contact.lastName?contact.name:''),lastName:contact.lastName,
    companyName:contact.companyName,email:contact.email,phone:contact.phone,temperature:fieldOption(contact.temperature),
   }))}/>}
   <DuplicateList check={check} onRetry={()=>setRetry(value=>value+1)}/>
   <div className="new-lead-grid">
    {fields.map(field=><label key={field.key}><span>{field.label}{field.required&&' *'}</span>
     {field.options?<select value={values[field.key]||''} onChange={e=>setValues({...values,[field.key]:e.target.value})}>
       {field.options.map(option=><option key={option} value={option}>{option||'Not set'}</option>)}</select>
      :<input type={field.type||'text'} required={field.required} maxLength={field.type==='url'?2000:300}
        value={values[field.key]||''} onChange={e=>setValues({...values,[field.key]:e.target.value})}/>}
    </label>)}
   </div>
   {exact&&<label className="new-lead-confirm"><input type="checkbox" checked={confirmNew} onChange={e=>setConfirmNew(e.target.checked)}/>
    This is a new bid, not a duplicate of an opportunity on the Desk.</label>}
   {error&&<p role="alert">{error}</p>}
   <div className="qualified-bid-pages">
    <button type="button" className="project-tag bid-action" disabled={pending} onClick={()=>dialog.current?.close()}>Cancel</button>
    <button type="submit" className="send bid-action bid-action-primary" disabled={pending||(exact&&!confirmNew)}>{pending?'Sending…':'Send to Estimating Desk'}</button>
   </div>
  </form>)}
 </dialog>;
}

function DuplicateList({check,onRetry}:{check:Check;onRetry:()=>void}) {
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
  </li>)}</ul>
 </div>;
}

function fieldOption(value?:string) {
 return ['Cold','Warm','Hot','VIP'].find(option=>option.toLowerCase()===String(value||'').toLowerCase())||'';
}

function ContactLookup({lookup,onPick}:{lookup:Lookup;onPick:(contact:LeadContact)=>void}) {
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
 const matches=current?.contacts||[];
 function choose(contact:LeadContact) {
  onPick(contact);setText('');setOpen(false);setResult(null);
 }
 return <div className="lead-contact-search">
  <label htmlFor={id}>Find an existing contact</label>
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
  <div role="listbox" aria-label="Matching contacts" id={id+'-options'} hidden={!matches.length}>
   {matches.map((contact,index)=><button type="button" role="option" tabIndex={-1} key={contact.id}
    id={id+'-'+index} aria-selected={active===index} onMouseDown={e=>e.preventDefault()} onClick={()=>choose(contact)}>
    <strong>{contact.name}</strong> {[contact.companyName,contact.phone,contact.email,contact.address].filter(Boolean).join(' · ')}
   </button>)}
  </div>
  {searching&&!matches.length&&<small role="status">{!current?'Searching contacts…':current.error?
   'Contact search is unavailable. Enter the details below.':'No matching contacts. Enter the details below.'}</small>}
 </div>;
}
