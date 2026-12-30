import {pathToFileURL} from 'node:url';
import {applyMigration} from './migrations.mjs';
import {createCampaignService} from '../server/campaigns/service.mjs';
import {campaignDatabase} from '../server/campaigns/store.mjs';
import {runCampaignWorker} from '../server/campaigns/worker.mjs';

// Campaign tests: local PGlite, a fake mailbox and a fake SMTP transport. Nothing here can reach a mail server.
export const engine=process.env.A2Z_TEST_PG_URL||process.env.A2Z_PGLITE_PATH;
export const box='outreach@a2z.example',second='estimating@a2z.example',senior='boss@a2z.example',admin='office@a2z.example',manager='rep@a2z.example',member='crew@a2z.example';
export const env={A2Z_MODE:'live',SESSION_SECRET:'fixture-session-key-only-000000000000000000000000000000',URL:'https://inbox.a2z.example',CAMPAIGN_SENDING_ENABLED:'true'};
const roles={[senior]:'senior',[admin]:'admin'};
const goodDns={spf:{status:'ok',detail:''},dkim:{status:'ok',detail:''},dmarc:{status:'ok',detail:''}};
export const minute=60000,hour=60*minute;
// Monday 5 January 2026, 9:00 AM Pacific.
export const monday=Date.parse('2026-01-05T17:00:00Z');

// PGlite is one connection, so transactions wait for each other here.
export function singlePool(db) {
 let tail=Promise.resolve();
 const query=async(sql,params)=>{const result=await db.query(sql,params);return {...result,rowCount:result.affectedRows||result.rows.length};};
 const take=async()=>{let release;const before=tail;tail=new Promise(resolve=>{release=resolve;});await before;return release;};
 return {
  async query(sql,params) {const release=await take();try {return await query(sql,params);} finally {release();}},
  async exec(sql) {const release=await take();try {return await db.exec(sql);} finally {release();}},
  async connect() {const release=await take();return {query,release};},
 };
}
// A2Z_TEST_PG_URL: a throwaway PostgreSQL server, for real row locks between workers. Its a2z_private schema is replaced.
export const realPostgres=process.env.A2Z_TEST_PG_URL;
let shared;
export async function openDatabase() {
 if (realPostgres) {
  if (!['127.0.0.1','localhost'].includes(new URL(realPostgres).hostname)) throw new Error('Campaign tests use a local database only.');
  const {default:pg}=await import('pg');
  shared||=new pg.Pool({connectionString:realPostgres,max:8,allowExitOnIdle:true});
  await shared.query('DROP SCHEMA IF EXISTS a2z_private CASCADE');
  await applyMigration({exec:sql=>shared.query(sql)},'006_email_campaigns.sql');
  await applyMigration({exec:sql=>shared.query(sql)},'008_campaign_attachments.sql');
  shared.exec=sql=>shared.query(sql);
  return shared;
 }
 if (!shared) {
  const {PGlite}=await import(pathToFileURL(engine+'/dist/index.js'));
  shared=new PGlite();
  await applyMigration(shared,'006_email_campaigns.sql');
  await applyMigration(shared,'008_campaign_attachments.sql');
 }
 const {rows}=await shared.query("SELECT tablename FROM pg_tables WHERE schemaname='a2z_private'");
 await shared.exec('TRUNCATE '+rows.map(row=>'a2z_private.'+row.tablename).join(',')+'; INSERT INTO a2z_private.campaign_settings(id) VALUES (1)');
 return singlePool(shared);
}

export async function fixture({pool,overrides={}}={}) {
 pool||=await openDatabase();
 const clock={now:monday},sent=[],copies=[],alarm={value:null,async raise(){this.value={at:1};},async read(){return this.value;},async clear(){this.value=null;}};
 const inactive=new Set(),noPassword=new Set();
 const directory={
  async access(email) {const known=[box,second,senior,admin,manager,member].includes(email)&&!inactive.has(email);return {allowed:known,admin:roles[email]==='senior',role:roles[email]||'user',name:email.split('@')[0]};},
  async list() {return [box,second,senior,admin,manager,member].map(email=>({email,name:email.split('@')[0],role:roles[email]||'user',status:inactive.has(email)?'removed':'active'}));},
  async credential(email) {return noPassword.has(email)?null:'fixture-password';},
 };
 // smtp(message) may return a result or throw. inbox: what the next mailbox scan finds.
 const state={smtp:async()=>({response:'250 OK'}),verify:async()=>true,inbox:{},sentCopies:new Set(),scanError:{},dns:goodDns,health:true,sent,copies,clock,alarm,inactive,noPassword,saved:{}};
 const makeMailbox=config=>({
  async campaignSignals() {
   const email=config.email;
   if (state.scanError[email]) throw state.scanError[email];
   const found=state.inbox[email]||{};delete state.inbox[email];
   return {uidValidity:'1',lastUid:10,more:false,reports:[],replies:[],complaints:[],...found};
  },
  async saveCopy(message) {copies.push(message);return true;},
  async sentCopyExists(id) {return state.sentCopies.has(id);},
 });
 const transportFactory=()=>({verify:()=>state.verify(),async sendMail(message) {const result=await state.smtp(message);sent.push(message);return result;},close(){}});
 const options={pool,directory,makeMailbox,transportFactory,dnsCheck:async()=>state.dns,now:()=>clock.now,...overrides};
 const service=createCampaignService({...env,...overrides.env},options);
 const call=async(actor,op,input={})=>service.run(actor,{op,...input});
 const ok=async(actor,op,input)=>{const result=await call(actor,op,input);if (result.status!==200) throw new Error(op+' '+result.status+' '+result.body.error);return result.body;};
 const work=()=>runCampaignWorker({...env,...overrides.env},{...options,alarm,deliveries:{load:async email=>state.saved[email]||{}},fetcher:async()=>({ok:state.health})});
 const db=campaignDatabase(env,pool);
 const rows=async(sql,params)=>(await db.query(sql,params)).rows;

 async function enable(email=box,rules={}) {
  await ok(senior,'admin-settings',{businessName:'A2Z Construction Services',mailingAddress:'100 Example St, Costa Mesa, CA 92626'});
  await ok(senior,'admin-mailbox',{email,enabled:true,senderName:'Alex Rivera',confirmEmail:email,...rules});
  await ok(senior,'admin-manager',{email:manager,mailboxes:[box]});
 }
 async function template(name='Intro',body='Hi {{first_name}},\n\nWe do demolition near {{city}}. Who handles bids at {{company}}?',subject='Demolition for {{company}}') {
  return (await ok(senior,'template-save',{name,subject,body})).id;
 }
 const csv=people=>'Email,First Name,Company,City,Consent\n'+people.map(item=>Array.isArray(item)?item.join(','):item+',Maria,Harbor Builders '+item.split('@')[0]+',Irvine,yes').join('\n');
 async function draft({people=['a@gc.example','b@gc.example','c@gc.example'],templates,actor=manager,...input}={}) {
  const picks=templates||[{id:await template()}];
  const {id}=await ok(actor,'save',{name:'January intro',mailbox:box,mode:'now',rotation:picks.length>1?'round_robin':'single',templates:picks,...input});
  const text=csv(people),{mapping}=await ok(actor,'csv-inspect',{csv:text});
  await ok(actor,'import',{id,csv:text,mapping,file:'list.csv'});
  return id;
 }
 async function confirm(id,basis='Checked by the office') {const {listKey}=await ok(senior,'campaign',{id});return ok(senior,'confirm',{id,confirm:true,basis,listKey});}
 async function launch(id,{actor=manager}={}) {
  await confirm(id);
  const {sendable}=await ok(actor,'preview',{id});
  return ok(actor,'launch',{id,confirm:true,recipients:sendable});
 }
 return {pool,db,state,service,call,ok,work,rows,enable,template,draft,confirm,launch,csv,directory,options};
}
