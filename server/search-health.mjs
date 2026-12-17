import {getStore} from '@netlify/blobs';
import {createHash} from 'node:crypto';
import {seniorAdmins} from './mailbox-roles.mjs';

const repeatMs=60*60*1000;
const reasons={
 'index-unavailable':'The search index is unavailable.',
 'index-incomplete':'The search index does not cover the full mailbox archive.',
 'imap-fallback':'Search used the live IONOS fallback.',
 'index-stale':'The search index is stale.',
 'sync-failed':'The search index sync failed.',
};
const incidentKey=email=>'search/'+createHash('sha256').update(email).digest('hex');
// Email alerts are off unless SEARCH_HEALTH_EMAIL_ALERTS is exactly 'true' (case-insensitive, trimmed).
export function emailAlertsEnabled(env={}) {
 return String(env?.SEARCH_HEALTH_EMAIL_ALERTS||'').trim().toLowerCase()==='true';
}

// Persist incidents separately from the search database so database failures remain visible.
// notify receives a credential-free SMTP message and is supplied by the authenticated server handler.
export function createSearchHealth(env,{storeFactory=()=>getStore({name:'search-health',consistency:'strong'}),now=Date.now}={}) {
 let store;
 const blobs=()=>store||=storeFactory();
 async function record(mailbox,reason,{notify}={}) {
  const email=String(mailbox||'').trim().toLowerCase();
  if (!email||!reasons[reason]) return {recorded:false};
  try {
   const key=incidentKey(email);
   for (let attempt=0;attempt<3;attempt++) {
    const saved=await blobs().getWithMetadata(key,{type:'json'});
    const old=saved?.data;
    const time=now();
    if (old&&time-old.lastAttempt<repeatMs) {
     if (old.active&&old.reason===reason) return {recorded:true,suppressed:true};
     const result=await blobs().setJSON(key,{...old,active:true,reason,at:new Date(time).toISOString(),recoveredAt:null},saved.etag?{onlyIfMatch:saved.etag}:{});
     if (result?.modified===false) continue;
     return {recorded:true,suppressed:true};
    }
    const alerts=emailAlertsEnabled(env);
    const recipients=[...seniorAdmins(env)];
    const entry={email,reason,active:true,at:new Date(time).toISOString(),lastAttempt:time,notification:alerts?'pending':'disabled'};
    const claim=await blobs().setJSON(key,entry,saved?.etag?{onlyIfMatch:saved.etag}:{onlyIfNew:true});
    if (claim?.modified===false) continue;
    if (!alerts) return {recorded:true,notification:'disabled'};
    let notification='unavailable';
    if (notify&&recipients.length) {
     try {
      await notify({to:recipients,subject:'A2Z email search needs attention',text:
       'Mailbox: '+email+'\n'+reasons[reason]+'\nSearch may be slower or incomplete. Check Admin console > Health and the search index sync.\nTime: '+entry.at});
      notification='sent';
     } catch {notification='failed';}
    }
    // Avoid overwriting recovery or another incident that occurred while SMTP was running.
    const current=await blobs().getWithMetadata(key,{type:'json'});
    if (current?.data?.lastAttempt===time&&current.data.active) {
     await blobs().setJSON(key,{...current.data,notification},current.etag?{onlyIfMatch:current.etag}:{});
    }
    return {recorded:true,notification};
   }
   return {recorded:false};
  } catch {return {recorded:false};}
 }
 async function recover(mailbox) {
  try {
   const key=incidentKey(String(mailbox||'').trim().toLowerCase());
   const saved=await blobs().getWithMetadata(key,{type:'json'});
   if (saved?.data?.active) await blobs().setJSON(key,{...saved.data,active:false,recoveredAt:new Date(now()).toISOString()},saved.etag?{onlyIfMatch:saved.etag}:{});
  } catch { /* Health storage never interrupts mailbox search. */ }
 }
 // count and incidents (max 20: mailbox, reason text, time) carry no mail content or query text.
 async function check() {
  try {
   const {blobs:list}=await blobs().list({prefix:'search/'});
   const entries=await Promise.all(list.map(({key})=>blobs().get(key,{type:'json'})));
   const active=entries.filter(entry=>entry?.active);
   const incidents=active.slice(0,20).map(entry=>({mailbox:entry.email,reason:reasons[entry.reason]||'Search needs attention.',at:entry.at}));
   if (!active.length) return {status:'ok',detail:'No recorded search degradation.',count:0,incidents:[]};
   return {status:'warn',detail:active.length+' mailbox(es) need attention. '+active.slice(0,3).map(entry=>entry.email+': '+reasons[entry.reason]+' Admin alert: '+entry.notification+'.').join(' '),count:active.length,incidents};
  } catch {return {status:'warn',detail:'Search health incident storage is unavailable.',count:null,incidents:[]};}
 }
 return {record,recover,check};
}
