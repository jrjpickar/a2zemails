import test from 'node:test';
import assert from 'node:assert/strict';
import {createSearchHealth,emailAlertsEnabled} from '../server/search-health.mjs';

function fixture(){
 const rows=new Map();
 let version=0;
 const store={
  async getWithMetadata(key){return rows.get(key)||null;},
  async get(key){return rows.get(key)?.data||null;},
  async setJSON(key,data,options={}){
   const old=rows.get(key);
   if (options.onlyIfNew&&old||options.onlyIfMatch&&old?.etag!==options.onlyIfMatch) return {modified:false};
   rows.set(key,{data,etag:String(++version)});return {modified:true};
  },
  async list(){return {blobs:[...rows.keys()].map(key=>({key}))};},
 };
 return {store,rows};
}
const env={SENIOR_ADMIN_EMAILS:'senior@example.test',ADMIN_EMAILS:'ordinary@example.test'};
const alertsOn={...env,SEARCH_HEALTH_EMAIL_ALERTS:'true'};

test('search incidents alert seniors only, suppress concurrent repeats and recover',async()=>{
 const {store}=fixture();let time=1_000_000;const messages=[];
 const health=createSearchHealth(alertsOn,{storeFactory:()=>store,now:()=>time});
 const notify=async message=>messages.push(message);
 await Promise.all(Array.from({length:5},()=>health.record('user@example.test','index-incomplete',{notify})));
 assert.equal(messages.length,1);
 assert.deepEqual(messages[0].to,['senior@example.test']);
 assert.match(messages[0].text,/does not cover the full mailbox/);
 assert.equal((await health.check()).status,'warn');
 await health.record('user@example.test','imap-fallback',{notify});
 assert.equal(messages.length,1,'different reasons do not create alert storms');
 time+=3600001;
 await health.record('user@example.test','index-stale',{notify});
 assert.equal(messages.length,2);
 await health.recover('user@example.test');
 assert.equal((await health.check()).status,'ok');
});

test('failed SMTP attempts are safely recorded and retried after suppression interval',async()=>{
 const {store}=fixture();let time=1_000_000;let attempts=0;
 const health=createSearchHealth(alertsOn,{storeFactory:()=>store,now:()=>time});
 const notify=async()=>{attempts++;throw new Error('secret SMTP password');};
 assert.equal((await health.record('user@example.test','sync-failed',{notify})).notification,'failed');
 assert.doesNotMatch(JSON.stringify(await health.check()),/secret|password/);
 await health.record('user@example.test','sync-failed',{notify});assert.equal(attempts,1);
 time+=3600001;
 await health.record('user@example.test','sync-failed',{notify});assert.equal(attempts,2);
});

test('storage failures never break Search or send uncoordinated alerts',async()=>{
 let sent=0;
 const health=createSearchHealth(env,{storeFactory:()=>{throw new Error('database password');}});
 assert.deepEqual(await health.record('user@example.test','index-unavailable',{notify:async()=>sent++}),{recorded:false});
 await health.recover('user@example.test');
 assert.equal(sent,0);
 const check=await health.check();assert.equal(check.status,'warn');assert.doesNotMatch(check.detail,/password/);
});

test('untrusted reasons are ignored and missing recipients are visible',async()=>{
 const {store}=fixture();let sent=0;
 const health=createSearchHealth({SEARCH_HEALTH_EMAIL_ALERTS:'true'}, {storeFactory:()=>store});
 assert.deepEqual(await health.record('user@example.test','secret query',{notify:async()=>sent++}),{recorded:false});
 assert.equal((await health.record('user@example.test','index-unavailable',{notify:async()=>sent++})).notification,'unavailable');
 assert.equal(sent,0);
 assert.match((await health.check()).detail,/unavailable/);
});

test('recovery keeps the cooldown while a new incident reactivates the health warning',async()=>{
 const {store}=fixture();let time=1_000_000;let sent=0;
 const health=createSearchHealth(alertsOn,{storeFactory:()=>store,now:()=>time});
 const notify=async()=>{sent++;};
 await health.record('user@example.test','index-incomplete',{notify});
 await health.recover('user@example.test');
 assert.equal((await health.check()).status,'ok');
 time+=1000;
 assert.equal((await health.record('user@example.test','index-stale',{notify})).suppressed,true);
 assert.equal(sent,1);
 const check=await health.check();
 assert.equal(check.status,'warn');assert.match(check.detail,/index is stale/);
 await health.recover('user@example.test');
 time+=3600001;
 await health.record('user@example.test','index-incomplete',{notify});
 assert.equal(sent,2);
});

test('email alerts are off by default: no SMTP, incident still recorded with cooldown',async()=>{
 const {store,rows}=fixture();let time=1_000_000;let sent=0;
 const health=createSearchHealth(env,{storeFactory:()=>store,now:()=>time});
 const notify=async()=>{sent++;};
 assert.deepEqual(await health.record('user@example.test','index-incomplete',{notify}),{recorded:true,notification:'disabled'});
 time+=1000;
 assert.equal((await health.record('user@example.test','index-stale',{notify})).suppressed,true);
 assert.equal(sent,0);
 const stored=[...rows.values()][0].data;
 assert.deepEqual(Object.keys(stored).sort(),['active','at','email','lastAttempt','notification','reason','recoveredAt']);
 assert.equal(stored.notification,'disabled');
 const check=await health.check();
 assert.equal(check.status,'warn');
 assert.equal(check.count,1);
 assert.deepEqual(check.incidents.map(({mailbox,reason})=>({mailbox,reason})),[{mailbox:'user@example.test',reason:'The search index is stale.'}]);
 assert.doesNotMatch(JSON.stringify(check),/SENIOR|senior@|Mailbox: |Search may be/);
});

test('email alert flag accepts only exact true, trimmed and case-insensitive',()=>{
 assert.equal(emailAlertsEnabled({SEARCH_HEALTH_EMAIL_ALERTS:' TRUE '}),true);
 assert.equal(emailAlertsEnabled({SEARCH_HEALTH_EMAIL_ALERTS:'true'}),true);
 for (const value of ['1','yes','on','false','',undefined]) assert.equal(emailAlertsEnabled({SEARCH_HEALTH_EMAIL_ALERTS:value}),false,String(value));
 assert.equal(emailAlertsEnabled({}),false);
});

test('check reports active incident count and caps the list at 20',async()=>{
 const {store}=fixture();let time=1_000_000;
 const health=createSearchHealth(env,{storeFactory:()=>store,now:()=>time});
 for (let index=0;index<25;index++) await health.record('user'+index+'@example.test','sync-failed');
 const check=await health.check();
 assert.equal(check.count,25);
 assert.equal(check.incidents.length,20);
 assert.deepEqual(Object.keys(check.incidents[0]).sort(),['at','mailbox','reason']);
 await health.recover('user0@example.test');
 assert.equal((await health.check()).count,24);
});

test('storage failure reports unknown count rather than zero',async()=>{
 const health=createSearchHealth(env,{storeFactory:()=>{throw new Error('down');}});
 const check=await health.check();
 assert.equal(check.status,'warn');
 assert.equal(check.count,null);
 assert.deepEqual(check.incidents,[]);
});
