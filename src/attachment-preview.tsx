import {useEffect,useRef,useState} from 'react';
import {Download,FileText,X} from 'lucide-react';

export type MailAttachment={name:string;part:string;type:string;size:number};
export type ForwardedAttachment={messageId:string;part:string;name:string};
type DraftFile={id:string;name:string;size:number};
export type AttachmentSource=
 | {kind:'mail';id:string;part:string;name:string;hosted:boolean;size?:number}
 | {kind:'inline';name:string;data:string}
 | {kind:'staged'|'large';draftId:string;file:DraftFile;name:string};

type Loaded={url:string;name:string;type:string};
const CHUNK_BYTES=2*1024*1024;

function decode(base64:string) {
 const chars=atob(base64);
 const bytes=new Uint8Array(chars.length);
 for (let index=0;index<chars.length;index++) bytes[index]=chars.charCodeAt(index);
 return bytes;
}

function previewType(bytes:Uint8Array|undefined) {
 const header=Array.from(bytes?.subarray(0,12)??[]);
 const text=String.fromCharCode(...header);
 if (text.startsWith('%PDF-')) return 'application/pdf';
 if (header.slice(0,8).join(',')==='137,80,78,71,13,10,26,10') return 'image/png';
 if (header.slice(0,3).join(',')==='255,216,255') return 'image/jpeg';
 if (/^GIF8[79]a/.test(text)) return 'image/gif';
 if (text.startsWith('RIFF')&&text.slice(8)==='WEBP') return 'image/webp';
 return 'application/octet-stream';
}

export function AttachmentPreview({source,request,close,createLink}:{
 source:AttachmentSource;request:(action:string,body:object)=>Promise<any>;close:()=>void;createLink?:(signal:AbortSignal)=>Promise<string>;
}) {
 const [loaded,setLoaded]=useState<Loaded|null>(null);
 const [error,setError]=useState('');
 const [link,setLink]=useState('');
 const [linkError,setLinkError]=useState('');
 const [copying,setCopying]=useState(false);
 const skipPreview=Boolean(createLink&&source.kind==='mail'&&(source.size||0)>24*1024*1024);
 const copy=useRef<AbortController|null>(null);
 useEffect(()=>()=>copy.current?.abort(),[]);
 async function prepareLink() {
  if (!createLink||copy.current) return;
  const controller=new AbortController();
  copy.current=controller;
  setCopying(true);setLinkError('');
  try {
   const url=await createLink(controller.signal);
   if (!controller.signal.aborted) setLink(url);
  } catch(error) {
   if (!controller.signal.aborted) setLinkError(error instanceof Error?error.message:'Could not create the download link.');
  } finally {
   copy.current=null;
   if (!controller.signal.aborted) setCopying(false);
  }
 }
 const [progress,setProgress]=useState('Opening attachment…');

 useEffect(()=>{
  let cancelled=false;
  let objectUrl:string|undefined;
  async function load() {
   if (skipPreview) return;
   if (source.kind==='large') {
    const {url}=await request('large-download',{draftId:source.draftId,file:source.file});
    if (!cancelled) setLoaded({url,name:source.name,type:'application/octet-stream'});
    return;
   }
   const parts:Uint8Array<ArrayBuffer>[]=[];
   let name=source.name;
   async function readChunks(chunks:number,read:(index:number)=>Promise<{data:string}>) {
    for (let index=0;index<chunks&&!cancelled;index++) {
     setProgress('Loading attachment · '+Math.floor(100*index/chunks)+'%');
     parts.push(decode((await read(index)).data));
    }
   }
   if (source.kind==='inline') parts.push(decode(source.data));
   else if (source.kind==='staged') {
    await readChunks(Math.ceil(source.file.size/CHUNK_BYTES),index=>
     request('draft-attachment-chunk',{draftId:source.draftId,file:source.file,index}));
   } else if (source.kind==='mail') {
    const result=await request('attachment',{id:source.id,part:source.part});
    name=result.name;
    if (source.hosted) {
     const {ticket,fileId,chunks}=result;
     try {await readChunks(chunks,index=>request('attachment-chunk',{ticket,fileId,index}));}
     finally {void request('attachment-release',{ticket}).catch(()=>{});}
    } else parts.push(decode(result.data));
   }
   if (cancelled) return;
   const type=previewType(parts[0]);
   objectUrl=URL.createObjectURL(new Blob(parts,{type}));
   setLoaded({url:objectUrl,name,type});
  }
  void load().catch(error=>{if(!cancelled)setError(error instanceof Error?error.message:'Attachment unavailable.')});
  return ()=>{cancelled=true;if(objectUrl)URL.revokeObjectURL(objectUrl)};
 },[source,skipPreview]);

 return <div className="modal-back centered" onClick={close}>
  <section className="attachment-preview live-attachment-preview" role="dialog" aria-label="Attachment preview" aria-modal="true" onClick={event=>event.stopPropagation()}>
   <header><b>{source.name}</b><button type="button" className="icon" title="Close preview" onClick={close}><X size={19}/></button></header>
   {loaded?.type==='application/pdf'?<iframe title={loaded.name} src={loaded.url}/>:
    loaded?.type.startsWith('image/')?<div className="attachment-image"><img alt={loaded.name} src={loaded.url}/></div>:
    <div className="preview-sheet" role="status"><FileText size={34}/><p>{skipPreview?'This attachment is too large to preview. Create a download link to open it.':error||(loaded?'Download this file to open it.':progress)}</p></div>}
   {createLink&&(error||skipPreview)&&<footer>
    {link?<a href={link} target="_blank" rel="noopener noreferrer"><Download size={16}/> Download file</a>:
     <button className="project-tag" type="button" disabled={copying} onClick={()=>void prepareLink()}>{copying?'Copying attachment…':'Create download link'}</button>}
    <span>Anyone with the link can download this file.</span>
    {linkError&&<span role="alert">{linkError}</span>}
   </footer>}
   {loaded&&<footer><a href={loaded.url} download={loaded.name} target="_blank" rel="noopener noreferrer"><Download size={16}/> Download</a>
    {(loaded.type==='application/pdf'||loaded.type.startsWith('image/'))&&<a href={loaded.url} target="_blank" rel="noopener noreferrer">Open in new tab</a>}</footer>}
  </section>
 </div>;
}
