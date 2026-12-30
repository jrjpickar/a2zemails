import test from 'node:test';
import assert from 'node:assert/strict';
import nodemailer from 'nodemailer';
import {parseCampaignAttachment,attachmentFiles,attachmentList,MAX_ATTACHMENT_BYTES} from '../server/campaigns/attachments.mjs';
import {buildMessage} from '../server/campaigns/render.mjs';

test('campaign files validate names, types, canonical data and size',()=>{
 const file=parseCampaignAttachment({filename:'plans.PDF',content:Buffer.from('pdf data').toString('base64')});
 assert.equal(file.contentType,'application/pdf');assert.equal(file.content.toString(),'pdf data');
 for (const filename of ['../file.pdf','bad\nname.pdf','script.exe','no-extension']) assert.throws(()=>parseCampaignAttachment({filename,content:'YQ=='}));
 for (const content of ['', 'YQ', '!!!!', 'YR==',Buffer.alloc(MAX_ATTACHMENT_BYTES+1).toString('base64')]) assert.throws(()=>parseCampaignAttachment({filename:'file.pdf',content}));
});
test('campaign attachments are MIME encoded without filesystem access',async()=>{
 const file=parseCampaignAttachment({filename:'plans.pdf',content:'YWJj'});
 const message=buildMessage({id:'test',mailbox:'sender@example.com',to:'to@example.com',rendered:{subject:'Hi',body:'Hello'},business:'A2Z',address:'123 Main',unsubscribeUrl:'https://example.com/unsubscribe/test',attachments:[file]});
 const result=await nodemailer.createTransport({streamTransport:true,buffer:true}).sendMail(message);
 assert.match(result.message.toString(),/filename=plans.pdf/);assert.match(result.message.toString(),/YWJj/);
});
test('stored binary files are converted to SMTP buffers',async()=>{
 const query=async sql=>({rows:sql.includes('content FROM')?[{filename:'a.txt',contentType:'text/plain',content:new Uint8Array([97])}]:[{id:'id',filename:'a.txt',size:1}]});
 assert.equal((await attachmentFiles(query,'id'))[0].content.toString(),'a');assert.equal((await attachmentList(query,'id')).length,1);
});
