import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import React,{act} from 'react';
import {JSDOM} from 'jsdom';
import {transformWithEsbuild} from 'vite';
const source=await readFile(new URL('../src/new-lead-form.tsx',import.meta.url),'utf8');
const transformed=await transformWithEsbuild(source,'new-lead-form.tsx',{jsx:'automatic'});
const code=transformed.code.replace(/from ["'](react(?:\/jsx-runtime)?)["']/g,(_,specifier)=>'from '+JSON.stringify(import.meta.resolve(specifier)));
const {NewLeadDialog,addFileLink}=await import('data:text/javascript;base64,'+Buffer.from(code).toString('base64'));
const self={email:'signed-in@example.test',name:'Signed In Rep'},other={email:'other@example.test',name:'Other Rep'};
const initial={companyName:'Primary GC',address:'123 Example Ave',dueDate:'2026-12-20',projectName:'Synthetic Project'};
async function setup(overrides={}) {
 const dom=new JSDOM('<div id="root"></div>',{url:'https://example.test'});
 const saved={window:globalThis.window,document:globalThis.document,act:globalThis.IS_REACT_ACT_ENVIRONMENT};
 globalThis.window=dom.window;globalThis.document=dom.window.document;globalThis.IS_REACT_ACT_ENVIRONMENT=true;
 dom.window.HTMLDialogElement.prototype.show=function(){this.open=true;};
 dom.window.HTMLDialogElement.prototype.close=function(){this.open=false;this.dispatchEvent(new dom.window.Event('close'));};
 const {createRoot}=await import('react-dom/client');
 const root=createRoot(document.getElementById('root')),posts=[];
 const props={initial,signedInUser:self,loadOptions:async()=>({users:[self,other],self}),findDuplicates:async()=>({matches:[],checked:0}),
  onSubmit:async input=>{posts.push(input);},onClose(){},...overrides};
 await act(async()=>{root.render(React.createElement(NewLeadDialog,props));});
 const input=async(node,value)=>act(async()=>{
  const prototype=node.tagName==='SELECT'?dom.window.HTMLSelectElement.prototype:dom.window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype,'value').set.call(node,value);
  node.dispatchEvent(new dom.window.Event(node.tagName==='SELECT'?'change':'input',{bubbles:true}));
 });
 const click=async node=>act(async()=>{assert.ok(node);node.click();});
 return {dom,posts,input,click,button:label=>[...document.querySelectorAll('button')].find(button=>button.textContent.trim()===label),
  async close(){await act(async()=>root.unmount());dom.window.close();globalThis.window=saved.window;globalThis.document=saved.document;globalThis.IS_REACT_ACT_ENVIRONMENT=saved.act;}};
}

test('lead form defaults to signed-in user, selects another user and sends multiple GC dropdown choices',async()=>{
 const gc={id:'gc-beta',name:'Beta Contact',firstName:'Beta',lastName:'Contact',email:'beta@example.test',phone:'+15555550123',companyName:'Beta GC',address:'',temperature:'Warm'};
 const app=await setup({lookupContacts:async()=>[gc,{...gc,id:'primary',companyName:'Primary GC'}]});
 try {
  const assigned=document.querySelector('select');assert.equal(assigned.value,self.email);
  await app.input(assigned,other.email);
  await app.click([...document.querySelectorAll('label')].find(label=>label.textContent.includes('Multiple GCs bidding')).querySelector('input'));
  const label=[...document.querySelectorAll('label')].find(label=>label.textContent==='Find an additional GC');
  assert.ok(label);await app.input(document.getElementById(label.htmlFor),'Beta');
  await act(async()=>{await new Promise(resolve=>setTimeout(resolve,280));});
  const options=[...document.querySelectorAll('[role="option"]')];assert.equal(options.length,1,'primary company is excluded');
  await app.click(options[0]);
  assert.match(document.querySelector('fieldset').textContent,/Beta GC/);
  await app.click(app.button('Send to Estimating Desk'));
  assert.equal(app.posts.length,1);assert.equal(app.posts[0].assignedUserEmail,other.email);
  assert.equal(app.posts[0].multipleGcs,true);assert.equal(app.posts[0].other_gcs[0].contactId,'gc-beta');
  assert.equal(app.posts[0].companyName,'Primary GC');
 } finally {await app.close();}
});

test('manual additional GC is explicit, and unchecking multiple GCs does not send hidden selections',async()=>{
 const app=await setup();
 try {
  const checkbox=[...document.querySelectorAll('label')].find(label=>label.textContent.includes('Multiple GCs bidding')).querySelector('input');
  await app.click(checkbox);await app.click(app.button('Add a GC manually'));
  assert.equal(app.button('Send to Estimating Desk').disabled,true,'pending manual GC cannot be silently dropped');
  const inputs=document.querySelectorAll('fieldset input');
  await app.input(inputs[0],'Manual GC');await app.input(inputs[1],'555-555-0124');
  await app.click(app.button('Add GC'));assert.match(document.querySelector('fieldset').textContent,/Manual GC/);
  await app.click(checkbox);await app.click(app.button('Send to Estimating Desk'));
  assert.equal(app.posts[0].assignedUserEmail,self.email);assert.equal(app.posts[0].multipleGcs,false);assert.deepEqual(app.posts[0].other_gcs,[]);
 } finally {await app.close();}
});

test('lead form blocks sending when Desk user options fail and enables a successful retry',async()=>{
 let attempts=0;
 const app=await setup({loadOptions:async()=>{if(++attempts===1)throw new Error('unavailable');return {users:[self,other],self};}});
 try {
  assert.equal(app.button('Send to Estimating Desk').disabled,true);
  assert.match(document.querySelector('[role="alert"]').textContent,/options could not load/);
  await app.click(app.button('Retry'));assert.equal(app.button('Send to Estimating Desk').disabled,false);
 } finally {await app.close();}
});

const parent={id:'opp-1',source:'desk',name:'Synthetic Plaza',projectName:'Synthetic Project',address:'123 Example Ave',company:'Parent GC',contact:'Pat Parent 714-555-0100',stage:'New Lead',status:'open',reason:'same_address'};
const dupes=matches=>async()=>({matches,checked:5});
const settle=async()=>act(async()=>{await new Promise(resolve=>setTimeout(resolve,650));});

test('Add as another GC shows only on open matches',async()=>{
 const app=await setup({findDuplicates:dupes([parent,{...parent,id:'opp-2',name:'Lost Job',status:'lost'},{...parent,id:'opp-3',name:'Closed Job',status:'closed'},{...parent,id:'',name:'No Id'}])});
 try {
  await settle();
  const buttons=[...document.querySelectorAll('button')].filter(b=>b.textContent==='Add as another GC');
  assert.equal(buttons.length,1);assert.match(buttons[0].getAttribute('aria-label'),/Synthetic Plaza/);
 } finally {await app.close();}
});

test('Add as another GC switches mode, locks Multiple GCs and sends linkToOpportunityId without allowDuplicate',async()=>{
 const app=await setup({findDuplicates:dupes([parent])});
 try {
  await settle();await app.click(app.button('Add as another GC'));
  assert.match(document.querySelector('.new-lead-dupes').textContent,/Add GC to Synthetic Plaza/);
  assert.match(document.querySelector('.new-lead-dupes').textContent,/come from this opportunity/);
  const multiple=[...document.querySelectorAll('label')].find(label=>label.textContent.includes('Multiple GCs bidding')).querySelector('input');
  assert.equal(multiple.checked,true);assert.equal(multiple.disabled,true);
  assert.equal(document.querySelector('fieldset'),null);
  const names=[...document.querySelectorAll('label span')].map(span=>span.textContent);
  assert.ok(!names.some(name=>/Job address|Bid due date|Project name|Assigned user/.test(name)),'parent fields are not editable');
  const company=[...document.querySelectorAll('label')].find(label=>label.textContent.startsWith('Company name')).querySelector('input');
  await app.input(company,'New GC');
  await app.click(app.button('Add as another GC'));
  assert.equal(app.posts.length,1);const sent=app.posts[0];
  assert.equal(sent.linkToOpportunityId,'opp-1');assert.equal(sent.companyName,'New GC');
  assert.equal(sent.multipleGcs,true);assert.deepEqual(sent.other_gcs,[]);
  assert.equal('allowDuplicate' in sent,false);
  assert.match(document.querySelector('[role="status"]').textContent,/Added as another GC on Synthetic Plaza/);
  assert.doesNotMatch(document.body.textContent,/proposal/i);
 } finally {await app.close();}
});

test('Add as another GC blocks a GC already on the parent by company or phone',async()=>{
 const app=await setup({findDuplicates:dupes([parent])});
 try {
  await settle();await app.click(app.button('Add as another GC'));
  const field=name=>[...document.querySelectorAll('label')].find(label=>label.textContent.startsWith(name)).querySelector('input');
  await app.input(field('Company name'),'  parent gc ');
  await app.click(app.button('Add as another GC'));
  assert.equal(app.posts.length,0);assert.match(document.querySelector('[role="alert"]').textContent,/already on Synthetic Plaza/);
  await app.input(field('Company name'),'Other GC');await app.input(field('Phone'),'(714) 555-0100');
  await app.click(app.button('Add as another GC'));
  assert.equal(app.posts.length,0);assert.match(document.querySelector('[role="alert"]').textContent,/already on/);
 } finally {await app.close();}
});

test('Add as another GC shows the Desk error text on 409 and stays in link mode',async()=>{
 const app=await setup({findDuplicates:dupes([parent]),
  onSubmit:async()=>{throw Object.assign(new Error('Desk: this GC is already bidding on the job.'),{reason:'possible_duplicate'});}});
 try {
  await settle();await app.click(app.button('Add as another GC'));
  const company=[...document.querySelectorAll('label')].find(label=>label.textContent.startsWith('Company name')).querySelector('input');
  await app.input(company,'New GC');await app.click(app.button('Add as another GC'));
  assert.equal(document.querySelector('[role="alert"]').textContent,'Desk: this GC is already bidding on the job.');
  assert.ok(app.button('Add as another GC'),'still in link mode');
  assert.equal(document.body.textContent.includes('not a duplicate of an opportunity'),false,'no override prompt');
 } finally {await app.close();}
});

test('create-anyway path is unchanged when a duplicate exists',async()=>{
 const exact={...parent,reason:'same_address_company'};
 const app=await setup({findDuplicates:dupes([exact])});
 try {
  await settle();
  assert.equal(app.button('Send to Estimating Desk').disabled,true);
  const confirm=[...document.querySelectorAll('label')].find(label=>label.textContent.includes('not a duplicate')).querySelector('input');
  await app.click(confirm);await app.click(app.button('Send to Estimating Desk'));
  assert.equal(app.posts[0].allowDuplicate,true);assert.equal('linkToOpportunityId' in app.posts[0],false);
  assert.equal(app.posts[0].address,'123 Example Ave');
 } finally {await app.close();}
});

const link=char=>'https://inbox.example/.netlify/functions/ionos?action=lead-file&id='+char.repeat(43);
test('lead form offers download links for PDF and ZIP files and sends them to the Desk',async()=>{
 const urls={2:link('a'),3:link('b')};let fail=true;
 const app=await setup({files:[{part:'2',name:'Plans.pdf'},{part:'3',name:'Specs.zip'},{part:'4',name:'photo.jpg'}],
  createFileLink:async file=>{if (file.part==='3'&&fail) {fail=false;throw new Error('Storage is down.');}return urls[file.part];}});
 try {
  const buttons=()=>[...document.querySelectorAll('.new-lead-files button')];
  assert.equal(buttons().length,2,'images are not offered');
  await app.click(buttons()[0]);
  assert.match(document.querySelector('.new-lead-files').textContent,/Added to PlanHub link/);
  await app.click(buttons()[0]);
  assert.match(document.querySelector('.new-lead-files [role="alert"]').textContent,/Storage is down/);
  await app.click(app.button('Try again'));
  await app.click(app.button('Send to Estimating Desk'));
  assert.equal(app.posts[0].planhubLink,link('a')+','+'b'.repeat(43),'two files share one link');
 } finally {await app.close();}
});

test('a download link never replaces a link the user already has',()=>{
 const planhubLink='https://app.planhub.com/p/1';
 assert.deepEqual(addFileLink({planhubLink},link('a')),{values:{planhubLink,photosLink:link('a')},field:'Photos link'});
 assert.equal(addFileLink({planhubLink,photosLink:'https://box.com/x'},link('a')),null);
 assert.equal(addFileLink({planhubLink:link('a')},link('a')).values.planhubLink,link('a'));
});

test('fields are grouped under headings, and a send error shows next to the Send button',async()=>{
 const app=await setup({onSubmit:async()=>{throw new Error('Booking was not confirmed.');}});
 try {
  const groups=[...document.querySelectorAll('section')].map(section=>[document.getElementById(section.getAttribute('aria-labelledby')).textContent,
   [...section.querySelectorAll('.new-lead-grid label>span')].map(span=>span.textContent)]);
  assert.deepEqual(groups,[['Job',['Project name','Job address *','Bid due date *','Assigned user *']],
   ['Company and contact',['Company name *','First name','Last name','Email','Phone','Contact type','Temperature']],
   ['Links and files',['PlanHub link','Photos link']]]);
  await app.click(app.button('Send to Estimating Desk'));
  const actions=app.button('Send to Estimating Desk').parentElement;
  assert.equal(actions.querySelector('[role="alert"]').textContent,'Booking was not confirmed.');
 } finally {await app.close();}
});
