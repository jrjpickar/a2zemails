import assert from 'node:assert/strict';
import test from 'node:test';
import {deskLeadFields,deskLeadUrl,leadDueDate} from '../src/desk-lead.mjs';

test('email opens the Desk with editable lead fields in its fragment', () => {
 const message={folder:'Inbox',name:'Pat Lee',from:'pat@example.com',subject:'Re: Library',temperature:'cold'};
 const body='Project address: 42 Main St\nBid due: 12/18/2026\n(714) 555-0102\nhttps://app.planhub.com/project/73';
 const url=new URL(deskLeadUrl(message,body));
 assert.equal(url.search,'');
 const fields=JSON.parse(new URLSearchParams(url.hash.slice(1)).get('newLead'));
 assert.deepEqual(fields,{firstName:'Pat',lastName:'Lee',email:'pat@example.com',phone:'+17145550102',
  projectName:'Library',address:'42 Main St',dueDate:'2026-12-18',temperature:'cold',planhubLink:'https://app.planhub.com/project/73'});
});

test('Create New Lead pre-fills the bid due date from common email formats', () => {
 const cases={
  'Due: 12/11/2026 12:00 PM PST':'2026-12-11',
  '  Bid Due Date: Thursday, December 11, 2026':'2026-12-11',
  'Bids are due on 12/11/26':'2026-12-11',
  'Due date - 2026-12-11':'2026-12-11',
  'Proposals due by Dec. 11, 2026 at 2pm':'2026-12-11',
  '• Deadline: Sept 4, 2026':'2026-09-04',
  'Due: on receipt':'',
  'Due: 2/30/2026':'',
  'Due: Decimal 11, 2026':'',
  'Payment due 12/11/2026':'',
 };
 for (const [text,expected] of Object.entries(cases)) assert.equal(leadDueDate(text),expected,text);
 const message={folder:'Inbox',name:'Pat Lee',from:'pat@example.com',subject:'ITB'};
 assert.equal(deskLeadFields(message,'Garden Terrace\nDue: 12/11/2026 12:00 PM PST').dueDate,'2026-12-11');
 assert.equal(deskLeadFields({...message,due:'2026-12-20'},'Due: 12/11/2026').dueDate,'2026-12-20','the reader deadline wins');
 assert.equal(deskLeadFields({...message,due:'not a date'},'').dueDate,undefined);
});
