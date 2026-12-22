import {createHash} from 'node:crypto';
import {
 AbortMultipartUploadCommand,CompleteMultipartUploadCommand,CreateMultipartUploadCommand,
 DeleteObjectCommand,GetObjectCommand,HeadObjectCommand,ListPartsCommand,S3Client,UploadPartCommand,
} from '@aws-sdk/client-s3';
import {getSignedUrl} from '@aws-sdk/s3-request-presigner';

const GIB=1024*1024*1024;
export const LARGE_FILE_LIMIT=200*GIB;
// R2 allows 10,000 parts per upload; 64 MiB parts cover 200 GiB in 3,200 requests.
export const PART_BYTES=64*1024*1024;
const SIGN_BATCH=64;
const PART_URL_SECONDS=3600;
const partCount=size=>Math.ceil(size/PART_BYTES);
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

export function largeFileRefs(input) {
 if (input===undefined) return [];
 if (!Array.isArray(input)||input.length>10) throw new TypeError('Choose up to 10 large files.');
 let total=0;
 const ids=new Set();
 return input.map(file=>{
  if (!uuid.test(file?.id||'')||ids.has(file.id)||typeof file.name!=='string'||!file.name.trim()||file.name.length>180||
      /[\x00-\x1f\x7f/\\]/.test(file.name)||!Number.isSafeInteger(file.size)||file.size<=0) {
   throw new TypeError('Invalid large file.');
  }
  total+=file.size;
  if (total>LARGE_FILE_LIMIT) throw new TypeError('Download links can total up to 200 GB per message.');
  ids.add(file.id);
  return {id:file.id,name:file.name,size:file.size};
 });
}

// Storage is Backblaze B2 through its S3-compatible API (B2_KEY_ID, B2_APPLICATION_KEY, B2_BUCKET, B2_ENDPOINT).
// Cloudflare R2 variables still work when the B2 ones are not set.
export function storageConfig(env) {
 if (env.B2_KEY_ID||env.B2_APPLICATION_KEY||env.B2_BUCKET||env.B2_ENDPOINT) {
  let url;
  try {url=new URL(String(env.B2_ENDPOINT||''));} catch {return null;}
  const region=/^s3\.([a-z0-9-]+)\.backblazeb2\.com$/i.exec(url.hostname)?.[1];
  if (url.protocol!=='https:'||!region||!/^[A-Za-z0-9][A-Za-z0-9-]{4,62}$/.test(env.B2_BUCKET||'')||
      !env.B2_KEY_ID||!env.B2_APPLICATION_KEY) return null;
  return {provider:'b2',bucket:env.B2_BUCKET,endpoint:url.origin,region,
   credentials:{accessKeyId:env.B2_KEY_ID,secretAccessKey:env.B2_APPLICATION_KEY}};
 }
 if (/^[a-f0-9]{32}$/i.test(env.R2_ACCOUNT_ID||'')&&env.ATTACHMENT_STORAGE_BUCKET&&env.R2_ACCESS_KEY_ID&&env.R2_SECRET_ACCESS_KEY) {
  return {provider:'r2',bucket:env.ATTACHMENT_STORAGE_BUCKET,endpoint:'https://'+env.R2_ACCOUNT_ID+'.r2.cloudflarestorage.com',region:'auto',
   credentials:{accessKeyId:env.R2_ACCESS_KEY_ID,secretAccessKey:env.R2_SECRET_ACCESS_KEY}};
 }
 return null;
}

export function largeFilesEnabled(env) {
 return storageConfig(env)!==null;
}

export function downloadDisposition(name) {
 return "attachment; filename*=UTF-8''"+encodeURIComponent(name).replace(/['()*]/g,char=>'%'+char.charCodeAt(0).toString(16).toUpperCase());
}

export function storageClient(storage) {
 return new S3Client({
  region:storage.region,endpoint:storage.endpoint,credentials:storage.credentials,
  // Path-style URLs keep the bucket name out of the hostname, which browsers lowercase. A mixed-case B2 bucket
  // name would otherwise break the signed upload URL.
  ...(storage.provider==='b2'?{forcePathStyle:true}:{}),
  requestChecksumCalculation:'WHEN_REQUIRED',responseChecksumValidation:'WHEN_REQUIRED',
 });
}

export function largeFileLinks(env,email,dependencies={}) {
 const storage=storageConfig(env);
 if (!storage) throw new TypeError('Large file uploads are not configured for this deployment.');
 const Bucket=storage.bucket;
 const client=dependencies.client||storageClient(storage);
 const sign=dependencies.sign||getSignedUrl;
 const owner=createHash('sha256').update(email.toLowerCase()).digest('hex');
 function locator(draft,file) {
  if (!uuid.test(draft||'')) throw new TypeError('Invalid draft ID.');
  return {Bucket,Key:'shared/'+owner+'/'+draft+'/'+file.id};
 }
 function uploadIdentifier(value) {
  if (typeof value!=='string'||!value||value.length>1024) throw new TypeError('Invalid upload session.');
  return value;
 }
 return {
  async begin(input) {
   const file=largeFileRefs([input?.file])[0];
   const object=locator(input.draftId,file);
   const {UploadId}=await client.send(new CreateMultipartUploadCommand({
    ...object,ContentType:'application/octet-stream',ContentDisposition:downloadDisposition(file.name),
    Metadata:{'declared-bytes':String(file.size)},
   }));
   if (!UploadId) throw new Error('Storage did not start the upload.');
   return {uploadId:UploadId,partBytes:PART_BYTES,partCount:partCount(file.size)};
  },
  // Sign a bounded batch of part URLs on demand so a 75 GB upload never needs thousands of URLs up front,
  // and URLs are fresh when a slow or resumed upload reaches them.
  async sign(input) {
   const file=largeFileRefs([input?.file])[0];
   const object=locator(input.draftId,file);
   const UploadId=uploadIdentifier(input.uploadId);
   const total=partCount(file.size);
   const numbers=input.parts;
   if (!Array.isArray(numbers)||!numbers.length||numbers.length>SIGN_BATCH||
       numbers.some(number=>!Number.isSafeInteger(number)||number<1||number>total)) {
    throw new TypeError('Invalid upload parts.');
   }
   const urls=await Promise.all(numbers.map(PartNumber=>
    sign(client,new UploadPartCommand({...object,UploadId,PartNumber}),{expiresIn:PART_URL_SECONDS})));
   return {urls};
  },
  // Parts storage already holds, so an interrupted upload can resume instead of restarting.
  async parts(input) {
   const file=largeFileRefs([input?.file])[0];
   const object=locator(input.draftId,file);
   const UploadId=uploadIdentifier(input.uploadId);
   const found=[];
   let marker;
   do {
    const page=await client.send(new ListPartsCommand({...object,UploadId,MaxParts:1000,PartNumberMarker:marker}));
    for (const part of page.Parts||[]) found.push({number:part.PartNumber,size:part.Size,etag:part.ETag});
    marker=page.IsTruncated?page.NextPartNumberMarker:undefined;
   } while (marker);
   return {partBytes:PART_BYTES,partCount:partCount(file.size),parts:found};
  },
  async complete(input) {
   const file=largeFileRefs([input?.file])[0];
   const object=locator(input.draftId,file);
   const UploadId=uploadIdentifier(input.uploadId);
   const {parts}=await this.parts(input);
   const expected=partCount(file.size);
   const bySize=new Map(parts.map(part=>[part.number,part]));
   for (let number=1;number<=expected;number++) {
    const size=number<expected?PART_BYTES:file.size-PART_BYTES*(expected-1);
    if (bySize.get(number)?.size!==size) throw new TypeError('The upload is incomplete.');
   }
   await client.send(new CompleteMultipartUploadCommand({
    ...object,UploadId,MultipartUpload:{Parts:[...bySize.values()].filter(part=>part.number<=expected)
     .sort((x,y)=>x.number-y.number).map(part=>({ETag:part.etag,PartNumber:part.number}))},
   }));
   const head=await client.send(new HeadObjectCommand(object));
   if (head.ContentLength!==file.size) {
    await client.send(new DeleteObjectCommand(object)).catch(()=>{});
    throw new TypeError('The uploaded file size did not match. Attach the file again.');
   }
  },
  async abort(input) {
   const file=largeFileRefs([input?.file])[0];
   await client.send(new AbortMultipartUploadCommand({...locator(input.draftId,file),UploadId:uploadIdentifier(input.uploadId)}));
  },
  async links(draft,input,{expiresIn=7*86400}={}) {
   const files=largeFileRefs(input);
   return Promise.all(files.map(async file=>{
    const object=locator(draft,file);
    const head=await client.send(new HeadObjectCommand(object));
    if (head.ContentLength!==file.size) throw new TypeError('A large file is missing or incomplete. Attach it again.');
    const url=await sign(client,new GetObjectCommand({...object,ResponseContentDisposition:downloadDisposition(file.name)}),{expiresIn});
    return {name:file.name,url};
   }));
  },
 };
}

// Safe, specific wording for storage failures. Storage error names and messages never contain credentials.
export function largeStorageFailure(error) {
 const name=String(error?.name||error?.Code||'Error').replace(/[^A-Za-z0-9_.-]/g,'').slice(0,60)||'Error';
 const status=Number(error?.$metadata?.httpStatusCode)||0;
 const hint=
  /InvalidAccessKeyId|SignatureDoesNotMatch|AccessDenied|Forbidden|Unauthorized|ExpiredToken/i.test(name)||status===401||status===403
   ?'Storage rejected the key. Check B2_KEY_ID and B2_APPLICATION_KEY, and that the key can read and write this bucket.'
  :/NoSuchBucket|NotFound/i.test(name)||status===404
   ?'Bucket not found. Check B2_BUCKET spelling (case matters) and that B2_ENDPOINT matches the bucket region.'
  :/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|TimeoutError/i.test(name+String(error?.code||''))
   ?'Could not reach storage. Check B2_ENDPOINT.'
  :'Check the storage settings and try again.';
 return {name,status,message:'Large file storage could not complete the upload ('+name+(status?' '+status:'')+'). '+hint};
}
