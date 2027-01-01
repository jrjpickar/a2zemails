import test from 'node:test';
import assert from 'node:assert/strict';
import {createIonosMailbox,ionosConfig} from '../server/ionos.mjs';
const id='<out-12345678-1234-1234-1234-123456789012@example.com>';
const config=ionosConfig({A2Z_MODE:'live',A2Z_ENABLE_LIVE:'true',IONOS_EMAIL:'owner@example.com',IONOS_PASSWORD:'fixture'});
function adapter(raw,headers,from='feedback@example.net',date=new Date('2026-01-02T00:00:00Z')) {
 class Imap {
  async connect() {}
  async list() {return [{path:'INBOX'},{path:'Sent'}];}
  async getMailboxLock(path) {this.path=path;return {release(){}};}
  async search() {return this.path==='INBOX'?[1]:[];}
  async fetchAll() {return [{uid:1,size:raw.length,internalDate:date,headers:Buffer.from(headers),envelope:{from:[{address:from}],subject:'Report'}}];}
  async fetchOne() {return {source:Buffer.from(raw)};}
  close() {}
 }
 return createIonosMailbox(config,{Imap,transport:()=>({})});
}
const query={messageIds:[id],mailbox:'owner@example.com',gcEmail:'gc@example.net',since:'2026-01-01T00:00:00Z',subject:'Proposal'};
test('abuse feedback with embedded original ID stops even from non-postmaster',async()=>{
 const headers='Content-Type: multipart/report;\r\n report-type=feedback-report';
 const raw=headers+'\r\n\r\nFeedback-Type: abuse\r\nOriginal-Message-ID: '+id;
 const result=await adapter(raw,headers).threadActivity(query);
 assert.equal(result.status,'stop');assert.equal(result.signal,'complaint');
});
test('unproven complaint and malformed matching bounce hold',async()=>{
 const headers='Content-Type: multipart/report; report-type=feedback-report';
 assert.equal((await adapter(headers+'\r\n\r\nFeedback-Type: abuse',headers).threadActivity(query)).status,'hold');
 const bounce='Content-Type: multipart/report; report-type=delivery-status';
 const result=await adapter(bounce+'\r\n\r\n'+id,bounce,'postmaster@example.net').threadActivity(query);
 assert.equal(result.status,'hold');
});
test('only thread headers establish replies and older messages are ignored',async()=>{
 const unrelated='Auto-Submitted: '+id+'\r\nContent-Type: text/plain';
 assert.equal((await adapter(unrelated,unrelated,'gc@example.net').threadActivity(query)).status,'clear');
 const refs='References: <other@example.net>\r\n '+id;
 assert.equal((await adapter('From: gc@example.net\r\n'+refs+'\r\n\r\nReply',refs,'gc@example.net',new Date('2025-12-31T23:59:00Z')).threadActivity(query)).status,'clear');
 assert.equal((await adapter('From: gc@example.net\r\n'+refs+'\r\n\r\nReply',refs,'gc@example.net',null).threadActivity(query)).status,'hold');
});
test('duplicate exact Sent IDs cannot reconcile',async()=>{
 class Imap {
  async connect() {}
  async list() {return [{path:'Sent'}];}
  async getMailboxLock() {return {release(){}};}
  async search() {return [1,2];}
  async fetchAll() {return [1,2].map(uid=>({uid,envelope:{messageId:id},internalDate:new Date()}));}
  close() {}
 }
 const box=createIonosMailbox(config,{Imap,transport:()=>({})});
 await assert.rejects(()=>box.sentCopyInfo(id),/ambiguous/);
});
