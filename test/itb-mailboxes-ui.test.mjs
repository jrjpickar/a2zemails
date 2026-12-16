import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {renderToStaticMarkup} from 'react-dom/server';
import {JSDOM} from 'jsdom';
import {transformWithEsbuild} from 'vite';
const source=await readFile(new URL('../src/itb-mailboxes.tsx',import.meta.url),'utf8');
const compiled=await transformWithEsbuild(source,'itb-mailboxes.tsx',{jsx:'transform'});
const code=compiled.code.replace(/from ["']react["']/g,'from '+JSON.stringify(import.meta.resolve('react')));
const {useItbMailboxes,ItbMailboxLabel}=await import('data:text/javascript;base64,'+Buffer.from(code).toString('base64'));

test('ITB label renders positive rep names and addresses only',()=>{
 assert.equal(renderToStaticMarkup(React.createElement(ItbMailboxLabel,{mailboxes:[]})),'');
 const html=renderToStaticMarkup(React.createElement(ItbMailboxLabel,{mailboxes:[{name:'Alex',email:'alex@example.test'},{name:'Sam',email:'sam@example.test'}]}));
 assert.match(html,/Also in Alex and Sam’s email/);
 assert.match(html,/title="alex@example.test, sam@example.test"/);
});

test('ITB hook batches at 60, avoids repeat loads and blocks stale responses across mailbox/actor changes',async()=>{
 const dom=new JSDOM('<div id="root"></div>');
 const previous={window:globalThis.window,document:globalThis.document,act:globalThis.IS_REACT_ACT_ENVIRONMENT};
 globalThis.window=dom.window;globalThis.document=dom.window.document;globalThis.IS_REACT_ACT_ENVIRONMENT=true;
 const root=createRoot(document.getElementById('root')),calls=[];
 const load=(ids,signal)=>new Promise(resolve=>calls.push({ids,signal,resolve}));
 function Harness(props){const matches=useItbMailboxes({...props,load});return React.createElement('pre',null,JSON.stringify(matches));}
 const render=props=>act(async()=>{root.render(React.createElement(Harness,props));});
 try {
  const props={enabled:true,contextKey:'admin|mailboxA',ids:Array.from({length:65},(_,index)=>'id'+index)};
  await render(props);
  assert.equal(calls.length,1);assert.equal(calls[0].ids.length,60);
  await render({...props,ids:[...props.ids]});assert.equal(calls.length,1);
  await render({...props,contextKey:'admin|mailboxB'});
  assert.equal(calls[0].signal.aborted,true);
  await act(async()=>calls[0].resolve({available:true,matches:{id0:[{name:'STALE',email:'stale@example.test'}]}}));
  assert.equal(document.querySelector('pre').textContent,'{}');
  await act(async()=>calls[1].resolve({available:true,matches:{id0:[{name:'Alex',email:'alex@example.test'}]}}));
  assert.match(document.querySelector('pre').textContent,/Alex/);
  await render({...props,contextKey:'anotherAdmin|mailboxB'});
  assert.equal(document.querySelector('pre').textContent,'{}');
  await render({...props,enabled:false});
  assert.equal(calls[2].signal.aborted,true);
  assert.equal(document.querySelector('pre').textContent,'{}');
 } finally {
  await act(async()=>root.unmount());dom.window.close();
  globalThis.window=previous.window;globalThis.document=previous.document;globalThis.IS_REACT_ACT_ENVIRONMENT=previous.act;
 }
});
