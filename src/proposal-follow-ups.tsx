import {useEffect,useRef,useState} from 'react';
import {CalendarClock,ChevronDown,Plus,RefreshCw} from 'lucide-react';
import {defaultFollowUpSteps,followUpVariables,normalizeFollowUps,renderFollowUpTemplate} from './proposal-follow-up-templates.mjs';
import {followUpDate} from './follow-up-schedule.mjs';

export type Proposal={opportunityId:string;gcEmail:string;projectName:string;firstName:string;requestedBy:string;senderName?:string};
export type FollowUpTemplate={id:string;name:string;body:string;version:number;archived:boolean};
export type FollowUpStep={businessDays:number;templateId:string;templateVersion:number;body:string;time:string};
export type FollowUps={enabled:boolean;steps:FollowUpStep[]};
type Request=(action:string,body?:object)=>Promise<any>;
const failureText=(error:unknown,fallback:string)=>error instanceof Error?error.message:fallback;
const dateLabel=(value:string)=>new Date(value).toLocaleString('en-US',{timeZone:'America/Los_Angeles',dateStyle:'medium',timeStyle:'short'});
const initial=(templates:FollowUpTemplate[],proposal:Proposal):FollowUpStep[]=>defaultFollowUpSteps(templates,proposal) as FollowUpStep[];
function useRequestRef(request:Request) {
 const ref=useRef(request);ref.current=request;return ref;
}

// The exact text shown here is saved with the draft and used after the proposal is accepted.
export function ProposalFollowUpControls({proposal,subject='',value,onChange,request,disabled=false,available=true}:{proposal:Proposal;subject?:string;value?:FollowUps;onChange:(value:FollowUps)=>void;request:Request;disabled?:boolean;available?:boolean}) {
 const req=useRequestRef(request);
 const [templates,setTemplates]=useState<FollowUpTemplate[]|null>(null);
 const [error,setError]=useState('');
 const [attempt,setAttempt]=useState(0);
 const [open,setOpen]=useState(false);
 const selected=value||{enabled:false,steps:[]};
 useEffect(()=>{
  let alive=true;setError('');
  req.current('proposal-follow-up-templates').then(data=>{if(alive)setTemplates(data.templates);})
   .catch(error=>{if(alive)setError(failureText(error,'Could not load follow-up templates.'));});
  return ()=>{alive=false;};
 },[attempt,req]);
 const active=(templates||[]).filter(item=>!item.archived);
 function toggle(enabled:boolean) {
  const steps=selected.steps.length?selected.steps:initial(active,proposal);
  onChange({enabled,steps});if(enabled)setOpen(true);
 }
 function update(index:number,patch:Partial<FollowUpStep>) {
  onChange({...selected,steps:selected.steps.map((step,i)=>i===index?{...step,...patch}:step)});
 }
 function choose(index:number,id:string) {
  const item=active.find(template=>template.id===id);
  if(item)update(index,{templateId:item.id,templateVersion:item.version,body:renderFollowUpTemplate(item.body,proposal)});
 }
 function add() {
  const item=active[Math.min(selected.steps.length,active.length-1)];
  if(!item)return;
  const previous=selected.steps.at(-1)?.businessDays||0;
  onChange({...selected,steps:[...selected.steps,{businessDays:Math.min(60,previous+4),templateId:item.id,templateVersion:item.version,body:renderFollowUpTemplate(item.body,proposal),time:'09:00'}]});
 }
 let invalid='';
 if(selected.enabled)try {normalizeFollowUps(selected);}catch(error){invalid=failureText(error,'Review follow-ups.');}
 return <section className="proposal-follow-ups" aria-label="Proposal follow-ups">
  <header><b><CalendarClock size={16}/> Proposal follow-ups</b>
   <label><input type="checkbox" checked={selected.enabled} disabled={disabled||(!selected.enabled&&(!available||!active.length))} onChange={event=>toggle(event.target.checked)}/> Schedule follow-ups</label>
  </header>
  {error&&<p role="alert">{error} <button type="button" className="project-tag" onClick={()=>setAttempt(n=>n+1)}>Retry</button></p>}
  {!templates&&!error&&<small>Loading templates…</small>}
  {templates&&!active.length&&<small>No active templates are available.</small>}
  {!selected.enabled&&available&&active.length>0&&<small>Estimated send times in Pacific time if enabled · {
   (selected.steps.length?selected.steps:initial(active,proposal)).map(step=>{
    try {return dateLabel(followUpDate(new Date(),step.businessDays,step.time));} catch {return 'Check cadence';}
   }).join(' · ')}</small>}
  {selected.enabled&&<>
   <small>Turning this on authorizes the scheduled emails below once the original proposal is accepted.</small>
   {subject&&<small>Reply subject · {('Re: '+subject).slice(0,500)}</small>}
   <button type="button" className="project-tag" aria-expanded={open} onClick={()=>setOpen(!open)}><ChevronDown size={14}/> {open?'Hide previews':'Review previews'}</button>
   {open&&selected.steps.map((step,index)=>{
    let due='';try{due=dateLabel(followUpDate(new Date(),step.businessDays,step.time));}catch{}
    const current=active.find(item=>item.id===step.templateId&&item.version===step.templateVersion);
    return <article key={index} className="proposal-follow-up-step">
     <b>Follow-up {index+1}</b>
     <label>Template<select value={current?step.templateId:''} disabled={disabled} onChange={event=>choose(index,event.target.value)}>
      {!current&&<option value="">Template changed · select again</option>}
      {active.map(item=><option key={item.id} value={item.id}>{item.name} · v{item.version}</option>)}
     </select></label>
     <div className="proposal-follow-up-fields">
      <label>Business days after sending<input type="number" min={1} max={60} step={1} value={Number.isFinite(step.businessDays)?step.businessDays:''} disabled={disabled} onChange={event=>update(index,{businessDays:event.target.valueAsNumber})}/></label>
      <label>Pacific time<input type="time" value={step.time} disabled={disabled} onChange={event=>update(index,{time:event.target.value})}/></label>
     </div>
     {due&&<small>Estimated send · {due} PT</small>}
     <label>Message preview · edit as needed<textarea value={step.body} maxLength={10000} rows={6} disabled={disabled} onChange={event=>update(index,{body:event.target.value})}/></label>
     {selected.steps.length>1&&<button type="button" className="project-tag" disabled={disabled} onClick={()=>onChange({...selected,steps:selected.steps.filter((_,i)=>i!==index)})}>Remove follow-up</button>}
    </article>;
   })}
   {open&&selected.steps.length<3&&<button type="button" className="project-tag" disabled={disabled||!active.length} onClick={add}><Plus size={14}/> Add follow-up</button>}
   {invalid&&<p role="alert">{invalid}</p>}
   <small>Follow-ups are scheduled only after the proposal is accepted. Replies and other safety checks can stop them.</small>
  </>}
 </section>;
}

export function ProposalTemplateAdmin({request}:{request:Request}) {
 const req=useRequestRef(request);
 const [templates,setTemplates]=useState<FollowUpTemplate[]>([]);
 const [editing,setEditing]=useState<{id?:string;name:string;body:string}|null>(null);
 const [previewName,setPreviewName]=useState('');
 const [error,setError]=useState(''),[busy,setBusy]=useState(false),[loaded,setLoaded]=useState(false);
 const previewValues={firstName:previewName,projectName:'42 Main Street',senderName:'Taylor'};
 async function load() {
  setError('');setBusy(true);
  try {setTemplates((await req.current('proposal-follow-up-templates')).templates);setLoaded(true);}
  catch(error){setError(failureText(error,'Could not load templates.'));}
  finally{setBusy(false);}
 }
 useEffect(()=>{void load();},[]);
 async function change(input:object) {
  setBusy(true);setError('');
  try {setTemplates((await req.current('proposal-follow-up-templates',input)).templates);setEditing(null);}
  catch(error){setError(failureText(error,'Could not save templates.'));}
  finally{setBusy(false);}
 }
 return <div className="signature-fields">
  <p>Manage the templates available for proposal follow-ups. Changes create a new version. Existing schedules keep their approved text.</p>
  <button type="button" className="project-tag" disabled={busy} onClick={()=>void load()}><RefreshCw size={14}/> Refresh</button>
  {error&&<p role="alert">{error}</p>}
  {!loaded&&!error&&<p role="status">Loading templates…</p>}
  {loaded&&<label>Preview first name (optional)<input value={previewName} maxLength={100} onChange={event=>setPreviewName(event.target.value)} placeholder="No first name"/></label>}
  {templates.map(item=><article className="proposal-follow-up-step" key={item.id}>
   <b>{item.name} · v{item.version}{item.archived?' · Archived':''}</b>
   <details><summary>Preview template</summary><pre className="proposal-template-text">{renderFollowUpTemplate(item.body,previewValues)}</pre></details>
   <div className="proposal-follow-up-fields">
    <button type="button" className="project-tag" disabled={busy} onClick={()=>setEditing(item)}>Edit</button>
    <button type="button" className="project-tag" disabled={busy} onClick={()=>void change({op:item.archived?'restore':'archive',id:item.id})}>{item.archived?'Restore':'Archive'}</button>
   </div>
  </article>)}
  {!editing&&<button type="button" className="project-tag" disabled={busy} onClick={()=>setEditing({name:'',body:''})}><Plus size={14}/> New template</button>}
  {editing&&<section className="proposal-follow-up-step">
   <b>{editing.id?'Edit template':'New template'}</b>
   <label>Name<input value={editing.name} maxLength={100} onChange={event=>setEditing({...editing,name:event.target.value})}/></label>
   <label>Template text<textarea value={editing.body} maxLength={10000} rows={7} onChange={event=>setEditing({...editing,body:event.target.value})}/></label>
   <small>Variables {followUpVariables.map(name=>'{{'+name+'}}').join(', ')}</small>
   <div><b>Message preview</b><pre className="proposal-template-text">{renderFollowUpTemplate(editing.body,previewValues)}</pre></div>
   <button type="button" className="send" disabled={busy||!editing.name.trim()||!editing.body.trim()} onClick={()=>void change({op:editing.id?'update':'create',...editing})}>Save template</button>
   <button type="button" className="project-tag" disabled={busy} onClick={()=>setEditing(null)}>Cancel</button>
  </section>}
 </div>;
}

type ScheduleStep=FollowUpStep&{id:string;position:number;dueAt:string|null;state:string;sentAt:string|null;detail?:string};
type Schedule={id:string;proposal:Proposal;subject:string;sentAt:string|null;status:string;reason?:string;steps:ScheduleStep[];history:{action:string;detail?:string;at:string}[]};
const fixed=(step:ScheduleStep)=>['sent','skipped','failed'].includes(step.state);
const busyStep=(step:ScheduleStep)=>['sending','uncertain'].includes(step.state);
const selection=(step:FollowUpStep):FollowUpStep=>({businessDays:step.businessDays,time:step.time,templateId:step.templateId,templateVersion:step.templateVersion,body:step.body});
export function ProposalScheduleManager({request,onClose,initialId}:{request:Request;onClose:()=>void;initialId?:string}) {
 const req=useRequestRef(request);
 const [items,setItems]=useState<Schedule[]>([]),[templates,setTemplates]=useState<FollowUpTemplate[]>([]);
 const [selected,setSelected]=useState(initialId||''),[editing,setEditing]=useState<FollowUpStep[]|null>(null);
 const [busy,setBusy]=useState(false),[loaded,setLoaded]=useState(false),[error,setError]=useState('');
 const [confirm,setConfirm]=useState(false);
 async function load() {
  setBusy(true);setError('');
  try {
   const [s,t]=await Promise.all([req.current('proposal-follow-up-schedules'),req.current('proposal-follow-up-templates')]);
   setItems(s.items);setTemplates(t.templates);setLoaded(true);
  } catch(failure){setError(failureText(failure,'Could not load follow-ups.'));}
  finally{setBusy(false);}
 }
 useEffect(()=>{void load();},[]);
 const item=items.find(row=>row.id===selected);
 const active=templates.filter(t=>!t.archived);
 const canChange=item&&['active','paused'].includes(item.status)&&!item.steps.some(step=>step.state==='sending');
 const canEdit=canChange&&!item.steps.some(busyStep);
 async function change(operation:string,steps?:FollowUpStep[]) {
  if(!item)return;
  setBusy(true);setError('');
  try {
   const result=await req.current('proposal-follow-up-schedules',{id:item.id,operation,...(steps?{steps}:{})});
   setItems(previous=>previous.map(row=>row.id===item.id?result.item:row));setEditing(null);setConfirm(false);
  } catch(failure){setError(failureText(failure,'Could not update follow-ups.'));}
  finally{setBusy(false);}
 }
 function update(index:number,patch:Partial<FollowUpStep>) {
  setEditing(previous=>previous?.map((step,i)=>i===index?{...step,...patch}:step)||null);
 }
 function choose(index:number,id:string) {
  const t=active.find(template=>template.id===id);
  if(t&&item)update(index,{templateId:t.id,templateVersion:t.version,body:renderFollowUpTemplate(t.body,item.proposal)});
 }
 function add() {
  const t=active[0];if(!t||!item||!editing)return;
  const days=(editing.at(-1)?.businessDays||0)+4;
  setEditing([...editing,{businessDays:days,time:'09:00',templateId:t.id,templateVersion:t.version,body:renderFollowUpTemplate(t.body,item.proposal)}]);
 }
 let editError='';
 if(editing&&item?.sentAt)try {
  normalizeFollowUps({enabled:true,steps:editing});
  editing.forEach((step,index)=>{
   const old=item.steps[index];
   if(old&&fixed(old))return;
   if(old&&JSON.stringify(selection(old))===JSON.stringify(selection(step)))return;
   if(new Date(followUpDate(item.sentAt,step.businessDays,step.time)).getTime()<=Date.now())throw new Error('Edited follow-ups must be scheduled in the future.');
   const t=active.find(template=>template.id===step.templateId&&template.version===step.templateVersion);
   if(!t)throw new Error('Select a current template for each edited follow-up.');
  });
 } catch(failure){editError=failureText(failure,'Review the schedule.');}
 return <div className="modal-back centered" onClick={()=>{if(!busy)onClose();}}>
  <section className="signature-settings admin-console proposal-schedule-manager" role="dialog" aria-modal="true" aria-label="Proposal follow-up schedules" onClick={event=>event.stopPropagation()}
   onKeyDown={event=>{if(event.key==='Escape'&&!busy){event.stopPropagation();onClose();}}}>
   <header><b>Proposal follow-up schedules</b><button type="button" className="icon" title="Close schedules" disabled={busy} onClick={onClose}>×</button></header>
   <div className="signature-fields">
    <button type="button" className="project-tag" disabled={busy} onClick={()=>void load()}><RefreshCw size={14}/> Refresh</button>
    {error&&<p role="alert">{error}</p>}
    {!loaded&&!error&&<p role="status">Loading schedules…</p>}
    {loaded&&!items.length&&<p>No proposal follow-up schedules for this mailbox.</p>}
    {!item&&items.map(row=><button type="button" key={row.id} className="campaign-row" onClick={()=>{setSelected(row.id);setEditing(null);setConfirm(false);}}>
     <span><b>{row.proposal.projectName}</b><small>{row.proposal.gcEmail} · {row.subject}</small></span><span className="tag">{row.status}</span>
    </button>)}
    {item&&<>
     <button type="button" className="project-tag" onClick={()=>{setSelected('');setEditing(null);setConfirm(false);setError('');}}>All schedules</button>
     <b>{item.proposal.projectName}</b><small>{item.proposal.gcEmail} · {item.status}{item.sentAt?' · Proposal sent '+dateLabel(item.sentAt)+' PT':''}</small>
     {item.reason&&<p role="status">{item.reason}</p>}
     {(editing||item.steps).map((step,index)=>{
      const old=item.steps[index],locked=Boolean(old&&fixed(old));
      let due=old?.dueAt?dateLabel(old.dueAt):'';
      if (editing&&item.sentAt&&(!old||JSON.stringify(selection(old))!==JSON.stringify(selection(step)))) {
       try {due=dateLabel(followUpDate(item.sentAt,step.businessDays,step.time));} catch {due='';}
      }
      const current=active.find(t=>t.id===step.templateId&&t.version===step.templateVersion);
      return <article className="proposal-follow-up-step" key={index}>
       <b>Follow-up {index+1} {old&&<span className="tag">{old.state==='pending'&&old.detail?'held':old.state}</span>}</b>
       {editing&&!locked?<>
        <label>Template<select value={current?step.templateId:''} onChange={event=>choose(index,event.target.value)}>
         {!current&&<option value="">Select current template</option>}{active.map(t=><option value={t.id} key={t.id}>{t.name} · v{t.version}</option>)}
        </select></label>
        <div className="proposal-follow-up-fields">
         <label>Business days<input type="number" min={1} max={60} value={Number.isFinite(step.businessDays)?step.businessDays:''} onChange={event=>update(index,{businessDays:event.target.valueAsNumber})}/></label>
         <label>Pacific time<input type="time" value={step.time} onChange={event=>update(index,{time:event.target.value})}/></label>
        </div>
        <label>Message text<textarea rows={6} maxLength={10000} value={step.body} onChange={event=>update(index,{body:event.target.value})}/></label>
        {index===editing.length-1&&editing.length>1&&<button type="button" className="project-tag" onClick={()=>setEditing(editing.slice(0,-1))}>Remove follow-up</button>}
       </>:<pre className="proposal-template-text">{step.body}</pre>}
       {due&&<small>{editing?'Scheduled time':'Due'} · {due} PT</small>}
       {old?.detail&&<small>{old.detail}</small>}
      </article>;
     })}
     {editing?<>
      {editing.length<3&&<button type="button" className="project-tag" disabled={busy||!active.length} onClick={add}>Add follow-up</button>}
      {editError&&<p role="alert">{editError}</p>}
      <button type="button" className="send" disabled={busy||!!editError} onClick={()=>void change('edit',editing.map(selection))}>Save schedule</button>
      <button type="button" className="project-tag" disabled={busy} onClick={()=>setEditing(null)}>Cancel editing</button>
     </>:canChange&&<div className="proposal-follow-up-fields">
      {canEdit&&<button type="button" className="project-tag" disabled={busy} onClick={()=>setEditing(item.steps.map(selection))}>Edit future steps</button>}
      <button type="button" className="project-tag" disabled={busy} onClick={()=>void change(item.status==='active'?'pause':'resume')}>{item.status==='active'?'Pause':'Resume'}</button>
      {confirm?<><span>Cancel remaining follow-ups?</span><button type="button" className="project-tag" disabled={busy} onClick={()=>void change('cancel')}>Confirm cancellation</button>
       <button type="button" className="project-tag" onClick={()=>setConfirm(false)}>Keep schedule</button></>:<button type="button" className="project-tag" disabled={busy} onClick={()=>setConfirm(true)}>Cancel schedule</button>}
     </div>}
     <details><summary>Schedule history</summary>{item.history.map((entry,index)=><p key={index}><small>{dateLabel(entry.at)} PT</small> · {entry.action}{entry.detail&&' · '+entry.detail}</p>)}</details>
    </>}
   </div>
  </section>
 </div>;
}
