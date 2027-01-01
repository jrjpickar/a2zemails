import {getStore} from '@netlify/blobs';
import {randomUUID} from 'node:crypto';
import {cleanFollowUpTemplate,normalizeFollowUps} from '../src/proposal-follow-up-templates.mjs';
import {proposalFollowUpStarters} from '../src/proposal-follow-up-starters.mjs';

const key='templates-v1';
// Store all versions together so a single conditional write publishes a consistent library.
export function createProposalFollowUpTemplates({store=getStore({name:'proposal-follow-up-templates',consistency:'strong'}),now=Date.now}={}) {
 const initial=()=>proposalFollowUpStarters.map(item=>({...item,versions:[{version:item.version,name:item.name,body:item.body}]}));
 async function read() {
  const current=await store.getWithMetadata(key,{type:'json'});
  return {current,templates:current?.data?.templates??initial()};
 }
 const publicRows=templates=>templates.map(({versions,...item})=>item);
 return {
  async list() {return publicRows((await read()).templates);},
  async validate(input) {
   const normalized=normalizeFollowUps(input);
   if (!normalized.enabled) return normalized;
   const {templates}=await read();
   for (const step of normalized.steps) {
    const item=templates.find(template=>template.id===step.templateId);
    if (!item||item.archived||item.version!==step.templateVersion) throw new TypeError('A follow-up template changed or was archived. Select the current template and review its text.');
   }
   return normalized;
  },
  async handle({method,input,isAdmin}) {
   try {
    if (method==='GET') {
     const templates=await this.list();
     return {status:200,body:{templates:isAdmin?templates:templates.filter(item=>!item.archived)}};
    }
    if (method!=='POST') return {status:405,body:{error:'Method not allowed.'}};
    if (!isAdmin) return {status:403,body:{error:'Only an administrator can change follow-up templates.'}};
    const op=input?.op;
    if (!['create','update','archive','restore'].includes(op)) throw new TypeError('Unknown template action.');
    for (let attempt=0;attempt<4;attempt++) {
     const {current,templates}=await read();
     const index=templates.findIndex(item=>item.id===input?.id);
     if (op!=='create'&&index<0) throw new TypeError('Template not found.');
     const at=new Date(now()).toISOString();
     if (op==='create') {
      if (templates.length>=100) throw new TypeError('The template limit has been reached.');
      const clean=cleanFollowUpTemplate(input);
      templates.push({id:randomUUID(),...clean,version:1,archived:false,updatedAt:at,versions:[{version:1,...clean,at}]});
     } else {
      const item=templates[index];
      if (op==='update') {
       const clean=cleanFollowUpTemplate(input);
       if (item.name===clean.name&&item.body===clean.body) return {status:200,body:{templates:publicRows(templates)}};
       const version=item.version+1;
       templates[index]={...item,...clean,version,updatedAt:at,versions:[...(item.versions||[]),{version,...clean,at}]};
      } else templates[index]={...item,archived:op==='archive',updatedAt:at};
     }
     const result=await store.setJSON(key,{templates},current?.etag?{onlyIfMatch:current.etag}:{onlyIfNew:true});
     if (result?.modified!==false) return {status:200,body:{templates:publicRows(templates)}};
    }
    return {status:409,body:{error:'Templates changed while saving. Refresh and try again.'}};
   } catch (error) {
    if (error instanceof TypeError) return {status:400,body:{error:error.message}};
    throw error;
   }
  }
 };
}
let service;
export async function validateFollowUpSelection(input) {
 return (service||=createProposalFollowUpTemplates()).validate(input);
}
export async function proposalFollowUpTemplatesRequest(args) {
 return (service||=createProposalFollowUpTemplates()).handle(args);
}
