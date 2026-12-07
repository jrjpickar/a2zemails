import test from 'node:test';
import assert from 'node:assert/strict';
import {readerAttachments} from '../server/ionos.mjs';

const structure={type:'multipart/mixed',childNodes:[
 {type:'multipart/related',childNodes:[
  {type:'text/html',part:'1.1'},
  {type:'image/png',part:'1.2',id:'<logo@x>',size:900},
  {type:'image/jpeg',part:'1.3',id:'<photo@x>',size:4000,parameters:{name:'site photo.jpg'}},
 ]},
 {type:'application/pdf',part:'2',disposition:'attachment',dispositionParameters:{filename:'plans.pdf'},size:5000},
]};

test('inline images the reader did not show stay listed as attachments', () => {
 const files=readerAttachments(structure,new Set(['logo@x']));
 assert.deepEqual(files.map(file=>[file.part,file.name,file.type]),[
  ['2','plans.pdf','application/pdf'],
  ['1.3','site photo.jpg','image/jpeg'],
 ]);
});

test('without a shown set every inline image can be opened, without duplicates', () => {
 const files=readerAttachments(structure);
 assert.deepEqual(files.map(file=>file.part),['2','1.2','1.3']);
 assert.equal(files.find(file=>file.part==='1.2').name,'Inline image.png');
 assert.deepEqual(readerAttachments({type:'multipart/mixed',childNodes:[
  {type:'image/png',part:'3',id:'<x@y>',disposition:'attachment',dispositionParameters:{filename:'x.png'}},
 ]}).map(file=>file.part),['3']);
});
