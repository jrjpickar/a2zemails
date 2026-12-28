import {createHash} from 'node:crypto';
import {getStore} from '@netlify/blobs';

const idPattern=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const LEAD_FILE_JOB_MS=13*60*1000;

export function leadFileJobs(email,id,store=getStore({name:'lead-file-jobs',consistency:'strong'})) {
 if (typeof id!=='string'||!idPattern.test(id)) throw new TypeError('Invalid download link job.');
 const key=createHash('sha256').update(email.toLowerCase()).digest('hex')+'/'+id;
 return {
  get:()=>store.getWithMetadata(key,{type:'json'}),
  start:(message,part)=>store.setJSON(key,{state:'queued',message,part,startedAt:Date.now()},{onlyIfNew:true}),
  save:(data,etag)=>store.setJSON(key,data,{onlyIfMatch:etag}),
  remove:()=>store.delete(key),
 };
}
