import {Fragment} from 'react';
import {splitMessageText} from './text-reflow.mjs';
import {embeddedImageUrl,inlineImageReferences} from './inline-images.mjs';

const webLink = /https?:\/\/[^\s<>\"\u0000-\u001f]+/gi;

function splitTrailingPunctuation(raw:string) {
 let url=raw;
 while ((!/[?#]/.test(url) && /[.,;!]$/.test(url)) ||
   (url.endsWith(')') && url.split(')').length>url.split('(').length) ||
   (url.endsWith(']') && url.split(']').length>url.split('[').length)) {
  url=url.slice(0,-1);
 }
 return {url,tail:raw.slice(url.length)};
}

function renderLine(line:string) {
 const nodes=[];
 let cursor=0;
 for (const match of line.matchAll(webLink)) {
  const index=match.index;
  const {url,tail}=splitTrailingPunctuation(match[0]);
  let target:URL;
  try {target=new URL(url);} catch {continue;}
  if (!['https:','http:'].includes(target.protocol) || target.username || target.password) continue;
  const prefix=line.slice(cursor,index);
  // Plain-text mail templates commonly print a CTA label followed by its URL.
  const action=cursor===0 && prefix.trim().length<=48 &&
   /^(?:view|open|download|review|visit|access|submit|respond|accept|decline)\b/i.test(prefix.trim());
  const label=action?prefix.trim():(url.length>70?target.hostname:url);
  nodes.push(<Fragment key={index}>
   {action?prefix.match(/^\s*/)?.[0]:prefix}
   <a href={url} target="_blank" rel="noopener noreferrer" aria-label={action?label+' ('+target.hostname+')':undefined}>{label}</a>{tail}
  </Fragment>);
  cursor=index+match[0].length;
 }
 return <>{nodes}{line.slice(cursor)}</>;
}

function renderInlineImages(line:string,images?:Record<string,string>) {
 const nodes=[];
 let cursor=0;
 for (const {start,end,cid} of inlineImageReferences(line)) {
  const url=embeddedImageUrl(images,cid);
  nodes.push(<Fragment key={start}>{renderLine(line.slice(cursor,start))}
   {url?<img className="mail-inline-image" src={url} alt="Embedded image"/>:<span>[Image unavailable]</span>}
  </Fragment>);
  cursor=end;
 }
 return <>{nodes}{renderLine(line.slice(cursor))}</>;
}

export function MessageText({body,images}:{body:string;images?:Record<string,string>}) {
 const blocks=splitMessageText(body);
 const hasUnquoted=blocks.some(block=>!block.quoted);
 if (!blocks.length) return <>This email has no text body.</>;
 return <div className="mail-text">{blocks.map((block,index)=>{
  const content=<div className="mail-text-lines">{block.lines.map((line,lineIndex)=>
   <Fragment key={lineIndex}>{lineIndex>0?'\n':null}{renderInlineImages(line,images)}</Fragment>
  )}</div>;
  if (!block.quoted) return <Fragment key={index}>{content}</Fragment>;
  if (!hasUnquoted) return <blockquote className="mail-quote" key={index}>{content}</blockquote>;
  return <details className="mail-quote-toggle" key={index}>
   <summary>Show quoted message</summary>
   <blockquote className="mail-quote">{content}</blockquote>
  </details>;
 })}</div>;
}
