import assert from 'node:assert/strict';
import test from 'node:test';
import {deskLeadFields,deskLeadUrl,deskOpportunityQuery,leadDueDate} from '../src/desk-lead.mjs';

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

test('the opportunity lookup reads the job from the subject and from Desk proposal emails',()=>{
 const mail=(subject,extra={})=>({folder:'Inbox',name:'Pat Sample',from:'pat@example.test',to:'est@a2z.test',subject,body:'',company:'',category:'General',...extra});
 const address=(subject,body='')=>deskOpportunityQuery(mail(subject),body)?.address;
 assert.equal(address('Re: Proposal - 123 Sample St, Testville'),'123 Sample St');
 assert.equal(address('Fwd: 2026 bid 1144 W. Grove Ave., Suite 200'),'1144 W. Grove Ave., Suite 200');
 assert.equal(address('Demo at 77 5th Street #4B'),'77 5th Street #4B');
 assert.equal(address('Anything','Site address: 9 Oak Road, Testville'),'9 Oak Road, Testville','a labeled address wins');
 const body='On Monday A2Z wrote:\n> Kindly find the demolition proposal for 500 Broadway,\n> Testville, CA attached. Please confirm receipt.';
 assert.deepEqual(deskOpportunityQuery(mail('RE: Demo Bid - Garden Terrace'),body),
  {address:'500 Broadway, Testville, CA',companyName:'',projectName:'Garden Terrace',contactEmail:'pat@example.test'});
 assert.equal(deskOpportunityQuery(mail('Demo Change Order - Garden Terrace'),'').projectName,'Garden Terrace');
 assert.equal(deskOpportunityQuery(mail('Sample Clinic Testville CA - Demo Quote'),'').contactEmail,'pat@example.test','a job-like subject is looked up in General too');
 assert.equal(deskOpportunityQuery(mail('Northside RFI',{folder:'Sent',category:'RFIs & Change Orders',from:'est@a2z.test',to:'Pat <Pat@Example.test>'}),'').contactEmail,'pat@example.test','sent mail uses the recipient');
 assert.equal(deskOpportunityQuery(mail('Lunch on 12/28'),'See you at noon'),undefined,'ordinary mail asks the Desk nothing');
 assert.equal(deskOpportunityQuery(mail('Garden Terrace',{category:'Estimating'}),'').projectName,'Garden Terrace');
 assert.equal(deskLeadFields(mail('Re: Proposal - 123 Sample St'),'').address,undefined,'Create New Lead fields stay as they were');
});
