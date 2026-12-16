// HTML email -> isolated srcdoc document.
// Layers (any one alone blocks script): DOMPurify wash, sandboxed iframe
// without allow-scripts, and a CSP that also gates remote content.
// The sender's CSS stays intact inside the frame, so layout is not flattened.
import {embeddedImageUrl,inlineImageReferences,normalizeContentId} from './inline-images.mjs';

// No allow-scripts. allow-same-origin only lets the reader size the frame.
export const MAIL_FRAME_SANDBOX='allow-same-origin allow-popups allow-popups-to-escape-sandbox';

export function mailFrameCsp({remoteImages=false}={}) {
 const remote=remoteImages?' https:':'';
 return [
  "default-src 'none'",
  "img-src data:"+remote,
  "style-src 'unsafe-inline'",
  "font-src data:"+remote,
  "base-uri 'none'",
  "form-action 'none'",
  "frame-src 'none'",
  "connect-src 'none'",
  "media-src 'none'",
  "object-src 'none'",
 ].join('; ');
}

const FORBID_TAGS=[
 'base','link','meta','title','form','input','button','select','option','optgroup','textarea','datalist',
 'iframe','frame','frameset','object','embed','applet','portal','svg','math','audio','video','source',
 'track','picture','dialog','template','slot','noscript','script',
];
const FORBID_ATTR=['srcset','ping','formaction','action','autofocus','tabindex','contenteditable','popover','draggable'];

export const SANITIZE_OPTIONS=Object.freeze({
 WHOLE_DOCUMENT:true,
 RETURN_DOM:true,
 FORBID_TAGS,
 FORBID_ATTR,
 // Legacy <body text/link> colors still ship in mail templates.
 ADD_ATTR:['text','link','vlink','alink','nowrap'],
 ALLOW_DATA_ATTR:false,
 ALLOW_ARIA_ATTR:true,
 // DOMPurify tests every non-URI attribute value (width="600") against this too,
 // so scheme-less values must pass. URLs are re-checked below with safeUrl/resolveImage.
 ALLOWED_URI_REGEXP:/^(?:(?:https?|mailto|tel|cid|data):|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i,
});

const LINK_PROTOCOLS=['https:','http:','mailto:','tel:'];
const remoteCss=/url\s*\(\s*['"]?\s*(?:https?:)?\/\//i;

export function safeUrl(value,protocols) {
 try {
  const url=new URL(String(value||'').trim());
  return protocols.includes(url.protocol)&&!url.username&&!url.password?url.href:'';
 } catch {return '';}
}

// Resolve an image reference. Remote loads over https only; plain http
// (PlanHub and other bid-board icons) is upgraded, since the frame CSP
// allows https: images only. data: must be raster.
export function resolveImage(value,images,remoteImages) {
 const raw=String(value||'').trim();
 if (/^cid:/i.test(raw)) return {url:embeddedImageUrl(images,normalizeContentId(raw.slice(4))),remote:false};
 if (/^data:/i.test(raw)) return {url:embeddedImageUrl({x:raw},'x'),remote:false};
 const external=safeUrl(raw.replace(/^http:\/\//i,'https://'),['https:']);
 return {url:external&&remoteImages?external:'',remote:Boolean(external)};
}

const CANVAS={
 light:{background:'#ffffff',color:'#241d19',link:'#9a3412'},
 dark:{background:'#1e1e1e',color:'#f5f5f5',link:'#9bc2cf'},
};

// Minimal defaults, first in <head>, so any sender rule wins.
// overflow-wrap:break-word (not anywhere) keeps table min-content intact.
export function baseCss(canvas) {
 const colors=CANVAS[canvas]||CANVAS.light;
 return `html{margin:0;padding:0;color-scheme:${canvas==='dark'?'dark':'light'};background:${colors.background};color:${colors.color};overflow:hidden}
body{margin:0;padding:14px;font:16px/1.45 Arial,Helvetica,sans-serif;overflow-wrap:break-word}
a{color:${colors.link}}
img{max-width:100%;height:auto}
pre{white-space:pre-wrap}
img:not([src]){color:inherit;font:12px Arial,sans-serif}`;
}

// Styled mail keeps its own light canvas in dark mode; plain HTML follows the theme.
export function hasAuthoredColors(root) {
 if (root.querySelector('style,[bgcolor],[background],font[color],body[text]')) return true;
 for (const element of root.querySelectorAll('[style]')) {
  if (/(?:^|;)\s*(?:background(?:-color|-image)?|color)\s*:/i.test(element.getAttribute('style')||'')) return true;
 }
 return false;
}

function replaceInlineCidText(root,images) {
 const doc=root.ownerDocument;
 const walker=doc.createTreeWalker(root,4);
 const nodes=[];
 while (walker.nextNode()) nodes.push(walker.currentNode);
 for (const node of nodes) {
  if (node.parentElement?.closest('style')) continue;
  const references=inlineImageReferences(node.data);
  if (!references.length) continue;
  const fragment=doc.createDocumentFragment();
  let cursor=0;
  for (const {start,end,cid} of references) {
   fragment.append(node.data.slice(cursor,start));
   const url=embeddedImageUrl(images,cid);
   if (url) {
    const image=doc.createElement('img');
    image.setAttribute('alt','Embedded image');
    image.setAttribute('src',url);
    fragment.append(image);
   } else {
    const placeholder=doc.createElement('span');
    placeholder.textContent='[Image unavailable]';
    fragment.append(placeholder);
   }
   cursor=end;
  }
  fragment.append(node.data.slice(cursor));
  node.replaceWith(fragment);
 }
}

// Repair HTML generated from quoted plaintext without flattening authored mail layouts.
function normalizePlainQuotes(body) {
 if (body.parentElement?.querySelector('head style')) return;
 const allowed=new Set(['DIV','P','SPAN','A','B','STRONG','I','EM','U','BR','PRE','BLOCKQUOTE','IMG','HR']);
 for (const element of body.querySelectorAll('*')) {
  if (!allowed.has(element.tagName)) return;
  if (['class','align','bgcolor','background'].some(name=>element.hasAttribute(name))) return;
  const declarations=(element.getAttribute('style')||'').split(';').filter(value=>value.trim());
  if (declarations.some(value=>!/^\s*(?:font(?:-[a-z-]+)?|line-height|color|text-decoration)\s*:/i.test(value))) return;
 }
 const nodes=[];
 const walker=body.ownerDocument.createTreeWalker(body,4);
 while (walker.nextNode()) nodes.push(walker.currentNode);
 const atBoundary=node=>{
  for (let item=node;item&&item!==body;item=item.parentNode) {
   let previous=item.previousSibling;
   while (previous&&previous.nodeType===3&&!previous.data.trim()) previous=previous.previousSibling;
   if (previous) return previous.nodeType===1&&['BR','DIV','P','PRE','BLOCKQUOTE','HR'].includes(previous.tagName);
   if (['DIV','P','PRE','BLOCKQUOTE'].includes(item.parentNode?.tagName)) return true;
  }
  return true;
 };
 const prefix=/^[ \t\u00a0]*>(?:[ \t\u00a0]*>)*[ \t\u00a0]?/;
 const quoted=nodes.map(node=>({node,firstLineBoundary:atBoundary(node),lines:node.data.split('\n')}));
 const quoteCount=quoted.reduce((total,{firstLineBoundary,lines})=>total+lines.filter((line,index)=>(index>0||firstLineBoundary)&&prefix.test(line)).length,0);
 if (quoteCount<2||quoteCount<6&&!/\b(?:from|subject)\s*:|forwarded message/i.test(body.textContent)) return;
 for (const {node,firstLineBoundary,lines} of quoted) {
  if (!lines.some((line,index)=>(index>0||firstLineBoundary)&&prefix.test(line))) continue;
  node.data=lines.map((line,index)=>index>0||firstLineBoundary?line.replace(prefix,''):line).join('\n').replace(/\n(?:[ \t\u00a0]*\n){2,}/g,'\n\n');
  const parent=node.parentElement;
  if (!node.data.trim()&&['P','DIV'].includes(parent.tagName)&&!parent.textContent.trim()&&!parent.querySelector('img,a,hr')) parent.remove();
 }
 for (const parent of [body,...body.querySelectorAll('*')]) {
  let breaks=0;
  for (const child of [...parent.childNodes]) {
   if (child.nodeType===3&&!child.data.trim()) continue;
   if (child.nodeType===1&&child.tagName==='BR') {if (++breaks>2) child.remove();}
   else breaks=0;
  }
 }

}

/**
 * @param {string} html raw sender HTML
 * @param {{purify:any,images?:Record<string,string>,remoteImages?:boolean,dark?:boolean}} options
 * @returns {{srcdoc:string,hasRemote:boolean,canvas:'light'|'dark'}}
 */
export function buildMailDocument(html,{purify,images,remoteImages=false,dark=false}) {
 const root=purify.sanitize(String(html||''),SANITIZE_OPTIONS);
 const doc=root.ownerDocument;
 let head=root.querySelector('head');
 if (!head) {head=doc.createElement('head');root.prepend(head);}
 let body=root.querySelector('body');
 if (!body) {body=doc.createElement('body');root.append(body);}
 let hasRemote=false;

 for (const image of root.querySelectorAll('img')) {
  const original=image.getAttribute('src')||'';
  const {url,remote}=resolveImage(original,images,remoteImages);
  hasRemote||=remote;
  image.removeAttribute('src');
  if (url) {
   image.setAttribute('src',url);
   if (remote) image.setAttribute('referrerpolicy','no-referrer');
  } else if (!image.getAttribute('alt')) {
   // Keep the element so width/height and table layout survive.
   image.setAttribute('alt',remote?'External image':original?'Image unavailable':'');
  }
 }
 for (const element of root.querySelectorAll('[background]')) {
  const {url,remote}=resolveImage(element.getAttribute('background'),images,remoteImages);
  hasRemote||=remote;
  if (url) element.setAttribute('background',url); else element.removeAttribute('background');
 }
 for (const style of root.querySelectorAll('style')) hasRemote||=remoteCss.test(style.textContent||'');
 for (const element of root.querySelectorAll('[style]')) hasRemote||=remoteCss.test(element.getAttribute('style')||'');

 replaceInlineCidText(body,images);
 normalizePlainQuotes(body);

 for (const link of root.querySelectorAll('a[href],area[href]')) {
  const href=link.getAttribute('href')||'';
  if (/^#[^\s]*$/.test(href)) {link.removeAttribute('target');continue;}
  const url=safeUrl(href,LINK_PROTOCOLS);
  if (url) {
   link.setAttribute('href',url);
   link.setAttribute('target','_blank');
   link.setAttribute('rel','noopener noreferrer');
  } else {
   link.removeAttribute('href');
   link.removeAttribute('target');
  }
 }

 const canvas=dark&&!hasAuthoredColors(root)?'dark':'light';
 const charset=doc.createElement('meta');
 charset.setAttribute('charset','utf-8');
 const csp=doc.createElement('meta');
 csp.setAttribute('http-equiv','Content-Security-Policy');
 csp.setAttribute('content',mailFrameCsp({remoteImages}));
 const referrer=doc.createElement('meta');
 referrer.setAttribute('name','referrer');
 referrer.setAttribute('content','no-referrer');
 const defaults=doc.createElement('style');
 defaults.textContent=baseCss(canvas);
 head.prepend(charset,csp,referrer,defaults);

 return {srcdoc:'<!DOCTYPE html>\n'+root.outerHTML,hasRemote,canvas};
}

// srcdoc frames inherit the host page CSP. Hosted and local builds send
// style-src 'self', which blocks every <style> and style="" in the frame:
// sender layout and our defaults both drop to browser defaults (Times, blue
// links, raw margins). CSSOM writes are not gated by style-src, so re-apply
// the same CSS through it. Where inline CSS already applies this only
// repeats it in the same order, so the cascade result is unchanged.
export function applyFrameStyles(doc) {
 const view=doc?.defaultView;
 if (!view) return;
 if (typeof view.CSSStyleSheet==='function'&&'adoptedStyleSheets' in doc) {
  const sheets=[];
  for (const style of doc.querySelectorAll('style')) {
   const sheet=new view.CSSStyleSheet();
   try {sheet.replaceSync(style.textContent||'');} catch {continue;}
   sheets.push(sheet);
  }
  doc.adoptedStyleSheets=sheets;
 }
 for (const element of doc.querySelectorAll('[style]')) element.style.cssText=element.getAttribute('style')||'';
}

// A remote image that still fails (no https on the sender's host) would show a
// broken icon and its alt text, which takes the width of the text and pushes
// the layout over. Clearing alt keeps the sender's own size; hide the rest.
export function hideBrokenImage(image) {
 image.setAttribute('alt','');
 image.style.visibility='hidden';
}

export function hideBrokenImages(doc) {
 for (const image of doc?.querySelectorAll?.('img[src]')||[]) {
  if (image.complete&&!image.naturalWidth) hideBrokenImage(image);
 }
}

export const MIN_ZOOM=0.5;

// Scale wide fixed-width mail down instead of squeezing its tables.
// Below MIN_ZOOM text gets unreadable, so the reader scrolls sideways instead.
export function fitRatio(contentWidth,shellWidth) {
 if (!(shellWidth>0)||!(contentWidth>shellWidth)) return 1;
 return Math.max(shellWidth/contentWidth,MIN_ZOOM);
}
