import test from 'node:test';
import assert from 'node:assert/strict';
import {decodeEntities,decodeText} from '../server/text-decode.mjs';
import {decodePreview} from '../server/ionos.mjs';

test('windows-1252 and latin1 mail decode instead of showing replacement characters', () => {
 const cp1252=Buffer.from([0x57,0x65,0x92,0x72,0x65,0x20,0x68,0x65,0x72,0x65,0x20,0x96,0x20,0x63,0x61,0x66,0xe9]);
 assert.equal(decodeText(cp1252,'windows-1252'),'We’re here – café');
 assert.equal(decodeText(cp1252,undefined),'We’re here – café');
 assert.equal(decodeText(Buffer.from([0x63,0x61,0x66,0xe9]),'iso-8859-1'),'café');
});

test('mislabeled and unknown charsets fall back instead of throwing', () => {
 assert.equal(decodeText(Buffer.from('café','utf8'),'iso-8859-1',{preferred:'utf8'}),'café');
 assert.equal(decodeText(Buffer.from([0x68,0x92,0x69]),'x-made-up'),'h’i');
 assert.equal(decodeText(Buffer.from('﻿hello'),'utf-8'),'hello');
});

test('a byte limit that cuts a multi-byte character does not trigger a wrong fallback', () => {
 const bytes=Buffer.from('Meeting – pricing ’ok’','utf8').subarray(0,-1);
 assert.ok(decodeText(bytes,'utf-8',{preferred:'utf8'}).startsWith('Meeting – pricing ’ok'));
});

test('HTML entities decode, including numeric, hex and common named ones', () => {
 assert.equal(decodeEntities('It&rsquo;s &#8217;a&#x2019; &ndash; &hellip; &amp; &copy; &unknownword;'),'It’s ’a’ – … & © &unknownword;');
 assert.equal(decodeEntities('&#0; &#1114112;'),'� �');
});

test('list previews decode charset, quoted-printable and HTML entities', () => {
 const html='<html><style>p{color:red}</style><!-- hidden --><p>We&rsquo;re bidding &#8211; see&nbsp;plans</p></html>';
 assert.equal(decodePreview({type:'text/html',encoding:'7bit',charset:'utf-8'},Buffer.from(html)),'We’re bidding – see plans');
 assert.equal(decodePreview({type:'text/plain',encoding:'quoted-printable',charset:'windows-1252'},Buffer.from('Caf=E9 =92ok=92')),'Café ’ok’');
 assert.equal(decodePreview({type:'text/plain',encoding:'quoted-printable',charset:'utf-8'},Buffer.from('Price =E2=80=93 ok')),'Price – ok');
});
