import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import React,{act} from 'react';
import {JSDOM} from 'jsdom';
import {transformWithEsbuild} from 'vite';
const source=await readFile(new URL('../src/new-lead-form.tsx',import.meta.url),'utf8');
const transformed=await transformWithEsbuild(source,'new-lead-form.tsx',{jsx:'automatic'});
const code=transformed.code.replace(/from ["'](react(?:\/jsx-runtime)?)["']/g,(_,specifier)=>'from '+JSON.stringify(import.meta.resolve(specifier)));
const {NewLeadDialog}=await import('data:text/javascript;base64,'+Buffer.from(code).toString('base64'));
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
