import test from 'node:test';
import assert from 'node:assert/strict';
import {duplicateQueries,mergeDuplicateMatches} from '../server/duplicate-queries.mjs';
import {findLeadDuplicates} from '../server/bid-import.mjs';

const env={ESTIMATING_DESK_URL:'https://desk.example.test',ESTIMATING_DESK_IMPORT_SECRET:'x'.repeat(32),GHL_CONTACTS_PIT_TOKEN:'fixture',GHL_CONTACTS_LOCATION_ID:'loc'};
test('duplicate probes cover abbreviations, legal suffixes, units and project prefixes with bounded calls',()=>{
 const original={address:'1144 W. Grove Ave., Suite 200, Orange, CA 92865',companyName:'Menemsha Solutions, Inc.',projectName:'Fwd: ITB: Amazon Quick Commerce'};
 const probes=duplicateQueries(original);
 assert.deepEqual(probes[0].query,original);
 assert.deepEqual(probes[1].query,{address:'1144 west Grove avenue Suite 200 Orange CA 92865',companyName:'Menemsha Solutions',projectName:'Amazon Quick Commerce'});
 assert.equal(probes[2].query.address,'1144 west Grove avenue');
 assert.equal(probes[2].broader,true);
 assert.deepEqual(probes[3].query,{address:'',companyName:'',projectName:'Amazon Quick Commerce'});
 assert.equal(duplicateQueries({address:'9 Oak Street',companyName:'Oak',projectName:''}).length,1,'identical probes run once');
 assert.ok(probes.length<=4);
 const unpunctuated=duplicateQueries({address:'1144 W Grove Ave Orange CA 92865',companyName:'Oak',projectName:''});
 assert.equal(unpunctuated[2].query.address,'1144 west Grove avenue');
});
test('merged duplicate results keep strongest reasons and distinguish buildings from exact unit matches',()=>{
 const results=mergeDuplicateMatches([
  {broader:false,matches:[{id:'1',source:'ghl',reason:'same_address_company',name:'Exact'}]},
  {broader:true,matches:[{id:'1',source:'ghl',reason:'same_address_company'},{id:'2',source:'ghl',reason:'same_address_company',name:'Other suite'},{id:'3',reason:'same_project_name'}]},
 ]);
 assert.equal(results.length,3);
 assert.equal(results[0].name,'Exact');
 assert.equal(results[1].reason,'same_building');
 assert.equal(results[2].reason,'same_project_name');
});
test('a similar name ranks last and never hides a stronger reason for the same job',()=>{
 const results=mergeDuplicateMatches([
  {broader:false,matches:[{id:'1',source:'opportunity',reason:'similar_name'},{id:'2',source:'opportunity',reason:'similar_name'}]},
  {broader:true,matches:[{id:'2',source:'opportunity',reason:'same_project_name'}]},
 ]);
 assert.deepEqual(results.map(row=>[row.id,row.reason]),[['2','same_project_name'],['1','similar_name']]);
});
test('broader Desk probes find additional projects, tolerate partial failures and never bypass denial',async()=>{
 let calls=0;
 const input={address:'9 Oak Ave, Suite 2, Orange CA',companyName:'Oak Builders Inc',projectName:'ITB: Garden'};
 const fetcher=async(url,options)=>{
  assert.equal(new URL(url).hostname,'desk.example.test');
  calls++;
  const query=JSON.parse(options.body);
  if (query.address==='9 Oak avenue') return Response.json({matches:[{id:'other-unit',reason:'same_address_company'}],checked:55});
  if (!query.address) return Response.json({error:'down'},{status:503});
  return Response.json({matches:[],checked:55});
 };
 const found=await findLeadDuplicates({email:'est@a2z.test',input,env,fetcher});
 assert.equal(calls,4);assert.equal(found.partial,true);assert.equal(found.checked,55);
 assert.equal(found.matches[0].reason,'same_building');
 calls=0;
 const denied=await findLeadDuplicates({email:'est@a2z.test',input,env,fetcher:async()=>{calls++;return Response.json({error:'no'},{status:403});}});
 assert.equal(denied.status,403);assert.equal(calls,1,'denial prevents broader probes');
 const failed=await findLeadDuplicates({email:'est@a2z.test',input,env,fetcher:async()=>{throw new Error('offline');}});
 assert.equal(failed.status,502,'a failed primary check is never clean');
});
test('the sender goes to the Desk once, only when the reader sends it',async()=>{
 const bodies=[];
 const fetcher=async(url,options)=>{bodies.push(JSON.parse(options.body));return Response.json({matches:bodies.length===1?[{id:'n1',source:'opportunity',reason:'same_contact',pipelineStage:'Proposal Sent'}]:[],checked:9});};
 const found=await findLeadDuplicates({email:'est@a2z.test',input:{projectName:'Re: Northridge RFI',contactEmail:'June@GC.test'},env,fetcher});
 assert.deepEqual([found.matches[0].reason,found.matches[0].pipelineStage],['same_contact','Proposal Sent']);
 assert.deepEqual(bodies.map(body=>body.contactEmail),['june@gc.test',...bodies.slice(1).map(()=>undefined)]);
 bodies.length=0;
 await findLeadDuplicates({email:'est@a2z.test',input:{projectName:'Northridge RFI'},env,fetcher});
 assert.ok(bodies.every(body=>!('contactEmail' in body)));
});
