import {useEffect,useState,type FormEvent} from 'react';
import {ConfirmButton,RuleFields,errorText,when,type Rules} from './campaign-ui';

type Request=(path:string,body?:object)=>Promise<any>;
type Box=Rules&{email:string;name:string;protected:boolean;hasPassword:boolean;enabled:boolean;senderName:string;replyTo:string;sentToday:number;remainingToday:number;dns:Record<string,{status:string;detail:string}>|null;lastError:string};
type Data={settings:{pausedAll:boolean;businessName:string;mailingAddress:string;sendingEnabled:boolean;workerSeenAt:string|null};limits:{daily:number;hourly:number};mailboxes:Box[];
 managers:{email:string;mailboxes:string[]}[];users:{email:string;name:string;role:string}[];events:{at:string;actor:string;action:string;mailbox:string|null}[]};

function MailboxForm({box,data,busy,save}:{box:Box;data:Data;busy:boolean;save:(input:object)=>Promise<boolean>}) {
 const [form,setForm]=useState(box),[confirmEmail,setConfirmEmail]=useState('');
 const {daily_limit,hourly_limit,days,start_minute,end_minute,timezone}=form;
 const input=(enabled:boolean)=>({email:box.email,enabled,senderName:form.senderName,replyTo:form.replyTo,daily_limit,hourly_limit,days,start_minute,end_minute,timezone,confirmEmail});
 return <form className="campaign-box" onSubmit={(event:FormEvent)=>{event.preventDefault();void save(input(box.enabled));}}>
  <div className="campaign-grid">
   <label>Sender name (optional)<input value={form.senderName} maxLength={80} placeholder="Leave blank to send from the email address" disabled={busy} onChange={event=>setForm({...form,senderName:event.target.value})}/><small>Leave blank to show only the mailbox address in the From field.</small></label>
   <label>Replies go to<select value={form.replyTo} disabled={busy} onChange={event=>setForm({...form,replyTo:event.target.value})}><option value="">This mailbox</option>
    {data.users.filter(user=>user.email!==box.email).map(user=><option key={user.email} value={user.email}>{user.email}</option>)}</select></label>
  </div>
  <RuleFields rules={form} limits={data.limits} disabled={busy} onChange={rules=>setForm({...form,...rules})}/>
  <small>Campaigns that already launched keep their earlier reply address.</small>
  <small>Defaults: 25 a day, 10 an hour, Monday to Friday, 8 AM to 4 PM Pacific. Limits never rise on their own. The caps ({data.limits.hourly} an hour, {data.limits.daily} a day) match the lowest IONOS sending tier.</small>
  {!box.hasPassword&&<p role="alert">Save this mailbox password in the Team tab before you turn on sending.</p>}
  {!box.enabled&&box.protected&&<label>This is a primary business mailbox. Bulk sending can hurt delivery of its normal email. Type {box.email} to turn it on<input value={confirmEmail} autoComplete="off" disabled={busy} onChange={event=>setConfirmEmail(event.target.value)}/></label>}
  <div className="campaign-actions">
   <button className="project-tag" disabled={busy}>Save settings</button>
   {box.enabled?<button type="button" className="project-tag rose" disabled={busy} onClick={()=>void save({email:box.email,enabled:false})}>Turn off now</button>:
    <button type="button" className="send" disabled={busy||!box.hasPassword||(box.protected&&confirmEmail.trim().toLowerCase()!==box.email)} onClick={()=>void save(input(true))}>Turn on campaign sending</button>}
  </div>
 </form>;
}

export function CampaignAdmin({request}:{request:Request}) {
 const [data,setData]=useState<Data|null>(null),[open,setOpen]=useState(''),[busy,setBusy]=useState(false),[note,setNote]=useState(''),[error,setError]=useState('');
 const [manager,setManager]=useState(''),[allowed,setAllowed]=useState<string[]>([]);
 const load=async()=>setData(await request('campaigns',{op:'admin-get'}));
 useEffect(()=>{load().catch(failure=>setError(errorText(failure,'Could not load campaign settings.')));},[]);
 async function save(op:string,input:object,done='Saved.') {
  setBusy(true);setError('');setNote('');
  try {await request('campaigns',{op,...input});await load();setNote(done);return true;}
  catch(failure) {setError(errorText(failure,'The change did not save.'));return false;}
  finally {setBusy(false);}
 }
 if (!data) return <div className="signature-fields"><p role={error?'alert':'status'}>{error||'Loading campaign settings…'}</p></div>;
 const enabled=data.mailboxes.filter(box=>box.enabled);
 return <div className="signature-fields campaign-admin">
  {error&&<p role="alert">{error}</p>}{note&&<p role="status">{note}</p>}
  <div className="admin-toolbar"><div><b>{data.settings.pausedAll?'All campaigns are paused':enabled.length?'Campaign sending is on for '+enabled.length+(enabled.length===1?' mailbox':' mailboxes'):'No mailbox may send campaigns'}</b>
    <small> Worker last ran: {when(data.settings.workerSeenAt)}</small></div>
   {data.settings.pausedAll?<ConfirmButton label="Resume all campaigns" question="Let running campaigns send again?" confirm="Resume" disabled={busy} onConfirm={()=>void save('pause-all',{paused:false},'Campaigns can send again.')}/>:
    <button type="button" className="project-tag rose" disabled={busy} onClick={()=>void save('pause-all',{paused:true},'All campaigns are paused.')}>Pause all campaigns</button>}
  </div>
  {!data.settings.sendingEnabled&&<p role="alert">Sending is off for this whole deployment. Set CAMPAIGN_SENDING_ENABLED to true in Netlify when you are ready.</p>}

  <form className="team-onboard" onSubmit={event=>{event.preventDefault();const fields=new FormData(event.currentTarget);void save('admin-settings',{businessName:fields.get('business'),mailingAddress:fields.get('address')});}}>
   <b>Business details in every email</b>
   <p>United States law requires a real mailing address in marketing email. Campaigns cannot launch without one.</p>
   <label>Business name<input name="business" required maxLength={100} defaultValue={data.settings.businessName} disabled={busy}/></label>
   <label>Mailing address<input name="address" maxLength={200} defaultValue={data.settings.mailingAddress} placeholder="Street or PO box, city, state, ZIP" disabled={busy}/></label>
   <button className="send" disabled={busy}>Save details</button>
  </form>

  <b>Mailboxes</b>
  <p>Every mailbox starts off. Normal email is not affected by these switches.</p>
  <ul className="campaign-list">{data.mailboxes.map(box=><li key={box.email}>
   <button type="button" className="campaign-row" aria-expanded={open===box.email} onClick={()=>setOpen(open===box.email?'':box.email)}>
    <span><b>{box.email}</b><small>{box.enabled?box.sentToday+' sent today, '+box.remainingToday+' left. '+box.daily_limit+' a day, '+box.hourly_limit+' an hour':box.protected?'Primary business mailbox':'Not used for campaigns'}{box.lastError&&' · '+box.lastError}</small></span>
    <span className={'tag '+(box.enabled?'green':'gray')}>{box.enabled?'On':'Off'}</span></button>
   {open===box.email&&<MailboxForm key={box.email+box.enabled+box.senderName} box={box} data={data} busy={busy} save={input=>save('admin-mailbox',input)}/>}
  </li>)}</ul>

  <form className="team-onboard" onSubmit={event=>{event.preventDefault();void save('admin-manager',{email:manager,mailboxes:allowed}).then(done=>{if(done){setManager('');setAllowed([]);}});}}>
   <b>Campaign managers</b>
   <p>Senior admins can always run campaigns. Other people need to be added here, with the mailboxes they may send from.</p>
   {data.managers.length>0&&<ul className="keyword-list">{data.managers.map(item=><li key={item.email}><span><b>{item.email}</b> <small>{item.mailboxes.join(', ')}</small></span>
    <button type="button" className="project-tag" disabled={busy} aria-label={'Remove '+item.email} onClick={()=>void save('admin-manager',{email:item.email,remove:true},'Access removed.')}>Remove</button></li>)}</ul>}
   <label>Person<select value={manager} required disabled={busy} onChange={event=>{setManager(event.target.value);setAllowed(data.managers.find(item=>item.email===event.target.value)?.mailboxes||[]);}}>
    <option value="">Choose a person</option>{data.users.filter(user=>user.role!=='senior').map(user=><option key={user.email} value={user.email}>{user.name} ({user.email})</option>)}</select></label>
   {manager&&<fieldset className="note-skip"><legend>May send from</legend>{enabled.length?enabled.map(box=><label key={box.email}><input type="checkbox" checked={allowed.includes(box.email)} disabled={busy}
     onChange={()=>setAllowed(allowed.includes(box.email)?allowed.filter(item=>item!==box.email):[...allowed,box.email])}/> {box.email}</label>):<p>Turn on a mailbox first.</p>}</fieldset>}
   <button className="send" disabled={busy||!manager||!allowed.length}>Save manager</button>
  </form>

  <details><summary>Recent campaign activity</summary>
   <ul className="admin-events">{data.events.map((event,index)=><li key={index}><small>{when(event.at)}</small> {event.actor} · {event.action.replaceAll('-',' ')}{event.mailbox&&' · '+event.mailbox}</li>)}</ul></details>
 </div>;
}
