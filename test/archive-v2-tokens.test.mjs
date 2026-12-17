import test from 'node:test';
import assert from 'node:assert/strict';
import {prepareBody,extraTokens,queryPieces,tsQueryText,visibleText} from '../server/search-tokens.mjs';
import {searchMode,tablesForMode,resetSearchModeCache,normalizeSearchMode} from '../server/search-mode.mjs';

// Synthetic values only (example.test domains, 555 numbers).
const tokenSet=text=>new Set(extraTokens(text).split(' ').filter(Boolean));

test('phone numbers in every common form index the 10-digit form', () => {
 for (const form of ['555-123-4567','(555) 123-4567','+1 555.123.4567','1-555-123-4567','5551234567']) {
  assert.ok(tokenSet(`call ${form} now`).has('5551234567'),form);
 }
 assert.equal(tokenSet('dated 2026-12-17 ref 12345').has('5551234567'),false,'dates and short numbers are not phones');
});

test('email addresses index address, local parts and domain labels', () => {
 const tokens=tokenSet('write jane.doe@example.test today');
 for (const token of ['jane.doe','jane','doe','example.test','example']) assert.ok(tokens.has(token),token);
});

test('URLs index host, host labels and path segments', () => {
 const tokens=tokenSet('see https://shop.example.test/p/AB-1234-X for details');
 for (const token of ['shop.example.test','shop','example','test','p','ab-1234-x']) assert.ok(tokens.has(token),token);
});

test('part numbers index joined form and segments', () => {
 const tokens=tokenSet('part AB-1234-X ordered');
 for (const token of ['ab1234x','ab','1234','x']) assert.ok(tokens.has(token),token);
 assert.equal(tokenSet('plain words well-known').has('wellknown'),false,'hyphenated words without digits are not part numbers');
});

test('query pieces: prefix only for 3+ characters, exact for shorter terms', () => {
 assert.deepEqual(queryPieces('inv').groups,[[{text:'inv',prefix:true}]]);
 assert.deepEqual(queryPieces('ab').groups,[[{text:'ab',prefix:false}]]);
 assert.equal(tsQueryText(queryPieces('inv').groups),'(inv:*)');
 assert.equal(tsQueryText(queryPieces('ab').groups),'(ab)');
});

test('query pieces: phone, email, and part number terms use normalized forms', () => {
 assert.equal(tsQueryText(queryPieces('(555) 123-4567').groups),'(5551234567)');
 assert.equal(tsQueryText(queryPieces('+1 555.123.4567').groups),'(5551234567)');
 assert.equal(tsQueryText(queryPieces('jane.doe@example.test').groups),'(jane & doe & example)');
 assert.equal(tsQueryText(queryPieces('AB-1234-X').groups),'(ab1234x) | (ab & 1234 & x)');
});

test('query text is limited to letters and digits (no operator injection)', () => {
 const expression=tsQueryText(queryPieces("inv'); DROP TABLE x; -- & | ! :* (").groups);
 assert.match(expression,/^[\p{L}\p{N}():*&| ]+$/u);
 assert.equal(tsQueryText(queryPieces('--- @@ ')?.groups??[]),'');
});

test('visible text drops quoted history and reply markers', () => {
 const text=['Thanks, see below.','> quoted line 555-000-1111','On Mon, Jan 1, 2026 at 9:00 AM Jane <jane@example.test> wrote:','old history text'].join('\n');
 assert.equal(visibleText(text),'Thanks, see below.');
 assert.equal(visibleText('Hi\nFrom: a@example.test\nSent: Monday\nold'),'Hi');
 assert.equal(visibleText('Hi\n-----Original Message-----\nold'),'Hi');
});

test('prepareBody folds, strips history, appends normalized tokens after a newline', () => {
 const body=prepareBody('Invoice  for CAFÉ\n> skip 555-000-1111\nCall 555-123-4567');
 assert.equal(body.truncated,false);
 const [visible,extras]=body.text.split('\n');
 assert.equal(visible,'invoice for cafe call 555-123-4567');
 assert.ok(extras.split(' ').includes('5551234567'));
 assert.ok(!body.text.includes('000-1111'),'quoted history gone');
});

test('prepareBody caps at 20000 visible characters on a word boundary and marks truncation', () => {
 const long=('word '.repeat(6000));
 const capped=prepareBody(long);
 assert.equal(capped.truncated,true);
 const visible=capped.text.split('\n')[0];
 assert.ok(visible.length<=20000);
 assert.ok(!visible.endsWith('wor'),'cut on a word boundary');
 assert.equal(prepareBody('x '.repeat(100)).truncated,false,'short body not truncated');
 assert.equal(prepareBody('a'.repeat(20000)).truncated,false,'exactly at the cap is complete');
 assert.equal(prepareBody('a'.repeat(20001)).truncated,true);
});

test('prepareBody never ends on a high surrogate and removes NUL', () => {
 const emoji='😀'.repeat(10001);
 const capped=prepareBody(emoji+'\u0000tail');
 assert.equal(capped.truncated,true);
 assert.ok(!/[\uD800-\uDBFF]$/.test(capped.text.split('\n')[0]));
 assert.ok(!capped.text.includes('\u0000'));
});

test('search mode defaults to old, normalizes unknown values, and maps tables per mode', async () => {
 resetSearchModeCache();
 const missing=async()=>{throw Object.assign(new Error('relation does not exist'),{code:'42P01'});};
 assert.equal(await searchMode({query:missing}),'old','missing config (42P01) resolves to old');
 assert.equal(await searchMode({query:async()=>({rows:[{value:'bogus'}]})}),'old');
 assert.equal(await searchMode({query:undefined}),'old');
 assert.equal(normalizeSearchMode('dual'),'dual');
 assert.deepEqual(tablesForMode('old'),{mode:'old',readTable:'mail_search_messages',writeTables:['mail_search_messages']});
 assert.deepEqual(tablesForMode('dual').writeTables,['mail_search_messages','mail_search_v2']);
 assert.equal(tablesForMode('dual').readTable,'mail_search_messages');
 assert.equal(tablesForMode('v2').readTable,'mail_search_v2');
 assert.deepEqual(tablesForMode('v2').writeTables,['mail_search_v2']);
});

test('search mode caches successful reads for 10 seconds only', async () => {
 resetSearchModeCache();
 let clock=1000,calls=0;
 const query=async()=>{calls++;return {rows:[{value:'v2'}]};};
 assert.equal(await searchMode({query,now:()=>clock}),'v2');
 clock+=9000;
 assert.equal(await searchMode({query,now:()=>clock}),'v2');
 assert.equal(calls,1);
 clock+=2000;
 assert.equal(await searchMode({query,now:()=>clock}),'v2');
 assert.equal(calls,2);
 resetSearchModeCache();
});

test('search mode: only 42P01 resolves to old; other errors throw; 42P01 result cached 10 s', async () => {
 resetSearchModeCache();
 let clock=1000,calls=0;
 const other=async()=>{calls++;throw Object.assign(new Error('connection reset'),{code:'08006'});};
 await assert.rejects(searchMode({query:other,now:()=>clock}),/connection reset/,'no last value and not 42P01 throws');
 await assert.rejects(searchMode({query:async()=>{throw new Error('no code');},now:()=>clock}),/no code/,'error without SQLSTATE throws');
 resetSearchModeCache();
 calls=0;
 const missing=async()=>{calls++;throw Object.assign(new Error('relation does not exist'),{code:'42P01'});};
 assert.equal(await searchMode({query:missing,now:()=>clock}),'old');
 clock+=9000;
 assert.equal(await searchMode({query:missing,now:()=>clock}),'old');
 assert.equal(calls,1,'42P01 cached for 10 s, no repeated query');
 clock+=2000;
 assert.equal(await searchMode({query:missing,now:()=>clock}),'old');
 assert.equal(calls,2,'query retried after 10 s');
});
