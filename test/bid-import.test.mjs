import {test} from 'node:test';
import assert from 'node:assert/strict';
import {bidHeaders,bidPreview,bookQualifiedBid,qualifiedBidCsv} from '../server/bid-import.mjs';
import {createIonosMailbox,ionosConfig} from '../server/ionos.mjs';

const due=new Date(Date.now()+10*86400000).toISOString().slice(0,10);
const entry={project:'100 main st',gc:'alpha',status:'qualified',distance:14.5,multipleGcsBidding:true,
 sender:'notify@planhub.com',lead:{
  project_name:'Retail "A", Phase 1',street:'100 Main St',city:'Orange',state:'CA',zip:'92866',due_date:due,
  gc_company:'Alpha Builders',first_name:'Alex',last_name:'Rivera',email:'alex@example.test',phone:'+17145551234',
  lead_type:'commercial_ti',contact_type:'general_contractor',demo_scope_evidence:'Remove partitions and flooring',
  public_work_flags:[],owner_type:'private',size_sf:8010,
 },
};

test('Qualified CSV has the Desk header order, BOM, quoted fields and an empty export',()=>{
 const csv=qualifiedBidCsv([entry]);
 assert.equal(csv.charCodeAt(0),0xfeff);
 assert.equal(csv.split('\r\n')[0].slice(1),bidHeaders.join(','));
 assert.match(csv,/"Retail ""A"", Phase 1","100 Main St, Orange, CA 92866"/);
 assert.match(csv,/\+17145551234,,,Yes,General Contractor,Commercial TI,14\.5,8010/);
 assert.match(csv,/,PlanHub,\r\n$/);
 assert.equal(qualifiedBidCsv([]),'\uFEFF'+bidHeaders.join(',')+'\r\n');
});

test('Manual booking checks all Desk pipelines and will not retry an uncertain write',async ()=>{
 const reservations=new Set();
 const store={
  async get(){return {complete:true,summary:{leads:[entry]}};},
  async setJSON(key,_data,options){
   if (options.onlyIfNew&&reservations.has(key)) return {modified:false};
   reservations.add(key);return {modified:true,etag:'fixture'};
  },
 };
 const env={ESTIMATING_DESK_URL:'https://desk.example.test',ESTIMATING_DESK_IMPORT_SECRET:'x'.repeat(32),
  GHL_CONTACTS_PIT_TOKEN:'fixture',GHL_CONTACTS_LOCATION_ID:'loc',GHL_PROJECT_NAME_FIELD_ID:'project'};
 let duplicate=true,writes=0;
 const fetcher=async (url,options)=>{
  const parsed=new URL(url);
  if (parsed.hostname==='desk.example.test') {writes++;throw new Error('simulated network loss after dispatch');}
  if (parsed.pathname.endsWith('/pipelines')) return Response.json({pipelines:[{id:'a'},{id:'b'}]});
  return Response.json({opportunities:duplicate&&parsed.searchParams.get('pipelineId')==='b'?
   [{id:'123',pipelineId:'b',name:'100 Main Street',contact:{companyName:'Alpha Builders'}}]:[]});
 };
 const input={email:'mail@example.test',id:bidPreview(entry).id,env,store,fetcher};
 assert.equal((await bookQualifiedBid(input)).status,409);
 assert.equal(writes,0);
 duplicate=false;
 assert.equal((await bookQualifiedBid(input)).status,502);
 assert.equal((await bookQualifiedBid(input)).status,409);
 assert.equal(writes,1);
});

test('Mailbox search finds messages below the recent window in all folders and pages by UID',async ()=>{
 const visited=[];
 class Imap {
  async connect(){}
  async list(){return ['INBOX','Archive'].map(path=>({path,flags:new Set()}));}
  async getMailboxLock(folder,options){
   assert.equal(options.readOnly,true);visited.push(folder);this.folder=folder;
   this.mailbox={uidValidity:20n,uidNext:251};return {release(){}};
  }
  async search({text,uid,deleted}){
   assert.equal(text,'ancient project');assert.equal(deleted,false);
   const upper=Number(uid.split(':')[1]);
   return (this.folder==='INBOX'?[2,88]:[6,9]).filter(value=>value<=upper);
  }
  async fetchAll(uids,options){
   assert.equal(options.source,undefined);
   return uids.map(uid=>({uid,flags:new Set(),envelope:{subject:'Ancient project '+uid}}));
  }
  close(){}
 }
 const mailbox=createIonosMailbox(ionosConfig({
  A2Z_MODE:'live',A2Z_ENABLE_LIVE:'true',IONOS_EMAIL:'mail@example.test',IONOS_PASSWORD:'fixture',
 }),{Imap,transport:()=>({})});
 const first=await mailbox.mailSearch({query:'"ancient project"'},1);
 assert.deepEqual(visited,['INBOX','Archive']);
 assert.deepEqual(first.mail.map(item=>item.id),['INBOX:20:88','Archive:20:9']);
 assert.equal(first.mail[0].needsBody,true);
 const second=await mailbox.mailSearch({query:'"ancient project"',positions:first.next},1);
 assert.deepEqual(second.mail.map(item=>item.id),['INBOX:20:2','Archive:20:6']);
 assert.deepEqual(second.next,[]);
});

test('Ask AI includes old mailbox excerpts even with no selected message',async ()=>{
 const {askEmail}=await import('../server/ask-ai.mjs');
 const old={id:'Archive:20:2',subject:'Hollister demo proposal',date:'2025-03-12T10:00:00Z',from:'gc@example.test',folder:'Archive'};
 const mailbox={
  async mailSearch({query}) {assert.match(query,/hollister/);return {mail:[old]};},
  async body(id,opts) {assert.equal(id,old.id);assert.equal(opts.includeImages,false);return {body:'Submittals due Friday.'};},
 };
 const {aiConfig,resetCooldowns}=await import('../server/ask-ai.mjs');
 resetCooldowns();
 const result=await askEmail(aiConfig({CLOUDFLARE_ACCOUNT_ID:'6'.repeat(32),CLOUDFLARE_API_TOKEN:'fixture'}),mailbox,{question:'Find the old Hollister proposal'},async (_url,{body})=>{
  const prompt=JSON.parse(JSON.parse(body).messages.at(-1).content);
  assert.deepEqual(prompt.mailboxMatches.excerpts,[{
   subject:old.subject,from:old.from,date:old.date,folder:old.folder,excerpt:'Submittals due Friday.',
  }]);
  return Response.json({choices:[{message:{content:'Friday.'}}]});
 });
 assert.equal(result.status,200);
});

test('Create New Lead validates the form and books through the Desk bridge once',async ()=>{
 const {bookManualLead,manualLeadFields}=await import('../server/bid-import.mjs');
 assert.match(manualLeadFields({companyName:'A',dueDate:'2026-12-20'}).error,/address/i);
 assert.match(manualLeadFields({address:'1 A St',dueDate:'2026-12-20'}).error,/company/i);
 assert.match(manualLeadFields({address:'1 A St',companyName:'A',dueDate:'12/20/2026'}).error,/due date/i);
 assert.match(manualLeadFields({address:'1 A St',companyName:'A',dueDate:'2026-12-20',phone:'123'}).error,/phone/i);
 assert.match(manualLeadFields({address:'1 A St',companyName:'A',dueDate:'2026-12-20',planhubLink:'javascript:alert(1)'}).error,/https/);
 const parsed=manualLeadFields({address:'1 A St',companyName:'A',dueDate:'2026-12-20',phone:'(714) 555-0102',temperature:'hot',email:'P@X.com'}).lead;
 assert.equal(parsed.phone,'+17145550102');assert.equal(parsed.temperature,'Hot');assert.equal(parsed.email,'p@x.com');

 const keys=new Map();
 const store={async setJSON(key,data,options){
  if (options?.onlyIfNew&&keys.has(key)) return {modified:false};
  keys.set(key,data);return {modified:true,etag:'e'};
 },async delete(key){keys.delete(key);}};
 const env={ESTIMATING_DESK_URL:'https://desk.example.test',ESTIMATING_DESK_IMPORT_SECRET:'x'.repeat(32),
  GHL_CONTACTS_PIT_TOKEN:'fixture',GHL_CONTACTS_LOCATION_ID:'loc',GHL_PROJECT_NAME_FIELD_ID:'project'};
 const posts=[];let status=200;
 const fetcher=async (url,options)=>{posts.push({url,options});return new Response(JSON.stringify({ok:status===200}),{status});};
 const input={address:'1 A St',companyName:'Alpha',dueDate:'2026-12-20',projectName:'Lib'};
 const first=await bookManualLead({email:'est@a2z.test',input,env,store,fetcher});
 assert.equal(first.status,202);
 assert.equal(posts[0].url,'https://desk.example.test/.netlify/functions/inbox-lead-booking');
 const sent=JSON.parse(posts[0].options.body);
 assert.match(sent.id,/^[a-f0-9]{64}$/);assert.equal(sent.requestedBy,'est@a2z.test');assert.equal(sent.address,'1 A St');
 assert.equal(posts[0].options.headers.Authorization,'Bearer '+'x'.repeat(32));
 assert.equal((await bookManualLead({email:'est@a2z.test',input,env,store,fetcher})).status,409);
 assert.equal(posts.length,1);
 status=403;
 const denied=await bookManualLead({email:'est@a2z.test',input:{...input,address:'2 B St'},env,store,fetcher});
 assert.equal(denied.status,403);
 status=200;
 assert.equal((await bookManualLead({email:'est@a2z.test',input:{...input,address:'2 B St'},env,store,fetcher})).status,202,'a denied attempt can be retried');
 assert.equal((await bookManualLead({email:'x@a2z.test',input,env:{},store,fetcher})).status,503);
});

test('Create New Lead asks the Estimating Desk for possible duplicates',async ()=>{
 const {findLeadDuplicates}=await import('../server/bid-import.mjs');
 const env={ESTIMATING_DESK_URL:'https://desk.example.test',ESTIMATING_DESK_IMPORT_SECRET:'x'.repeat(32),
  GHL_CONTACTS_PIT_TOKEN:'fixture',GHL_CONTACTS_LOCATION_ID:'loc'};
 const calls=[];let reply=()=>Response.json({matches:[{id:'opp-1',name:'9 Oak Avenue',company:'Oak Builders Inc',stage:'Proposal Sent',
  reason:'same_address_company',email:'leak@example.test'}],checked:41});
 const fetcher=async (url,options)=>{calls.push({url,options});return reply();};
 const found=await findLeadDuplicates({email:'est@a2z.test',input:{address:'9 Oak Ave',companyName:'Oak Builders',projectName:'',extra:'x'},env,fetcher});
 assert.equal(found.status,200);assert.equal(found.checked,41);
 assert.deepEqual([found.matches[0].id,found.matches[0].reason,found.matches[0].stage],['opp-1','same_address_company','Proposal Sent']);
 assert.equal(found.matches[0].email,undefined,'only panel fields pass through');
 assert.equal(calls[0].url,'https://desk.example.test/.netlify/functions/inbox-lead-duplicates');
 assert.equal(calls[0].options.headers.Authorization,'Bearer '+'x'.repeat(32));
 assert.deepEqual(JSON.parse(calls[0].options.body),{requestedBy:'est@a2z.test',locationId:'loc',address:'9 Oak Ave',companyName:'Oak Builders',projectName:''});
 assert.equal(calls.every(call=>!call.url.includes('leadconnectorhq')),true,'no direct GHL read');
 const checkedCalls=calls.length;
 assert.ok(checkedCalls>1,'search includes normalized address and company');
 assert.deepEqual((await findLeadDuplicates({email:'est@a2z.test',input:{companyName:'Oak'},env,fetcher})).matches,[]);
 assert.equal(calls.length,checkedCalls,'nothing to check without an address or project name');
 reply=()=>Response.json({error:'down'},{status:503});
 assert.equal((await findLeadDuplicates({email:'est@a2z.test',input:{address:'9 Oak Ave'},env,fetcher})).status,502,'a failed check is not "no duplicates"');
 reply=()=>Response.json({error:'no'},{status:403});
 assert.equal((await findLeadDuplicates({email:'est@a2z.test',input:{address:'9 Oak Ave'},env,fetcher})).status,403);
 assert.equal((await findLeadDuplicates({email:'est@a2z.test',input:{address:'9 Oak Ave'},env:{},fetcher})).status,503);
});

test('Create New Lead passes the duplicate confirmation to the Desk and can retry after a 409',async ()=>{
 const {bookManualLead}=await import('../server/bid-import.mjs');
 const keys=new Map();
 const store={async setJSON(key,data,options){
  if (options?.onlyIfNew&&keys.has(key)) return {modified:false};
  keys.set(key,data);return {modified:true,etag:'e'};
 },async delete(key){keys.delete(key);}};
 const env={ESTIMATING_DESK_URL:'https://desk.example.test',ESTIMATING_DESK_IMPORT_SECRET:'x'.repeat(32),
  GHL_CONTACTS_PIT_TOKEN:'fixture',GHL_CONTACTS_LOCATION_ID:'loc'};
 const sent=[];
 const fetcher=async (url,options)=>{
  const body=JSON.parse(options.body);sent.push(body);
  return body.allowDuplicate?Response.json({ok:true}):Response.json({error:'Already on the Desk.',reason:'possible_duplicate',matches:[{id:'opp-1',reason:'same_address_company'}]},{status:409});
 };
 const input={address:'9 Oak Ave',companyName:'Oak Builders',dueDate:'2026-12-11',projectName:'Garden Terrace'};
 const blocked=await bookManualLead({email:'est@a2z.test',input,env,store,fetcher});
 assert.deepEqual([blocked.status,blocked.reason,blocked.matches[0].id],[409,'possible_duplicate','opp-1']);
 assert.equal(sent[0].allowDuplicate,undefined);
 assert.equal(sent[0].dueDate,'2026-12-11','the form due date goes to the Desk');
 const confirmed=await bookManualLead({email:'est@a2z.test',input:{...input,allowDuplicate:true},env,store,fetcher});
 assert.equal(confirmed.status,202,'the reservation was freed, so the confirmed retry books');
 assert.equal(sent[1].allowDuplicate,true);
 assert.equal((await bookManualLead({email:'est@a2z.test',input:{...input,allowDuplicate:'yes'},env,store,fetcher})).status,409,'only a real true confirms');
});

test('manual lead preserves bidding GCs and chosen assignee, defaults missing assignment to signed-in requester',async()=>{
 const {manualLeadFields,bookManualLead,leadFormOptions}=await import('../server/bid-import.mjs');
 const env={ESTIMATING_DESK_URL:'https://desk.example.test',ESTIMATING_DESK_IMPORT_SECRET:'x'.repeat(32),GHL_CONTACTS_PIT_TOKEN:'fixture-only',GHL_CONTACTS_LOCATION_ID:'loc-1'};
 const input={address:'123 Example Ave',companyName:'Primary GC',projectName:'Synthetic',dueDate:'2026-12-20',multipleGcs:true,
  other_gcs:[{companyName:'Beta GC',contactId:'gc-beta',phone:'555-555-0123',email:'beta@example.test'}],assignedUserEmail:'other@example.test'};
 const sent=[];
 const store={async setJSON(){return {modified:true,etag:'v1'};},async delete(){}};
 const fetcher=async(url,options)=>{sent.push({url,body:JSON.parse(options.body)});return Response.json({ok:true});};
 assert.equal((await bookManualLead({email:'actor@example.test',input,env,store,fetcher})).status,202);
 assert.equal(sent[0].body.assignedUserEmail,'other@example.test');assert.equal(sent[0].body.requestedBy,'actor@example.test');
 assert.equal(sent[0].body.multipleGcs,true);assert.equal(sent[0].body.other_gcs[0].phone,'+15555550123');
 assert.equal((await bookManualLead({email:'actor@example.test',input:{...input,address:'124 Example Ave',assignedUserEmail:undefined},env,store,fetcher})).status,202);
 assert.equal(sent[1].body.assignedUserEmail,'actor@example.test');
 for (const change of [{multipleGcs:'true'},{multipleGcs:false},{other_gcs:new Array(21).fill(input.other_gcs[0])},
  {other_gcs:[{companyName:'Primary GC',phone:'5555550123'}]},
  {other_gcs:[{companyName:'Beta GC',phone:'invalid'}]},
  {other_gcs:[{companyName:'Beta GC',email:'beta@example.test'}]},
  {other_gcs:[{companyName:'Beta GC',contactId:'gc-beta',assignedUserId:'forged'}]},
  {assignedUserEmail:'not-an-email'}]) assert.ok(manualLeadFields({...input,...change}).error,JSON.stringify(change));
 const options=await leadFormOptions({email:'actor@example.test',env,fetcher:async(url,options)=>{
  assert.match(url,/inbox-lead-options$/);assert.equal(JSON.parse(options.body).requestedBy,'actor@example.test');
  return Response.json({users:[{email:'actor@example.test',name:'Actor'},{email:'other@example.test',name:'Other'}],self:{email:'actor@example.test',name:'Actor'}});
 }});
 assert.equal(options.status,200);assert.equal(options.self.email,'actor@example.test');assert.equal(options.users.length,2);
 assert.equal((await leadFormOptions({email:'actor@example.test',env,fetcher:async()=>new Response(null,{status:404})})).status,503);
});

test('Create New Lead links a GC to a parent opportunity through the Desk contract',async ()=>{
 const {bookManualLead,manualLeadFields}=await import('../server/bid-import.mjs');
 const keys=new Map();
 const store={async setJSON(key,data,options){
  if (options?.onlyIfNew&&keys.has(key)) return {modified:false};
  keys.set(key,data);return {modified:true,etag:'e'};
 },async delete(key){keys.delete(key);}};
 const env={ESTIMATING_DESK_URL:'https://desk.example.test',ESTIMATING_DESK_IMPORT_SECRET:'x'.repeat(32),GHL_CONTACTS_PIT_TOKEN:'fixture',GHL_CONTACTS_LOCATION_ID:'loc'};
 const sent=[];let mode='ok';
 const fetcher=async (url,options)=>{sent.push(JSON.parse(options.body));
  return mode==='409'?Response.json({error:'GC already on this job.',reason:'already_on_job'},{status:409}):Response.json({ok:true});};
 const input={companyName:'New GC',phone:'714-555-0111',multipleGcs:true,other_gcs:[],linkToOpportunityId:'opp-1'};
 assert.equal(manualLeadFields(input).lead.linkToOpportunityId,'opp-1','address and due date come from the parent');
 assert.match(manualLeadFields({...input,allowDuplicate:true}).error,/duplicate override/);
 assert.match(manualLeadFields({...input,multipleGcs:false}).error,/cannot be combined/);
 assert.match(manualLeadFields({...input,linkToOpportunityId:'../x y'}).error,/valid opportunity/);
 assert.match(manualLeadFields({companyName:'A',dueDate:'2026-12-20'}).error,/address/i,'unlinked rules unchanged');
 assert.equal((await bookManualLead({email:'est@a2z.test',input,env,store,fetcher})).status,202);
 assert.equal(sent[0].linkToOpportunityId,'opp-1');assert.equal('allowDuplicate' in sent[0],false);
 mode='409';
 const blocked=await bookManualLead({email:'est@a2z.test',input:{...input,companyName:'Other GC'},env,store,fetcher});
 assert.equal(blocked.status,409);assert.equal(blocked.error,'GC already on this job.');
});
