import {useEffect,useRef,useState} from 'react';
import {ExternalLink,RefreshCw,X} from 'lucide-react';

type Source={id:string;folder:string;subject:string;date:string;from:string;fromName?:string;excerpt?:string;messageId?:string};
type Match={id:string;name:string;stage:string;status:'eligible'|'stop'|'hold'};
type Candidate={id:string;source:Source;gc:string;matches:Match[];activity:string;uncertain:boolean;disposition:string;until:string;draftId:string;draftState:string;reason:string;canDraft:boolean};
type Request=(action:string,body?:object)=>Promise<any>;
type Props={request:Request;onClose:()=>void;onOpenThread:(source:Source)=>void;onOpenDraft:(id:string)=>void};
const errorText=(error:unknown)=>error instanceof Error?error.message:'The review queue could not be updated.';
const dateLabel=(value:string)=>value&&Number.isFinite(Date.parse(value))?new Date(value).toLocaleDateString('en-US',{timeZone:'America/Los_Angeles',dateStyle:'medium'}):'Unknown date';

export function ProposalFollowUpReview({request,onClose,onOpenThread,onOpenDraft}:Props) {
 const req=useRef(request);req.current=request;
 const [items,setItems]=useState<Candidate[]>([]);
 const [next,setNext]=useState<string|null>(null);
 const [busy,setBusy]=useState(false);
 const [error,setError]=useState('');
 const [showHandled,setShowHandled]=useState(false);
 const [selection,setSelection]=useState<Record<string,string>>({});
 async function scan(cursor?:string) {
  setBusy(true);setError('');
  try {
   const data=await req.current('proposal-follow-up-review',cursor?{operation:'scan',cursor}:undefined);
   setItems(previous=>cursor?[...previous,...(data.candidates||[]).filter((item:Candidate)=>!previous.some(p=>p.id===item.id))]:data.candidates||[]);
   setNext(data.next||null);
  } catch(error){setError(errorText(error));}
  finally{setBusy(false);}
 }
 useEffect(()=>{void scan();},[]);
 async function act(item:Candidate,operation:string) {
  setBusy(true);setError('');
  try {
   const data=await req.current('proposal-follow-up-review',{operation,id:item.id,selection:selection[item.id]||''});
   if(operation==='create-draft'||operation==='recover-draft') {
    if(!data.draftId) throw new Error('The draft could not be opened.');
    onClose();onOpenDraft(data.draftId);
   } else if(data.item) setItems(previous=>previous.map(p=>p.id===item.id?data.item:p));
  } catch(error){setError(errorText(error));}
  finally{setBusy(false);}
 }
 const visible=items.filter(item=>showHandled||!['dismissed','deferred'].includes(item.disposition));
 return <div className="modal-back centered" role="presentation" onMouseDown={event=>{if(event.target===event.currentTarget)onClose();}}>
  <section className="shortcuts proposal-review" role="dialog" aria-modal="true" aria-label="Older proposal follow-ups" style={{maxWidth:760,width:'min(760px, 95vw)',maxHeight:'85vh',overflow:'auto',background:'white',paddingBottom:16}}>
   <header style={{display:'flex',alignItems:'center',justifyContent:'space-between',gap:12}}>
    <h2>Older proposal follow-ups</h2>
    <button type="button" className="project-tag" aria-label="Close review" onClick={onClose}><X size={16}/></button>
   </header>
   <p>Review likely unanswered proposals from this mailbox. Creating a draft never schedules an email.</p>
   <div style={{display:'flex',gap:12,alignItems:'center',flexWrap:'wrap'}}>
    <button type="button" className="project-tag" disabled={busy} onClick={()=>void scan()}><RefreshCw size={14}/> Refresh</button>
    <label><input type="checkbox" checked={showHandled} onChange={event=>setShowHandled(event.target.checked)}/> Show deferred and dismissed</label>
   </div>
   {error&&<p role="alert">{error}</p>}
   {busy&&<p role="status">Checking proposals…</p>}
   {!busy&&!visible.length&&<p>No proposals to review on these pages.</p>}
   {visible.map(item=>{
    const eligible=item.matches.filter(m=>m.status==='eligible');
    const needsSelection=item.uncertain||item.matches.length!==1;
    return <article key={item.id} className="proposal-follow-up-step" style={{marginTop:12}}>
     <b>{item.matches.length===1?item.matches[0].name:item.source.subject}</b>
     <div>GC · {item.gc}</div>
     <small>Sent {dateLabel(item.source.date)} · {item.activity==='unanswered'?'No reply found':item.activity==='unknown'?'Reply status unavailable':item.activity}</small>
     {item.matches.length===1&&<small>Stage · {item.matches[0].stage||'Unavailable'}</small>}
     {item.uncertain&&<p>Opportunity match is uncertain. Verify the opportunity before drafting.</p>}
     {item.reason&&<small>{item.reason}</small>}
     {item.draftState==='created'&&<small>A draft was created. If it was sent or discarded, it will not be recreated.</small>}
     {needsSelection&&item.matches.length>0&&<label>Opportunity
      <select value={selection[item.id]||''} onChange={event=>setSelection(previous=>({...previous,[item.id]:event.target.value}))}>
       <option value="">Select an opportunity</option>
       {item.matches.map(m=><option key={m.id} value={m.id} disabled={m.status!=='eligible'}>{m.name} · {m.stage||m.status}</option>)}
      </select>
     </label>}
     {['dismissed','deferred'].includes(item.disposition)&&<small>{item.disposition}{item.until?' until '+dateLabel(item.until):''}</small>}
     <div style={{display:'flex',gap:8,flexWrap:'wrap',marginTop:8}}>
      <button type="button" className="project-tag" onClick={()=>{onClose();onOpenThread(item.source);}}><ExternalLink size={14}/> Open thread</button>
      {['dismissed','deferred'].includes(item.disposition)
       ?<button type="button" className="project-tag" disabled={busy} onClick={()=>void act(item,'restore')}>Restore</button>
       :<>
        <button type="button" className="project-tag" disabled={busy||!item.canDraft||!eligible.length||(needsSelection&&!selection[item.id])} onClick={()=>void act(item,item.draftState==='creating'?'recover-draft':'create-draft')}>{item.draftState==='creating'?'Recover interrupted draft':item.draftId?'Open draft':'Create editable draft'}</button>
        <button type="button" className="project-tag" disabled={busy} onClick={()=>void act(item,'defer')}>Defer 7 days</button>
        <button type="button" className="project-tag" disabled={busy} onClick={()=>void act(item,'dismiss')}>Dismiss</button>
       </>}
     </div>
    </article>;
   })}
   {next&&<button type="button" className="project-tag" disabled={busy} onClick={()=>void scan(next)}>Check older proposals</button>}
  </section>
 </div>;
}
