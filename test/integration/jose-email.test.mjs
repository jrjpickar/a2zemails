// Real Jose code against the real Inbox MCP server. Set A2Z_OPERATIONS_DIR to an a2zmcpv1 checkout.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import {createEmailMcp} from '../../netlify/functions/email-mcp.mjs';

const dir=process.env.A2Z_OPERATIONS_DIR;
test('Jose searches email and starts a scan through the real Inbox MCP server',{skip:!dir&&'Set A2Z_OPERATIONS_DIR'},async()=>{
 const {routeTurn}=await import(pathToFileURL(resolve(dir,'netlify/functions/lib/jose-router.mjs')).href);
 const email='jesse@a2z.example',read='r'.repeat(40),write='w'.repeat(40);
 const rows=[{id:'INBOX:7:10',uid:10,folder:'Inbox',subject:'Bristol permit',from:'bob@lacy.example',fromName:'Bob Lacy',to:email,cc:'',date:'2026-12-22T18:00:00Z',preview:'The permit is ready for pickup.',category:'General',flags:[],refs:[],attachments:[]}];
 const {createIntel}=await import('../../server/intel/service.mjs');
 let scans=0;
 const inbox=createEmailMcp({A2Z_MODE:'live',MCP_API_KEY:read,MCP_WRITE_API_KEY:write,MCP_READ_ONLY:'false',HERMES_WORKER_TOKEN:'h'.repeat(40),BID_DRY_RUN_TOKEN:'b'.repeat(40),URL:'https://inbox.example'},{
  mailbox:async()=>({email,password:'x'}),makeMailbox:()=>({}),preferences:()=>({}),admin:{record:async()=>{}},
  contextFor:options=>({...options,llm:null,intel:async()=>createIntel(rows,{ownEmail:email}),fetcher:async()=>{scans++;return new Response(null,{status:202});}}),
 });
 const deps={env:{EMAIL_MCP_API_KEY:read,EMAIL_MCP_WRITE_API_KEY:write,EMAIL_MCP_URL:'https://inbox.example/mcp'},fetchImpl:(url,init)=>inbox(new Request(url,{...init,redirect:'follow'})),
  now:Date.parse('2026-12-23T20:00:00Z'),access:{admin:true,mailbox:true},session:{},mailbox:async()=>email,user:'u'};
 assert.match((await routeTurn('did we get an email from Bob Lacy about the permit?',deps)).answer,/Bristol permit.*ready for pickup/);
 assert.match((await routeTurn('any emails from Turner?',deps)).answer,/found no email from Turner|found no email/);
 assert.match((await routeTurn('run a bid scan',deps)).answer,/started a new bid scan/);
 assert.equal(scans,1);
 const tools=await (await inbox(new Request('https://inbox.example/mcp',{method:'POST',headers:{Authorization:'Bearer '+read},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})}))).json();
 const names=tools.result.tools.map(tool=>tool.name);
 assert.ok(names.includes('bid_scan_status')&&names.includes('bid_scan_leads'));
 assert.equal(names.includes('bid_scan_start'),false,'the read key cannot start a scan');
});
