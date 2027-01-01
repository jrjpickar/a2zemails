import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {transformWithEsbuild} from 'vite';
const source=await readFile(new URL('../src/proposal-follow-ups.tsx',import.meta.url),'utf8');
const compiled=await transformWithEsbuild(source,'proposal-follow-ups.tsx',{jsx:'transform'});
const code='import React from '+JSON.stringify(import.meta.resolve('react'))+';\n'+compiled.code.replace(/from ["'](react|lucide-react|\.\/proposal-follow-up-templates\.mjs|\.\/follow-up-schedule\.mjs)["']/g,
 (_,specifier)=>'from '+JSON.stringify(specifier.startsWith('.')?new URL('../src/'+specifier.slice(2),import.meta.url).href:import.meta.resolve(specifier)));
const {ProposalFollowUpControls,ProposalTemplateAdmin,ProposalScheduleManager}=await import('data:text/javascript;base64,'+Buffer.from(code).toString('base64'));
const proposal={opportunityId:'job',gcEmail:'gc@example.test',projectName:'Main Street',firstName:'Sam',requestedBy:'alex@example.test'};
const request=async()=>({});
test('compose starts opt-out and saved opt-in shows review controls',()=>{
 const render=value=>renderToStaticMarkup(React.createElement(ProposalFollowUpControls,{proposal,value,onChange:()=>{},request}));
 assert.match(render(),/Schedule follow-ups/);assert.doesNotMatch(render(),/checked=""/);
 const html=render({enabled:true,steps:[{businessDays:3,time:'09:00',templateId:'first-follow-up',templateVersion:1,body:'Hello'}]});
 assert.match(html,/checked=""/);assert.match(html,/Review previews/);
 const unavailable=renderToStaticMarkup(React.createElement(ProposalFollowUpControls,{proposal,value:{enabled:true,steps:[]},onChange:()=>{},request,available:false}));
 assert.doesNotMatch(unavailable,/<input type="checkbox" checked="" disabled=""/);
});
test('admin and schedule dialogs expose loading and refresh controls',()=>{
 assert.match(renderToStaticMarkup(React.createElement(ProposalTemplateAdmin,{request})),/Loading templates/);
 const html=renderToStaticMarkup(React.createElement(ProposalScheduleManager,{request,onClose:()=>{}}));
 assert.match(html,/Proposal follow-up schedules/);assert.match(html,/Loading schedules/);
});
