import {createHmac} from 'node:crypto';
import {AbortMultipartUploadCommand,CompleteMultipartUploadCommand,CreateMultipartUploadCommand,GetObjectCommand,HeadObjectCommand,PutObjectCommand,UploadPartCommand} from '@aws-sdk/client-s3';
import {getSignedUrl} from '@aws-sdk/s3-request-presigner';
import {downloadDisposition,storageClient,storageConfig} from './large-file-links.mjs';

// Create New Lead: a received PDF or ZIP gets a link that can be saved on the Estimating Desk job.
// Signed storage URLs last 7 days at most, so the saved link opens this app, which signs a new URL each time.
export const LEAD_FILE_LIMIT=256*1024*1024;
const PART_BYTES=8*1024*1024;

// Buffer one part at a time so the full decoded attachment never crosses the browser or function response.
async function uploadFile(s3,object,file) {
 const destination={...object,ContentType:'application/octet-stream',ContentDisposition:downloadDisposition(file.name)};
 const parts=[];
 const buffer=Buffer.allocUnsafe(PART_BYTES);
 let used=0,total=0,UploadId;
 async function sendPart() {
  const PartNumber=parts.length+1;
  const {ETag}=await s3.send(new UploadPartCommand({...object,UploadId,PartNumber,Body:buffer.subarray(0,used),ContentLength:used}));
  if (!ETag) throw new Error('Storage did not accept the upload part.');
  parts.push({PartNumber,ETag});
  used=0;
 }
 try {
  for await (const chunk of file.content) {
   total+=chunk.length;
   if (total>LEAD_FILE_LIMIT) throw new TypeError('Download links support files up to 256 MiB.');
   for (let offset=0;offset<chunk.length;) {
    const copied=chunk.copy(buffer,used,offset,offset+PART_BYTES-used);
    used+=copied;
    offset+=copied;
    if (used!==PART_BYTES) continue;
    if (!UploadId) {
     ({UploadId}=await s3.send(new CreateMultipartUploadCommand(destination)));
     if (!UploadId) throw new Error('Storage did not start the upload.');
    }
    await sendPart();
   }
  }
  if (!total) throw new TypeError('This attachment is empty.');
  if (!UploadId) {
   await s3.send(new PutObjectCommand({...destination,Body:buffer.subarray(0,used),ContentLength:used}));
   return;
  }
  if (used) await sendPart();
  await s3.send(new CompleteMultipartUploadCommand({...object,UploadId,MultipartUpload:{Parts:parts}}));
 } catch(error) {
  if (UploadId) await s3.send(new AbortMultipartUploadCommand({...object,UploadId})).catch(()=>{});
  throw error;
 }
}

const MAX_FILES=10;
const OPEN_SECONDS=3600;
const fileId=/^[A-Za-z0-9_-]{43}$/;
const missing=error=>error?.$metadata?.httpStatusCode===404||/^(NotFound|NoSuchKey)$/.test(error?.name||'');
const storedName=value=>{
 try {return decodeURIComponent(/filename\*=UTF-8''([^;]+)/.exec(value||'')?.[1]||'')||'Download';} catch {return 'Download';}
};
export const leadFileIds=value=>{
 const ids=String(value||'').split(',');
 return ids.length<=MAX_FILES&&ids.every(id=>fileId.test(id))?[...new Set(ids)]:null;
};

export function leadFileLinks(env,{client,sign=getSignedUrl}={}) {
 const storage=storageConfig(env);
 if (!storage) throw new TypeError('Download links are not configured for this deployment.');
 const s3=client||storageClient(storage);
 const object=id=>({Bucket:storage.bucket,Key:'lead-files/'+id});
 const head=async id=>{
  try {return await s3.send(new HeadObjectCommand(object(id)));}
  catch(error) {if (missing(error)) return null;throw error;}
 };
 return {
  // The id cannot be guessed, and the same attachment always gets the same id, so a repeat click reuses the copy.
  async create({email,message,part,stream}) {
   if (typeof message!=='string'||message.length>1200||typeof part!=='string'||part.length>64) throw new TypeError('Invalid attachment.');
   const id=createHmac('sha256',env.SESSION_SECRET).update(JSON.stringify(['lead-file',email.toLowerCase(),message,part])).digest('base64url');
   const existing=await head(id);
   if (existing) return {id,name:storedName(existing.ContentDisposition)};
   return stream(async file=>{
    if (!/\.(pdf|zip)$/i.test(file.name)) throw new TypeError('Download links are for PDF and ZIP files.');
    await uploadFile(s3,object(id),file);
    return {id,name:file.name};
   });
  },
  async open(ids) {
   const files=await Promise.all(ids.map(async id=>{
    const found=await head(id);
    return found&&{name:storedName(found.ContentDisposition),size:found.ContentLength||0,
     url:await sign(s3,new GetObjectCommand(object(id)),{expiresIn:OPEN_SECONDS})};
   }));
   return files.filter(Boolean);
  },
 };
}

const escape=value=>String(value).replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const page=(body,status=200)=>new Response('<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="robots" content="noindex"><title>A2Z files</title>'+
 '<body style="font:16px/1.6 Arial,sans-serif;max-width:640px;margin:40px auto;padding:0 16px">'+body+'</body></html>',{status,headers:{
 'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','X-Robots-Tag':'noindex',
 'Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
}});
// One file downloads at once. Several files show a short list.
export async function openLeadFiles(value,links) {
 const ids=leadFileIds(value);
 const files=ids?await links().open(ids):[];
 if (!files.length) return page('<h1>File not found</h1><p>This download link is not valid, or the file was removed.</p>',404);
 if (ids.length===1) return new Response(null,{status:302,headers:{Location:files[0].url,'Cache-Control':'no-store','Referrer-Policy':'no-referrer'}});
 return page('<h1>Files</h1><ul>'+files.map(file=>'<li><a href="'+escape(file.url)+'">'+escape(file.name)+'</a> ('+Math.max(0.1,file.size/1048576).toFixed(1)+' MB)</li>').join('')+'</ul>'+
  (files.length<ids.length?'<p>Some files are no longer available.</p>':''));
}
