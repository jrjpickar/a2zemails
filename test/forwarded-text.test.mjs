import test from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import {forwardedTextHtml} from '../src/forwarded-text.mjs';
import {splitMessageText} from '../src/text-reflow.mjs';

const quoted=[
 '> From: estimator@example.test',
 '> Subject: INVITATION TO BID | EXAMPLE CITY',
 '>','>','>','>','> Hello',
 '>','> Would you be interested in providing a quote for this project? I look forward',
 '> to hearing from you, Have an amazing day!',
 '>','>','> Project Title: Sample Market, Example City',
 '>','> Location: 123 Example Avenue, Example City, CA 90000',
 '>','> Review plans https://example.test/plans',
].join('\r\n');

test('quoted plaintext forwards lose repeated gutters/gaps while headers and paragraphs remain',()=>{
 const blocks=splitMessageText(quoted);
 assert.equal(blocks.length,1);assert.equal(blocks[0].quoted,true);
 assert.ok(blocks[0].lines.every(line=>!line.startsWith('>')));
 assert.ok(!blocks[0].lines.join('\n').includes('\n\n\n'));
 assert.ok(blocks[0].lines.includes('Would you be interested in providing a quote for this project? I look forward to hearing from you, Have an amazing day!'));
 const doc=new JSDOM(forwardedTextHtml(quoted)).window.document;
 assert.equal(doc.querySelectorAll('blockquote').length,1);
 assert.match(doc.body.textContent,/Subject: INVITATION TO BID/);
 assert.match(doc.body.textContent,/Location: 123 Example Avenue/);
 assert.equal(doc.querySelector('a').href,'https://example.test/plans');
 assert.equal(doc.querySelectorAll('p').length,6);
});

test('nested Outlook quote spacing, notes, bullets and comparisons stay readable',()=>{
 const blocks=splitMessageText('My note: price > 100\n\n>\u00a0>\u00a0From: estimator@example.test\n>\u00a0>\u00a0\n>\u00a0>\u00a0- first item\n>\u00a0>\u00a0- second item');
 assert.equal(blocks[0].quoted,false);assert.match(blocks[0].lines.join(' '),/price > 100/);
 assert.deepEqual(blocks[1].lines,['From: estimator@example.test','','- first item','- second item']);
});

test('plain forward HTML escapes markup, rejects credential links and resolves only safe embedded images',()=>{
 const png='data:image/png;base64,iVBORw0KGgo=';
 const html=forwardedTextHtml('> Subject: Safety\n> <script>alert(1)</script>\n> https://user:password@example.test/path\n> [cid:logo@test]\n> [cid:missing@test]',{images:{'logo@test':png}});
 const doc=new JSDOM(html).window.document;
 assert.equal(doc.querySelector('script'),null);
 assert.match(doc.body.textContent,/<script>alert\(1\)<\/script>/);
 assert.equal(doc.querySelectorAll('a').length,0);
 assert.equal(doc.querySelectorAll('img').length,1);
 assert.equal(doc.querySelector('img').getAttribute('src'),'cid:logo@test');
 assert.match(doc.body.textContent,/\[Image unavailable\]/);
 assert.equal(doc.querySelector('img:not([src])'),null);
});
