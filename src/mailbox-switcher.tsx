import {useEffect,useState} from 'react';
import {Check,X} from 'lucide-react';
import {activeMailbox,switchMailbox} from './hosted';

export type MailboxRole='senior'|'admin'|'user';
export type SwitchMailbox={email:string;name:string;role:MailboxRole;self:boolean;ready:boolean};

const roleLabel=(role?:MailboxRole)=>role==='senior'?'Senior admin':role==='admin'?'Admin':'Member';

// Profile switcher, like Google's account menu. Lists only mailboxes the server says this person may open.
export function MailboxSwitcher({request,current,onClose}:{request:(path:string)=>Promise<{mailboxes:SwitchMailbox[]}>;current:string;onClose:()=>void}) {
 const [mailboxes,setMailboxes]=useState<SwitchMailbox[]|null>(null);
 const [error,setError]=useState('');
 const [query,setQuery]=useState('');
 useEffect(()=>{
  let live=true;
  request('mailboxes').then(data=>{if(live)setMailboxes(data.mailboxes||[])}).catch(failure=>{if(live)setError(failure instanceof Error?failure.message:'Could not load mailboxes.')});
  return ()=>{live=false};
 },[]);
 const term=query.trim().toLowerCase();
 const shown=(mailboxes||[]).filter(item=>!term||item.email.includes(term)||item.name.toLowerCase().includes(term));
 return <div className="popover mailbox-switcher" role="dialog" aria-label="Switch mailbox">
  <header><b>Switch mailbox</b><button type="button" aria-label="Close" onClick={onClose}><X size={14}/></button></header>
  {(mailboxes?.length||0)>6&&<input autoFocus placeholder="Find a mailbox" value={query} onChange={event=>setQuery(event.target.value)}/>}
  {!mailboxes&&!error&&<p role="status">Loading mailboxes…</p>}
  {error&&<p role="alert">{error}</p>}
  <ul>{shown.map(item=>{
   const selected=item.email===current;
   return <li key={item.email}><button type="button" disabled={!item.ready||selected} title={item.ready?item.email:'Save this mailbox password in Team access first'}
    onClick={()=>switchMailbox(item.self?'':item.email)}>
    <span className="profile-avatar">{(item.name.split(' ').slice(0,2).map(word=>word[0]).join('')||'?').toUpperCase()}</span>
    <span><b>{item.name}{item.self?' (you)':''}</b><small>{item.email} · {roleLabel(item.role)}{item.ready?'':' · No saved password'}</small></span>
    {selected&&<Check size={15}/>}
   </button></li>;
  })}</ul>
  {activeMailbox()&&<button type="button" className="project-tag" onClick={()=>switchMailbox('')}>Back to my mailbox</button>}
 </div>;
}
