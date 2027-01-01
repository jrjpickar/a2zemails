// Shared validation and rendering keep the compose preview identical to the authorized text.
export const followUpVariables=['first_name','project_name','sender_name'];
export const defaultFollowUpDays=[3,7];
export function renderFollowUpTemplate(template,values={}) {
 const firstName=String(values.firstName||'').trim();
 const text=String(template||'');
 const body=firstName?text:text.replace(/[ \t]*\{\{\s*first_name\s*\}\}(?=[ \t]*(?:[,!.\r\n]|$))/g,'');
 const fields={first_name:firstName,project_name:values.projectName||'the project',sender_name:values.senderName||values.requestedBy||''};
 return body.replace(/\{\{\s*(first_name|project_name|sender_name)\s*\}\}/g,(_,key)=>String(fields[key]));
}
export function defaultFollowUpSteps(templates,values={}) {
 return (templates||[]).filter(item=>!item.archived).slice(0,2).map((item,index)=>({
  businessDays:defaultFollowUpDays[index],templateId:item.id,templateVersion:item.version,
  body:renderFollowUpTemplate(item.body,values),time:'09:00'
 }));
}
export function normalizeFollowUps(input) {
 // A switched-off schedule may hold half-edited steps. Drop them so the draft still saves.
 if (input?.enabled!==true) try {return checkFollowUps(input);} catch {return {enabled:false,steps:[]};}
 return checkFollowUps(input);
}
function checkFollowUps(input) {
 if (!input||typeof input!=='object') return {enabled:false,steps:[]};
 const enabled=input.enabled===true;
 if (!enabled&&(!Array.isArray(input.steps)||!input.steps.length)) return {enabled:false,steps:[]};
 if (!Array.isArray(input.steps)||input.steps.length<1||input.steps.length>3) throw new TypeError('Choose 1 to 3 follow-ups.');
 let last=0;
 const steps=input.steps.map(step=>{
  const businessDays=step?.businessDays,templateId=step?.templateId,templateVersion=step?.templateVersion;
  const body=step?.body,time=step?.time||'09:00';
  if (!Number.isInteger(businessDays)||businessDays<=last||businessDays>60) throw new TypeError('Use increasing business days from 1 to 60.');
  last=businessDays;
  if (typeof templateId!=='string'||!/^[a-z0-9][a-z0-9-]{0,63}$/.test(templateId)||!Number.isInteger(templateVersion)||templateVersion<1) throw new TypeError('Choose a valid template.');
  if (typeof body!=='string'||!body.trim()||body.length>10000||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(body)) throw new TypeError('Enter follow-up text of up to 10,000 characters.');
  if (typeof time!=='string'||!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new TypeError('Choose a valid time.');
  return {businessDays,templateId,templateVersion,body,time};
 });
 return {enabled,steps};
}
export function cleanFollowUpTemplate(input) {
 const name=typeof input?.name==='string'?input.name.trim():'';
 const body=typeof input?.body==='string'?input.body:'';
 if (!name||name.length>100||/[\u0000-\u001f\u007f]/.test(name)) throw new TypeError('Enter a template name of up to 100 characters.');
 if (!body.trim()||body.length>10000||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(body)) throw new TypeError('Enter template text of up to 10,000 characters.');
 const tokens=body.match(/\{\{[^{}]*\}\}/g)||[];
 if (tokens.some(token=>!followUpVariables.includes(token.slice(2,-2).trim()))||body.replace(/\{\{[^{}]*\}\}/g,'').includes('{{')) throw new TypeError('Use only the supported template variables.');
 return {name,body};
}
