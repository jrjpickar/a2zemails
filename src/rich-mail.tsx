import DOMPurify from 'dompurify';
import {useCallback,useEffect,useMemo,useRef,useState} from 'react';
import {MAIL_FRAME_SANDBOX,applyFrameStyles,buildMailDocument,fitRatio,hideBrokenImage,hideBrokenImages} from './mail-html.mjs';

const purify=DOMPurify(window);
const CANVAS_BACKGROUND={light:'#ffffff',dark:'#1e1e1e'};

export type MailBody={attachments?:import('./attachment-preview').MailAttachment[];body:string;truncated:boolean;html?:string;images?:Record<string,string>};

// Sender HTML renders in its own sandboxed document: its CSS cannot reach the
// app, the app's CSS cannot reach it, and no script can run inside it.
export function RichMail({html,images,dark}:{html:string;images?:Record<string,string>;dark:boolean}) {
 const shell=useRef<HTMLDivElement>(null);
 const frame=useRef<HTMLIFrameElement>(null);
 // External images load by default. Hide applies to the open email only.
 const [showPictures,setShowPictures]=useState(true);
 const [size,setSize]=useState({height:120,width:0});
 const built=useMemo(()=>buildMailDocument(html,{purify,images,remoteImages:showPictures,dark}),[html,images,showPictures,dark]);

 const fit=useCallback(()=>{
  const iframe=frame.current;
  const doc=iframe?.contentDocument;
  const width=shell.current?.clientWidth||0;
  if (!iframe||!doc?.body||!doc.documentElement) return;
  const root=doc.documentElement;
  // Measure at the pane width with no zoom, then fit.
  iframe.style.width='';
  root.style.removeProperty('zoom');
  const contentWidth=Math.max(root.scrollWidth,doc.body.scrollWidth,1);
  const bodyStyle=doc.defaultView?.getComputedStyle(doc.body);
  const contentHeight=doc.body.getBoundingClientRect().top+Math.max(doc.body.offsetHeight,doc.body.scrollHeight)+
   (Number.parseFloat(bodyStyle?.marginBottom||'')||0);
  const ratio=fitRatio(contentWidth,width);
  if (ratio<1) root.style.setProperty('zoom',String(ratio));
  const scaledWidth=Math.ceil(contentWidth*ratio);
  const overflow=scaledWidth>width?scaledWidth:0;
  if (overflow) iframe.style.width=overflow+'px';
  // Re-read after zoom: rounding can otherwise clip the last pixel row.
  const zoomedBottom=doc.body.getBoundingClientRect().bottom;
  setSize({height:Math.max(40,Math.ceil(Math.max(contentHeight*ratio,zoomedBottom))),width:overflow});
 },[]);

 const onLoad=useCallback(()=>{
  const iframe=frame.current;
  const doc=iframe?.contentDocument;
  if (!iframe||!doc) return;
  applyFrameStyles(doc);
  hideBrokenImages(doc);
  let scheduled=0;
  const schedule=()=>{if(!scheduled)scheduled=requestAnimationFrame(()=>{scheduled=0;fit();});};
  // Images and fonts change size after first paint.
  doc.addEventListener('load',schedule,true);
  doc.addEventListener('error',event=>{
   if (event.target instanceof doc.defaultView!.HTMLImageElement) hideBrokenImage(event.target);
   schedule();
  },true);
  doc.fonts?.addEventListener?.('loadingdone',schedule);
  // Focus inside the frame must not swallow app shortcuts.
  doc.addEventListener('keydown',event=>{
   const copy=new KeyboardEvent('keydown',{key:event.key,code:event.code,ctrlKey:event.ctrlKey,metaKey:event.metaKey,
    shiftKey:event.shiftKey,altKey:event.altKey,repeat:event.repeat,bubbles:true,cancelable:true});
   if (!iframe.dispatchEvent(copy)) event.preventDefault();
  });
  fit();
 },[fit]);

 useEffect(()=>{
  const element=shell.current;
  if (!element||typeof ResizeObserver!=='function') return;
  let width=element.clientWidth;
  const observer=new ResizeObserver(()=>{
   if (element.clientWidth!==width) {width=element.clientWidth;fit();}
  });
  observer.observe(element);
  return ()=>observer.disconnect();
 },[fit]);

 return <div className="rich-mail">
  {built.hasRemote&&<button type="button" className="project-tag" aria-pressed={!showPictures} onClick={()=>setShowPictures(value=>!value)}>{showPictures?'Hide external images':'Show external images'}</button>}
  <div ref={shell} className="rich-mail-frame">
   <iframe ref={frame} title="Email message" sandbox={MAIL_FRAME_SANDBOX} srcDoc={built.srcdoc}
    referrerPolicy="no-referrer" onLoad={onLoad}
    style={{height:size.height+'px',width:size.width?size.width+'px':undefined,background:CANVAS_BACKGROUND[built.canvas]}}/>
  </div>
 </div>;
}
