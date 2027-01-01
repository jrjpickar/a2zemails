import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {originalSendGuard} from '../server/follow-ups/original-guard.mjs';
const path=process.env.A2Z_PGLITE_PATH;
test('original send guard fences concurrent attempts and survives draft cleanup', {skip:!path}, async()=>{
 const {PGlite}=await import(pathToFileURL(path+'/dist/index.js'));
 const db=new PGlite();
 try {
  await db.exec('CREATE SCHEMA a2z_private');
  await db.exec(await readFile(new URL('../db/010_proposal_original_send_guard.sql',import.meta.url),'utf8'));
  const guard=originalSendGuard(db),id='1269fce3-ae54-4d08-bd4c-618f4828ea13';
  const results=await Promise.all(Array.from({length:8},()=>guard.acquire('REP@example.com',id,'<out@example.com>')));
  assert.equal(results.filter(Boolean).length,1);
  assert.equal((await guard.find('rep@example.com',id)).state,'sending');
  await guard.sent('rep@example.com',id);
  await guard.release('rep@example.com',id);
  assert.equal((await guard.find('rep@example.com',id)).state,'sent');
  assert.equal(await guard.acquire('rep@example.com',id,'<out@example.com>'),false);
  assert.equal(await guard.acquire('other@example.com',id,'<other@example.com>'),true);
  await guard.release('other@example.com',id);
  assert.equal(await guard.find('other@example.com',id),null);
 } finally {await db.close();}
});
