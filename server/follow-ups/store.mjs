import {randomUUID} from 'node:crypto';
import {campaignDatabase} from '../campaigns/store.mjs';
import {followUpDate} from '../../src/follow-up-schedule.mjs';

const follow='a2z_private.proposal_follow_ups',step='a2z_private.proposal_follow_up_steps',events='a2z_private.proposal_follow_up_events';
const emailPattern=/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/u;
const cleanEmail=v=>String(v||'').trim().toLowerCase();
const iso=v=>v?new Date(v).toISOString():null;
function conflict(message) {return Object.assign(new Error(message),{status:409});}
function validSteps(steps) {
 if (!Array.isArray(steps)||steps.length<1||steps.length>3) throw new TypeError('Choose 1–3 follow-up steps.');
 let previous=0;
 return steps.map(s=>{
  if (!Number.isInteger(s?.businessDays)||s.businessDays<=previous||s.businessDays>60||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(s.time||'09:00')||
      !/^[a-z0-9][a-z0-9_-]{0,79}$/i.test(s.templateId||'')||
      !Number.isInteger(s.templateVersion)||s.templateVersion<1||
      typeof s.body!=='string'||!s.body.trim()||s.body.length>10000) throw new TypeError('Choose valid follow-up steps in increasing business-day order.');
  previous=s.businessDays;
  return {businessDays:s.businessDays,time:s.time||'09:00',templateId:s.templateId,templateVersion:s.templateVersion,body:s.body};
 });
}
const event=(q,id,action,detail='',stepId=null,actor='system')=>q('INSERT INTO '+events+'(follow_up_id,step_id,action,detail,actor) VALUES ($1,$2,$3,$4,$5)',[id,stepId,action,String(detail).slice(0,500),String(actor).slice(0,254)]);
const shapeStep=r=>({id:r.id,position:r.position,businessDays:r.business_days,time:r.send_time,templateId:r.template_id,templateVersion:Number(r.template_version),body:r.body,dueAt:iso(r.due_at),state:r.state,messageId:r.message_id,sentAt:iso(r.sent_at),acceptedVia:r.accepted_via,detail:r.detail});
const shape=r=>({id:r.id,mailbox:r.mailbox,draftId:r.draft_id,proposal:r.proposal,subject:r.subject,messageId:r.original_message_id,sentAt:iso(r.original_sent_at),status:r.status,reason:r.reason});
async function read(q,row) {
 if (!row) return null;
 const [{rows:steps},{rows:history}]=await Promise.all([
  q('SELECT * FROM '+step+' WHERE follow_up_id=$1 ORDER BY position',[row.id]),
  q('SELECT action,detail,actor,at FROM '+events+' WHERE follow_up_id=$1 ORDER BY id DESC LIMIT 100',[row.id])
 ]);
 return {...shape(row),steps:steps.map(shapeStep),history:history.map(e=>({...e,at:iso(e.at)}))};
}
async function insertStep(q,id,mailbox,s,position,dueAt=null) {
 const sid=randomUUID(),mid='<out-'+sid+'@'+mailbox.split('@')[1]+'>';
 await q('INSERT INTO '+step+'(id,follow_up_id,position,business_days,send_time,template_id,template_version,body,due_at,state,message_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,\'pending\',$10)',
  [sid,id,position,s.businessDays,s.time,s.templateId,String(s.templateVersion),s.body,dueAt,mid]);
}

export function createFollowUpStore(env,pool) {
 const db=campaignDatabase(env,pool);
 const api={
  async reserve({mailbox,draftId,proposal,subject,messageId,steps}) {
   mailbox=cleanEmail(mailbox);const gc=cleanEmail(proposal?.gcEmail);
   if (!emailPattern.test(mailbox)||!emailPattern.test(gc)||!proposal?.opportunityId||!draftId||!/^<[^<>\s]+>$/.test(messageId||'')||
       typeof subject!=='string'||!subject.trim()||subject.length>500) throw new TypeError('Invalid proposal follow-up.');
   const normalized=validSteps(steps),id=randomUUID();
   try {return await db.tx(async q=>{
    await q('INSERT INTO '+follow+'(id,mailbox,draft_id,opportunity_id,gc_email,proposal,subject,original_message_id,status) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,\'reserved\')',
     [id,mailbox,draftId,String(proposal.opportunityId),gc,JSON.stringify({...proposal,gcEmail:gc}),subject,messageId]);
    for (const [i,s] of normalized.entries()) await insertStep(q,id,mailbox,s,i);
    await q("UPDATE "+follow+" SET reason='Awaiting original SMTP confirmation.' WHERE id=$1",[id]);
    await event(q,id,'reserved','',null,proposal.requestedBy||mailbox);return {id};
   });} catch(error) {
    if (error.code==='23505') throw conflict('A follow-up already exists for this proposal and GC.');
    throw error;
   }
  },
  async enroll({mailbox,draftId,proposal,subject,messageId,sentAt,steps}) {
   mailbox=cleanEmail(mailbox);const normalized=validSteps(steps);
   if (!Number.isFinite(new Date(sentAt).getTime())) throw new TypeError('Invalid send time.');
   // Direct callers may enroll an already sent proposal without a prior reservation.
   const existing=await db.query('SELECT id FROM '+follow+' WHERE mailbox=$1 AND draft_id=$2',[mailbox,draftId]);
   if (!existing.rowCount) await api.reserve({mailbox,draftId,proposal,subject,messageId,steps:normalized});
   return db.tx(async q=>{
    const {rows:[r]}=await q('SELECT * FROM '+follow+' WHERE mailbox=$1 AND draft_id=$2 FOR UPDATE',[mailbox,draftId]);
    if (!r||r.original_message_id!==messageId||r.opportunity_id!==String(proposal?.opportunityId)||r.gc_email!==cleanEmail(proposal?.gcEmail)) throw conflict('The proposal reservation does not match.');
    if (r.status==='active') return read(q,r);
    if (r.status!=='reserved') throw conflict('The proposal reservation is no longer available.');
    const {rows:items}=await q('SELECT * FROM '+step+' WHERE follow_up_id=$1 ORDER BY position',[r.id]);
    for (const s of items) await q('UPDATE '+step+' SET due_at=$2 WHERE id=$1',[s.id,followUpDate(sentAt,s.business_days,s.send_time)]);
    const {rows:[updated]}=await q("UPDATE "+follow+" SET status='active',reason='',original_sent_at=$2,updated_at=now() WHERE id=$1 RETURNING *",[r.id,iso(sentAt)]);
    await event(q,r.id,'enrolled');return read(q,updated);
   });
  },
  async release({mailbox,draftId}) {
   // Only call after a definite original SMTP rejection or failure before SMTP.
   return db.query("DELETE FROM "+follow+" WHERE mailbox=$1 AND draft_id=$2 AND status='reserved'",[cleanEmail(mailbox),draftId]);
  },
  async confirmStage({mailbox,draftId,at=new Date().toISOString()}) {
   return db.query("UPDATE "+follow+" SET stage_confirmed_at=COALESCE(stage_confirmed_at,$3),updated_at=now() WHERE mailbox=$1 AND draft_id=$2 AND status IN ('reserved','active','paused')",[cleanEmail(mailbox),draftId,iso(at)]);
  },
  async list(mailbox) {
   const {rows}=await db.query('SELECT * FROM '+follow+' WHERE mailbox=$1 ORDER BY created_at DESC LIMIT 200',[cleanEmail(mailbox)]);
   return Promise.all(rows.map(r=>read(db.query,r)));
  },
  async get({mailbox,id}) {
   const {rows:[r]}=await db.query('SELECT * FROM '+follow+' WHERE mailbox=$1 AND id=$2',[cleanEmail(mailbox),id]);return read(db.query,r);
  },
  async getByMessage({mailbox,messageId}) {
   if (typeof messageId!=='string'||!/^<[^<>\s]+>$/.test(messageId)) return null;
   const {rows:[r]}=await db.query('SELECT * FROM '+follow+' WHERE mailbox=$1 AND original_message_id=$2 ORDER BY created_at DESC LIMIT 1',[cleanEmail(mailbox),messageId]);
   return read(db.query,r);
  },
  async change({mailbox,id,operation,steps,actor=mailbox}) {
   if (!['pause','cancel','resume','edit'].includes(operation)) throw new TypeError('Choose a valid follow-up action.');
   const normalized=operation==='edit'?validSteps(steps):null;
   return db.tx(async q=>{
    const {rows:[r]}=await q('SELECT * FROM '+follow+' WHERE mailbox=$1 AND id=$2 FOR UPDATE',[cleanEmail(mailbox),id]);
    if (!r) throw Object.assign(new Error('Follow-up not found.'),{status:404});
    if (['reserved','stopped','completed','cancelled'].includes(r.status)) throw conflict('This follow-up can no longer be changed.');
    const {rows:items}=await q('SELECT * FROM '+step+' WHERE follow_up_id=$1 ORDER BY position',[id]);
    if (items.some(s=>s.state==='sending'||(operation==='edit'&&s.state==='uncertain'))) {
     throw conflict('A send is still being checked. Try again after it is resolved.');
    }
    if (operation==='resume'&&r.status!=='paused') throw conflict('Only paused follow-ups can resume.');
    if (operation==='pause'&&r.status!=='active') throw conflict('Only active follow-ups can pause.');
    if (operation==='edit') {
     for (const s of items.filter(s=>['sent','skipped','failed'].includes(s.state))) {
      const n=normalized[s.position];
      if (!n||n.businessDays!==s.business_days||n.time!==s.send_time||n.templateId!==s.template_id||String(n.templateVersion)!==s.template_version||n.body!==s.body) throw conflict('Past steps cannot be edited.');
     }
     const same=(n,s)=>n&&n.businessDays===s.business_days&&n.time===s.send_time&&n.templateId===s.template_id&&String(n.templateVersion)===s.template_version&&n.body===s.body;
     for (const s of items.filter(x=>['pending','claimed'].includes(x.state))) {
      if (!same(normalized[s.position],s)) await q('DELETE FROM '+step+' WHERE id=$1',[s.id]);
     }
     for (const [i,s] of normalized.entries()) if (!items.some(x=>x.position===i&&(same(s,x)||['sent','skipped','failed'].includes(x.state)))) {
      const due=followUpDate(r.original_sent_at,s.businessDays,s.time);
      if (new Date(due).getTime()<=Date.now()) throw conflict('Edited steps must have a future send time.');
      await insertStep(q,id,r.mailbox,s,i,due);
     }
    } else {
     await q("UPDATE "+step+" SET state=CASE WHEN $2='cancel' THEN 'skipped' ELSE 'pending' END,detail=CASE WHEN $2='cancel' THEN 'Cancelled by a mailbox user.' ELSE detail END,claim_token=NULL,lease_until=NULL WHERE follow_up_id=$1 AND state IN ('pending','claimed')",[id,operation]);
     if (operation==='resume') for (const s of items.filter(x=>['pending','claimed'].includes(x.state))) {
      if (s.due_at&&new Date(s.due_at).getTime()<=Date.now()) await q('UPDATE '+step+' SET due_at=$2 WHERE id=$1',[s.id,followUpDate(Date.now(),1,s.send_time)]);
     }
    }
    const status=({pause:'paused',cancel:'cancelled',resume:'active',edit:r.status})[operation];
    const {rows:[updated]}=await q('UPDATE '+follow+' SET status=$2,reason=\'\',updated_at=now() WHERE id=$1 RETURNING *',[id,status]);
    await event(q,id,operation,'',null,actor);return read(q,updated);
   });
  },
  db
 };
 return api;
}
