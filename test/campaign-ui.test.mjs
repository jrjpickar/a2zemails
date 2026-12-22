import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import React,{act} from 'react';
import {JSDOM} from 'jsdom';
import {build} from 'vite';
import {isoToLocal,localToIso} from '../src/campaign-time.mjs';
import {leadPrompt} from '../src/lead-prompt.mjs';
import {detectMapping,fields} from '../server/campaigns/csv.mjs';
import {box,engine,fixture,manager,senior} from './campaign-fixture.mjs';

test('campaign times use the campaign timezone, also around clock changes',()=>{
 for (const [local,iso] of [['2026-01-05T08:00','2026-01-05T16:00:00.000Z'],['2026-07-06T08:00','2026-07-06T15:00:00.000Z'],['2026-03-08T08:00','2026-03-08T15:00:00.000Z'],['2026-11-01T08:00','2026-11-01T16:00:00.000Z']]) {
  assert.equal(localToIso(local,'America/Los_Angeles'),iso);
  assert.equal(isoToLocal(iso,'America/Los_Angeles'),local);
 }
 assert.equal(localToIso('','America/Los_Angeles'),null);
});

test('the lead finder prompt asks for exactly the columns the import detects',()=>{
 const header=leadPrompt.split('\n').find(line=>line.startsWith('email,')).split(',');
 assert.deepEqual(Object.keys(detectMapping(header)).sort(),[...fields].sort());
 for (const rule of [/Never guess an email/,/Do not take screenshots unless/,/CAPTCHA/,/permission: always leave blank/]) assert.match(leadPrompt,rule);
});

async function load(entry) {
 // React DOM checks for a browser while it loads, and Vite sets NODE_ENV to production. So it loads first, with a window.
 const dom=new JSDOM(''),saved={window:globalThis.window,document:globalThis.document};
 Object.assign(globalThis,{window:dom.window,document:dom.window.document});
 globalThis.navigator??=dom.window.navigator; // Node 20 has none
 await import('react-dom/client');
 Object.assign(globalThis,saved);
 const result=await build({configFile:false,logLevel:'silent',build:{write:false,minify:false,lib:{entry:fileURLToPath(new URL('../src/'+entry,import.meta.url)),formats:['es']},rollupOptions:{external:[/^react/]}}});
 const code=result[0].output[0].code.replace(/from ["'](react(?:\/jsx-runtime)?)["']/g,(_,name)=>'from '+JSON.stringify(import.meta.resolve(name)));
 return import('data:text/javascript;base64,'+Buffer.from(code).toString('base64'));
}
async function mount(component,props) {
 const dom=new JSDOM('<div id="root"></div>',{url:'https://inbox.a2z.example'}),saved={window:globalThis.window,document:globalThis.document};
 globalThis.window=dom.window;globalThis.document=dom.window.document;globalThis.IS_REACT_ACT_ENVIRONMENT=true;
 const {createRoot}=await import('react-dom/client'),root=createRoot(document.getElementById('root'));
 await act(async()=>root.render(React.createElement(component,props)));
 const text=()=>document.body.textContent;
 async function until(check,label) {for (let tries=0;tries<200;tries++) {if (check()) return;await act(()=>new Promise(resolve=>setTimeout(resolve,20)));}assert.fail('Never saw: '+label+'\n'+text().slice(0,900));}
 const button=label=>[...document.querySelectorAll('button')].find(item=>item.textContent.trim()===label);
 return {dom,text,until,button,
  async click(label) {await until(()=>button(label)&&!button(label).disabled,label);await act(async()=>button(label).click());},
  async tick(words) {const input=[...document.querySelectorAll('label')].find(item=>item.textContent.includes(words)).querySelector('input');await act(async()=>input.click());},
  async type(input,value) {await act(async()=>{Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype,'value').set.call(input,value);input.dispatchEvent(new dom.window.Event('input',{bubbles:true}));});},
  async close() {await act(async()=>root.unmount());dom.window.close();Object.assign(globalThis,saved);}};
}

test('a person can upload, review, confirm and launch from the Campaigns tab',{skip:!engine,timeout:120000},async()=>{
 const app=await fixture();await app.enable();await app.template('Retail');
 const {CampaignsView}=await load('campaigns.tsx');
 const page=await mount(CampaignsView,{request:(op,input)=>app.ok(senior,op,input),account:senior,onOpenReply(){}});
 try {
  await page.until(()=>/No campaigns yet/.test(page.text()),'empty list');
  await page.click('Create Campaign');
  await page.type(document.querySelector('.campaign-builder input'),'January list');
  await page.click('Next: recipients');
  await page.until(()=>document.querySelector('input[type=file]'),'file field');
  const file=document.querySelector('input[type=file]'),csv=app.csv(['a@gc.example','a@gc.example','b@gc.example']);
  Object.defineProperty(file,'files',{value:[{name:'list.csv',size:csv.length,text:async()=>csv}]});
  await act(async()=>file.dispatchEvent(new page.dom.window.Event('change',{bubbles:true})));
  await page.click('Check and import');
  await page.until(()=>/2 recipients in this campaign/.test(page.text()),'import result');
  await page.click('Next: message');await page.until(()=>document.querySelector('.campaign-template input'),'templates');
  await page.tick('Retail');await page.click('Next: schedule');await page.click('Next: review');
  await page.until(()=>/Email 2 people/.test(page.text()),'review');
  assert.equal(page.button('Launch campaign').disabled,true,'no launch without eligibility');
  await page.type([...document.querySelectorAll('input')].find(item=>item.placeholder.startsWith('Example: Business')),'Own bid history');
  await page.tick('I confirm these recipients');await page.click('Confirm eligibility');
  await page.until(()=>/Confirmed by/.test(page.text()),'confirmation');
  await page.tick('I reviewed the message');await page.click('Launch campaign');
  await page.until(()=>/Back to campaigns/.test(page.text())&&/Running/.test(page.text()),'running campaign');
  assert.match(page.text(),/Not availableReplies/);
 } finally {await page.close();}
 // The page is closed. The worker still sends.
 await app.work();app.state.clock.now+=6*60000;await app.work();
 assert.deepEqual(app.state.sent.map(message=>message.to),['a@gc.example','b@gc.example']);
});

test('a manager without admin rights sees who has to confirm, and no admin template controls',{skip:!engine,timeout:120000},async()=>{
 const app=await fixture();await app.enable();await app.draft({actor:manager});
 const {CampaignsView}=await load('campaigns.tsx');
 const page=await mount(CampaignsView,{request:(op,input)=>app.ok(manager,op,input),account:manager,onOpenReply(){}});
 try {
  await page.until(()=>/January intro/.test(page.text()),'draft');
  await act(async()=>document.querySelector('.campaign-row').click());
  await page.until(()=>page.button('5. Review')&&!page.button('5. Review').disabled,'review step');
  await page.click('5. Review');
  await page.until(()=>/An administrator must open this draft/.test(page.text()),'admin note');
  assert.equal(page.button('Confirm eligibility'),undefined);
  await page.click('Templates');await page.until(()=>/Demolition for/.test(page.text()),'templates');
  assert.equal(page.button('Edit'),undefined);
 } finally {await page.close();}
});

test('the admin tab turns a mailbox on and off and protects primary mailboxes',{skip:!engine,timeout:120000},async()=>{
 const app=await fixture();
 const {CampaignAdmin}=await load('campaign-admin.tsx');
 const page=await mount(CampaignAdmin,{request:(_path,{op,...input})=>app.ok(senior,op,input)});
 const open=async email=>{await act(async()=>[...document.querySelectorAll('.campaign-row')].find(item=>item.textContent.includes(email)).click());};
 try {
  await page.until(()=>/No mailbox may send campaigns/.test(page.text()),'all off');
  await open(box);await page.type(document.querySelector('.campaign-box input'),'Alex Rivera');
  await page.click('Turn on campaign sending');
  await page.until(()=>/sending is on for 1 mailbox/.test(page.text()),'on');
  await page.click('Turn off now');await page.until(()=>/No mailbox may send campaigns/.test(page.text()),'off');
  await open(box);await open(senior);await page.type(document.querySelector('.campaign-box input'),'Boss');
  assert.equal(page.button('Turn on campaign sending').disabled,true,'needs the address typed');
  assert.match(page.text(),/primary business mailbox/);
 } finally {await page.close();}
});
