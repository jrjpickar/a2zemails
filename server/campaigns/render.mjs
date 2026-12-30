import {randomInt} from 'node:crypto';

// Template checks, personalization and the final message. Templates are plain text; the HTML part is built
// here from escaped text, so contact data and templates cannot add markup.
export const variables=['first_name','last_name','company','city','contact_type','sender_name'];
const builtInFallback={first_name:'there',company:'your team',city:'your area'};
const token=/\{\{\s*([a-z][a-z0-9_.]*)\s*(?:\|([^{}|]*))?\}\}/g;
const line=value=>String(value??'').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g,' ').replace(/\s+/g,' ').trim();

export function checkTemplate({subject,body}) {
 if (typeof subject!=='string'||!subject.trim()||subject.length>150) throw new TypeError('Enter a subject of up to 150 characters.');
 if (/[\u0000-\u001f\u007f\u2028\u2029]/.test(subject)) throw new TypeError('The subject must be one line.');
 if (/^\s*(?:re|fw|fwd)\s*:/i.test(subject)) throw new TypeError('A campaign subject cannot start with Re: or Fwd:.');
 if (typeof body!=='string'||!body.trim()||body.length>5000) throw new TypeError('Enter a message of up to 5,000 characters.');
 if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(body)) throw new TypeError('The message has characters that cannot be sent.');
 for (const text of [subject,body]) {
  if (/<\/?[a-z!][^>]*>/i.test(text)) throw new TypeError('Templates are plain text. Remove the HTML tags.');
  for (const [,name] of text.matchAll(token)) {
   if (!variables.includes(name)&&!/^custom\.[a-z0-9_]{1,40}$/.test(name)) throw new TypeError('Unknown field {{'+name+'}}. Use: '+variables.join(', ')+' or custom.column_name.');
  }
  if (/\{\{|\}\}/.test(text.replace(token,''))) throw new TypeError('A {{field}} in this template is not closed correctly.');
 }
 return {subject:subject.trim(),body:body.replace(/\r\n?/g,'\n').trim()};
}

export function fill(text,contact,senderName='') {
 return text.replace(token,(_,name,fallback)=>{
  const value=name==='sender_name'?senderName:name.startsWith('custom.')?contact.custom?.[name.slice(7)]:contact[name];
  // Braces in contact data stay literal text and are never read as another field.
  return line(value)||line(fallback)||builtInFallback[name]||'';
 });
}
export const renderTemplate=(template,contact,senderName)=>({subject:line(fill(template.subject,contact,senderName)).slice(0,200),body:fill(template.body,contact,senderName)});

export const wordCount=text=>String(text).trim().split(/\s+/).filter(Boolean).length;
const escape=value=>value.replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));

// id is fixed per recipient, so a retried or reconciled message always carries the same Message-ID.
export function buildMessage({id,mailbox,senderName,replyTo,to,rendered,business,address,unsubscribeUrl,attachments=[],test=false}) {
 if (!/^https:\/\//.test(unsubscribeUrl)) throw new Error('Campaign email needs an HTTPS unsubscribe link.');
 if (!line(address)) throw new Error('Campaign email needs the business mailing address.');
 for (const value of [mailbox,to,replyTo||mailbox]) if (/[\s<>,;:]/.test(value)||!/^[^@]+@[^@]+$/.test(value)) throw new TypeError('Invalid email address in a campaign header.');
 const name=line(senderName),signature=[name,line(business)].filter((value,index,all)=>value&&all.indexOf(value)===index);
 const footer=line(business)+', '+line(address);
 const why='You received this because we think your company hires demolition subcontractors.';
 const text=rendered.body+'\n\n'+signature.join('\n')+'\n\n--\n'+footer+'\n'+why+'\nUnsubscribe: '+unsubscribeUrl;
 const html='<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5"><p>'+escape(rendered.body).replace(/\n{2,}/g,'</p><p>').replace(/\n/g,'<br>')+'</p><p>'+
  signature.map(escape).join('<br>')+'</p></div><div style="font-family:Arial,sans-serif;font-size:12px;line-height:1.5;color:#555;margin-top:24px">'+
  escape(footer)+'<br>'+escape(why)+'<br><a href="'+escape(unsubscribeUrl)+'">Unsubscribe</a></div>';
 return {
  from:name?{name,address:mailbox}:mailbox,to,...(replyTo&&replyTo!==mailbox?{replyTo}:{}),
  subject:(test?'[Test] ':'')+rendered.subject,text,html,attachments,textEncoding:'quoted-printable',
  messageId:'<out-'+id+'@'+mailbox.split('@')[1]+'>',
  headers:{'List-Unsubscribe':'<'+unsubscribeUrl+'>','List-Unsubscribe-Post':'List-Unsubscribe=One-Click'},
  disableFileAccess:true,disableUrlAccess:true,
 };
}

// Which template each recipient gets, by position. Weighted and random splits hit the exact proportions and
// then shuffle, so a small test still has balanced groups.
export function assignTemplates(count,templates,rotation,random=randomInt) {
 if (!templates.length) throw new TypeError('Choose at least one template.');
 if (rotation==='single') return Array(count).fill(0);
 if (rotation==='round_robin') return Array.from({length:count},(_,index)=>index%templates.length);
 const weights=templates.map(item=>rotation==='weighted'?item.weight:1),total=weights.reduce((sum,value)=>sum+value,0);
 const shares=weights.map(weight=>count*weight/total),sizes=shares.map(Math.floor);
 const order=shares.map((share,index)=>[share-sizes[index],index]).sort((a,b)=>b[0]-a[0]||a[1]-b[1]);
 for (let left=count-sizes.reduce((sum,value)=>sum+value,0),at=0;left>0;left--,at++) sizes[order[at][1]]++;
 const picks=sizes.flatMap((size,index)=>Array(size).fill(index));
 for (let index=picks.length-1;index>0;index--) {const other=random(index+1);[picks[index],picks[other]]=[picks[other],picks[index]];}
 return picks;
}
