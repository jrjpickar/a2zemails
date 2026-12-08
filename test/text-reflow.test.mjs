import test from 'node:test';
import assert from 'node:assert/strict';
import {reflowPlainText} from '../src/text-reflow.mjs';

test('joins hard-wrapped lines, keeps short lines and headers', () => {
 const out = reflowPlainText([
  'From: 889410@message.planhub.com',
  "Subject: ITB - Victoria's Secret #1741 Stonewood Center - Downey, CA (Downey,",
  'CA)',
  'Thank you,',
  'Elite Retail Services'
 ]);
 assert.deepEqual(out, [
  'From: 889410@message.planhub.com',
  "Subject: ITB - Victoria's Secret #1741 Stonewood Center - Downey, CA (Downey, CA)",
  'Thank you,',
  'Elite Retail Services'
 ]);
});

test('drops logo label with bracketed image url', () => {
 assert.deepEqual(reflowPlainText(['PlanHub logo', '[https://cdn.x.net/a/308x108.png]', 'Hello']), ['Hello']);
});

test('keeps bullets separate', () => {
 const a = 'x'.repeat(60);
 assert.deepEqual(reflowPlainText([a, '- item']), [a, '- item']);
});
