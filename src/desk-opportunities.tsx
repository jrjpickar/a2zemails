import {useEffect,useState} from 'react';
import {FolderKanban,RefreshCw} from 'lucide-react';
import type {DuplicateQuery} from './new-lead-form';

export type Opportunity={
 id:string;name:string;projectName?:string;company?:string;source:string;reason:string;
 pipelineStage?:string;value?:number|null;dueDate?:string;
};
type Lookup=(query:DuplicateQuery,signal:AbortSignal)=>Promise<{matches:Opportunity[];partial?:boolean}>;

const matchNote:Record<string,string>={same_contact:'Matched by sender',similar_name:'Possible match: similar name'};
const usd=new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',maximumFractionDigits:2,minimumFractionDigits:0});
const dates=new Intl.DateTimeFormat('en-US',{dateStyle:'medium',timeZone:'UTC'});

export function DeskOpportunities({query,lookup,sample}:{query?:DuplicateQuery;lookup:Lookup;sample?:Opportunity[]}) {
 const [attempt,setAttempt]=useState(0);
 const [result,setResult]=useState<{attempt:number;rows?:Opportunity[];failed?:boolean}>();
 const address=query?.address||'',companyName=query?.companyName||'',projectName=query?.projectName||'',contactEmail=query?.contactEmail||'';
 useEffect(()=>{
  if (!address&&!projectName) return;
  const request=new AbortController();
  lookup({address,companyName,projectName,...(contactEmail?{contactEmail}:{})},request.signal).then(({matches,partial})=>{
   if (request.signal.aborted) return;
   const found=matches.filter(row=>row.source==='opportunity'&&row.reason!=='same_building');
   const sure=found.filter(row=>row.reason!=='similar_name');
   // A similar name may be another job: show it only when nothing better matched, and say so.
   const rows=sure.length?sure:found.slice(0,3);
   const upgraded=rows.filter(row=>typeof row.pipelineStage==='string');
   setResult({attempt,rows:upgraded,failed:upgraded.length!==rows.length||(partial&&rows.length===0)});
  }).catch(()=>{if(!request.signal.aborted)setResult({attempt,failed:true});});
  return ()=>request.abort();
 },[address,companyName,projectName,contactEmail,lookup,attempt]);

 if (!sample&&!query) return null;
 const active=result?.attempt===attempt?result:undefined;
 const rows=sample||active?.rows||[];
 if (!sample&&!active) return <div className="desk-lookup-status" role="status">Checking Estimating Desk…</div>;
 if (!rows.length&&!active?.failed) return null;
 return <section className="desk-opportunities" aria-label="Estimating Desk opportunities">
  <header><span><FolderKanban size={16}/> Estimating Desk</span>
   {sample?<small>Sandbox data</small>:<button type="button" className="icon" title="Refresh opportunity data" aria-label="Refresh opportunity data" onClick={()=>setAttempt(value=>value+1)}><RefreshCw size={15}/></button>}
  </header>
  {rows.map(row=><article key={row.id}>
   <h3>{row.projectName||row.name}{row.company&&<small>{row.company}</small>}
    {matchNote[row.reason]&&<small>{matchNote[row.reason]}</small>}</h3>
   <dl><div><dt>Pipeline stage</dt><dd>{row.pipelineStage||'Unavailable'}</dd></div>
    <div><dt>Opportunity value</dt><dd>{typeof row.value==='number'?usd.format(row.value):'Unavailable'}</dd></div>
    <div><dt>Bid due date</dt><dd>{row.dueDate?dates.format(new Date(row.dueDate+'T00:00:00Z')):'No due date'}</dd></div></dl>
  </article>)}
  {active?.failed&&<p role="status">Some opportunity details are unavailable. Refresh to try again.</p>}
 </section>;
}
