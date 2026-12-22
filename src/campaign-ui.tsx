import {useState,type ReactNode} from 'react';

export type CampaignRequest=(op:string,input?:object)=>Promise<any>;
export type Stats=Record<string,number|null>;
export type Rules={daily_limit:number;hourly_limit:number;days:number[];start_minute:number;end_minute:number;timezone:string};
export const errorText=(error:unknown,fallback:string)=>error instanceof Error&&error.message?error.message:fallback;
export const when=(value?:string|null,timezone?:string)=>value?new Date(value).toLocaleString('en-US',{month:'short',day:'numeric',hour:'numeric',minute:'2-digit',...(timezone?{timeZone:timezone,timeZoneName:'short'}:{})}):'Never';
// null is "nobody measured this", which is not the same as zero.
export const count=(value:number|null|undefined)=>value===null||value===undefined?'Not available':value.toLocaleString('en-US');
export const dayNames=['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
export const timezones=['America/Los_Angeles','America/Phoenix','America/Denver','America/Chicago','America/New_York'];
export const replyTypes:[string,string,string][]=[['needs_review','Needs human review','gold'],['bid_opportunity','Bid opportunity','green'],['interested','Interested','green'],['future_opportunity','Future opportunity','green'],
 ['not_interested','Not interested','gray'],['unsubscribe','Unsubscribe','rose'],['out_of_office','Out of office','gray'],['invalid_contact','Invalid contact','rose']];

export function Stat({label,value,warn=false}:{label:string;value:number|string|null|undefined;warn?:boolean}) {
 const text=typeof value==='string'?value:count(value);
 return <div className={'admin-stat'+(warn?' warn':'')}><b className={text==='Not available'?'campaign-missing':undefined}>{text}</b><small>{label}</small></div>;
}

// Two presses for anything that is hard to undo.
export function ConfirmButton({label,question,confirm='Yes',disabled,onConfirm}:{label:string;question:string;confirm?:string;disabled?:boolean;onConfirm:()=>void}) {
 const [asking,setAsking]=useState(false);
 if (!asking) return <button type="button" className="project-tag" disabled={disabled} onClick={()=>setAsking(true)}>{label}</button>;
 return <span className="campaign-confirm" role="group" aria-label={question}><small>{question}</small>
  <button type="button" className="project-tag" disabled={disabled} onClick={()=>{setAsking(false);onConfirm();}}>{confirm}</button>
  <button type="button" className="project-tag" onClick={()=>setAsking(false)}>No</button></span>;
}

export function NumberField({label,value,min,max,disabled,onChange}:{label:string;value:number;min:number;max:number;disabled?:boolean;onChange:(value:number)=>void}) {
 return <label>{label}<input type="number" min={min} max={max} step={1} required value={Number.isFinite(value)?value:''} disabled={disabled} onChange={event=>onChange(event.target.valueAsNumber)}/></label>;
}

const toTime=(minutes:number)=>minutes>=1440?'23:59':String(Math.floor(minutes/60)).padStart(2,'0')+':'+String(minutes%60).padStart(2,'0');
const toMinutes=(value:string,fallback:number)=>{const [hours,minutes]=value.split(':').map(Number);return Number.isFinite(hours*60+minutes)?hours*60+minutes:fallback;};
export function RuleFields({rules,limits={daily:400,hourly:50},disabled,onChange}:{rules:Rules;limits?:{daily:number;hourly:number};disabled?:boolean;onChange:(rules:Rules)=>void}) {
 const set=(patch:Partial<Rules>)=>onChange({...rules,...patch});
 return <>
  <div className="campaign-grid">
   <NumberField label="Most emails a day" value={rules.daily_limit} min={1} max={limits.daily} disabled={disabled} onChange={daily_limit=>set({daily_limit})}/>
   <NumberField label="Most emails an hour" value={rules.hourly_limit} min={1} max={limits.hourly} disabled={disabled} onChange={hourly_limit=>set({hourly_limit})}/>
   <label>Start sending at<input type="time" value={toTime(rules.start_minute)} disabled={disabled} onChange={event=>set({start_minute:toMinutes(event.target.value,rules.start_minute)})}/></label>
   <label>Stop sending at<input type="time" value={toTime(rules.end_minute)} disabled={disabled} onChange={event=>set({end_minute:toMinutes(event.target.value,rules.end_minute)})}/></label>
   <label>Timezone<select value={rules.timezone} disabled={disabled} onChange={event=>set({timezone:event.target.value})}>{[...new Set([...timezones,rules.timezone])].map(zone=><option key={zone} value={zone}>{zone.replace('America/','').replace('_',' ')}</option>)}</select></label>
  </div>
  <fieldset className="campaign-days"><legend>Sending days</legend>{dayNames.map((name,day)=><label key={name}><input type="checkbox" disabled={disabled} checked={rules.days.includes(day)}
   onChange={()=>set({days:rules.days.includes(day)?rules.days.filter(item=>item!==day):[...rules.days,day].sort()})}/> {name}</label>)}</fieldset>
 </>;
}

export function Panel({title,actions,children}:{title:string;actions?:ReactNode;children:ReactNode}) {
 return <section className="campaign-panel"><header><h2>{title}</h2>{actions&&<div className="campaign-actions">{actions}</div>}</header>{children}</section>;
}
