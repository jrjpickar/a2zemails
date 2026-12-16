import React,{useEffect,useRef,useState} from 'react';

export type ItbMailbox={email:string;name:string};
export type ItbMailboxResponse={available:boolean;matches:Record<string,ItbMailbox[]>};
type Options={enabled:boolean;contextKey:string;ids:string[];load:(ids:string[],signal:AbortSignal)=>Promise<ItbMailboxResponse>};
const empty:Record<string,ItbMailbox[]>={};

// contextKey must include signed-in actor and selected mailbox. Keeping the key
// beside each result prevents even one render of another mailbox's labels.
export function useItbMailboxes({enabled,contextKey,ids,load}:Options):Record<string,ItbMailbox[]> {
 const stableIds=JSON.stringify([...new Set(ids)].slice(0,60).sort());
 const key=JSON.stringify([contextKey,stableIds]);
 const loader=useRef(load);
 loader.current=load;
 const cache=useRef(new Map<string,{at:number;matches:Record<string,ItbMailbox[]>}>());
 const [state,setState]=useState<{key:string;matches:Record<string,ItbMailbox[]>}>({key:'',matches:empty});
 useEffect(()=>{
  if (!enabled) {
   cache.current.clear();
   setState({key:'',matches:empty});
   return;
  }
  const selected:string[]=JSON.parse(stableIds);
  const controller=new AbortController();
  const cached=cache.current.get(key);
  if (cached&&Date.now()-cached.at<30_000) {
   setState({key,matches:cached.matches});
   return ()=>controller.abort();
  }
  setState({key,matches:empty});
  if (!selected.length) return ()=>controller.abort();
  void loader.current(selected,controller.signal).then(response=>{
   if (controller.signal.aborted||!response?.available) return;
   const matches:Record<string,ItbMailbox[]>={};
   for (const id of selected) {
    const rows=response.matches?.[id];
    if (!Array.isArray(rows)) continue;
    const mailboxes=rows.filter(row=>row&&typeof row.email==='string'&&typeof row.name==='string');
    if (mailboxes.length) Object.defineProperty(matches,id,{value:mailboxes,enumerable:true});
   }
   cache.current.set(key,{at:Date.now(),matches});
   if (cache.current.size>8) cache.current.delete(cache.current.keys().next().value!);
   setState({key,matches});
  }).catch(()=>{/* Partial/unavailable indexes produce no unverified labels. */});
  return ()=>controller.abort();
 },[enabled,key,stableIds]);
 return enabled&&state.key===key?state.matches:empty;
}

export function ItbMailboxLabel({mailboxes}:{mailboxes?:ItbMailbox[]}) {
 if (!mailboxes?.length) return null;
 const names=mailboxes.map(mailbox=>mailbox.name||mailbox.email);
 const people=names.length===1?names[0]:names.length===2?names.join(' and '):names.slice(0,-1).join(', ')+', and '+names.at(-1);
 return <span className="itb-mailbox-note" title={mailboxes.map(mailbox=>mailbox.email).join(', ')}>Also in {people}’s email</span>;
}
