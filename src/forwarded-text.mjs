import {splitMessageText} from './text-reflow.mjs';
import {embeddedImageUrl,inlineImageReferences} from './inline-images.mjs';

const escape=value=>value.replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const webLink=/https?:\/\/[^\s<>"\u0000-\u001f]+/gi;
function linkedText(text) {
 let html='',cursor=0;
 for (const match of text.matchAll(webLink)) {
  const raw=match[0],url=raw.replace(/[.,;!]+$/,'');
  let target;
  try {target=new URL(url);} catch {continue;}
  if (target.username||target.password) continue;
  html+=escape(text.slice(cursor,match.index))+'<a href="'+escape(url)+'">'+escape(url)+'</a>'+escape(raw.slice(url.length));
  cursor=match.index+raw.length;
 }
 return html+escape(text.slice(cursor));
}

// Only the HTML alternative is cleaned. The original plain-text alternative remains
// unchanged, and original rich HTML takes priority in the server's forward path.
export function forwardedTextHtml(text,{images={}}={}) {
 const lineHtml=line=>{
  let html='',cursor=0;
  for (const {start,end,cid} of inlineImageReferences(line)) {
   html+=linkedText(line.slice(cursor,start));
   html+=embeddedImageUrl(images,cid)?'<img src="cid:'+escape(cid)+'" alt="Embedded image" style="max-width:100%;height:auto">':'<span>[Image unavailable]</span>';
   cursor=end;
  }
  return html+linkedText(line.slice(cursor));
 };
 return '<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5">'+splitMessageText(text).map(block=>{
  const paragraphs=block.lines.join('\n').trim().split(/\n[ \t]*\n/).map(part=>'<p style="margin:0 0 12px">'+part.split('\n').map(lineHtml).join('<br>')+'</p>').join('');
  return block.quoted?'<blockquote style="margin:0 0 12px;padding-left:14px;border-left:2px solid #cccccc">'+paragraphs+'</blockquote>':paragraphs;
 }).join('')+'</div>';
}
