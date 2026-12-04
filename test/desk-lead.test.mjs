import assert from 'node:assert/strict';
import test from 'node:test';
import {deskLeadUrl} from '../src/desk-lead.mjs';

test('email opens the Desk with editable lead fields in its fragment', () => {
 const message={folder:'Inbox',name:'Pat Lee',from:'pat@example.com',subject:'Re: Library',temperature:'cold'};
 const body='Project address: 42 Main St\nBid due: 12/18/2026\n(714) 555-0102\nhttps://app.planhub.com/project/73';
 const url=new URL(deskLeadUrl(message,body));
 assert.equal(url.search,'');
 const fields=JSON.parse(new URLSearchParams(url.hash.slice(1)).get('newLead'));
 assert.deepEqual(fields,{firstName:'Pat',lastName:'Lee',email:'pat@example.com',phone:'+17145550102',
  projectName:'Library',address:'42 Main St',dueDate:'2026-12-18',temperature:'cold',planhubLink:'https://app.planhub.com/project/73'});
});
