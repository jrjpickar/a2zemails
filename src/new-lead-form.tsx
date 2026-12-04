import {useEffect,useRef,useState,type FormEvent} from 'react';

export type LeadFields=Record<string,string>;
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

// Create New Lead: the email pre-fills what it can; the user fixes the rest and submits once.
export function NewLeadDialog({initial,onSubmit,onClose}:{initial:LeadFields;onSubmit:(lead:LeadFields)=>Promise<void>;onClose:()=>void}) {
 const dialog=useRef<HTMLDialogElement>(null);
 const [values,setValues]=useState<LeadFields>(()=>({...initial,
  temperature:fieldOption(initial.temperature),contactType:initial.contactType||''}));
 const [pending,setPending]=useState(false);
 const [error,setError]=useState('');
 const [done,setDone]=useState(false);
 useEffect(()=>{dialog.current?.showModal();},[]);

 async function submit(event:FormEvent) {
  event.preventDefault();
  if (pending||done) return;
  setPending(true);setError('');
  try {await onSubmit(values);setDone(true);}
  catch(failure) {setError(failure instanceof Error?failure.message:'The lead could not be sent.');}
  finally {setPending(false);}
 }

 return <dialog ref={dialog} className="ask-ai-dialog new-lead-dialog" aria-label="Create New Lead" onClose={onClose}>
  <header><strong>Create New Lead</strong></header>
  {done?<>
   <p role="status">Lead sent to the Estimating Desk. It can take a minute to appear.</p>
   <div className="qualified-bid-pages"><button type="button" className="send bid-action bid-action-primary" onClick={()=>dialog.current?.close()}>Close</button></div>
  </>:<form onSubmit={e=>void submit(e)}>
   <div className="new-lead-grid">
    {fields.map(field=><label key={field.key}><span>{field.label}{field.required&&' *'}</span>
     {field.options?<select value={values[field.key]||''} onChange={e=>setValues({...values,[field.key]:e.target.value})}>
       {field.options.map(option=><option key={option} value={option}>{option||'Not set'}</option>)}</select>
      :<input type={field.type||'text'} required={field.required} maxLength={field.type==='url'?2000:300}
        value={values[field.key]||''} onChange={e=>setValues({...values,[field.key]:e.target.value})}/>}
    </label>)}
   </div>
   {error&&<p role="alert">{error}</p>}
   <div className="qualified-bid-pages">
    <button type="button" className="project-tag bid-action" disabled={pending} onClick={()=>dialog.current?.close()}>Cancel</button>
    <button type="submit" className="send bid-action bid-action-primary" disabled={pending}>{pending?'Sending…':'Send to Estimating Desk'}</button>
   </div>
  </form>}
 </dialog>;
}

function fieldOption(value?:string) {
 return ['Cold','Warm','Hot','VIP'].find(option=>option.toLowerCase()===String(value||'').toLowerCase())||'';
}
