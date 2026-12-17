import test from 'node:test';
import assert from 'node:assert/strict';
import {archiveStore,syncArchive,removeIndexedAfterUpdate,mailboxKey} from '../server/archive-index.mjs';
import {searchArchive} from '../server/archive-search.mjs';
import {resetSearchModeCache} from '../server/search-mode.mjs';

// Config-read failures decide the table. Only 42P01 means "not created yet". Others must fail the caller.
// Fake pool, no database needed. Synthetic data only.
const EMAIL='mode-errors@example.test';
function fakePool(code) {
 const folder={path:'INBOX',folder:'Inbox',uid_validity:'1',high_uid:0,low_uid:0,history_complete:false,fresh_complete:false,
  version:'v1',flag_uid:0,synced_at:null,last_attempt_at:null};
 const query=async(sql)=>{
  if (/mail_search_config/.test(sql)) {
   if (code) throw Object.assign(new Error('config read failed'),{code});
   return {rows:[{value:'v2'}],rowCount:1};
  }
  if (/FROM a2z_private\.mail_search_folders WHERE mailbox_key=\$1\s+ORDER BY last_attempt_at/.test(sql)) return {rows:[folder],rowCount:1};
  if (/SELECT count\(\*\) AS count/.test(sql)) return {rows:[{count:0}],rowCount:1};
  return {rows:[],rowCount:0};
 };
 return {query,connect:async()=>({query,release(){}})};
}

test('non-42P01 config error: sync fails, search throws, immediate delete returns 0 with a fixed log', async () => {
 resetSearchModeCache();
 const store=archiveStore({pool:fakePool('08006')});
 const mailbox={indexFolders:async()=>[{path:'INBOX',folder:'Inbox'}],indexFolder:async()=>{throw new Error('not reached');}};
 await assert.rejects(syncArchive({email:EMAIL,mailbox,store}),{code:'08006'},'sync rejects, so runIndexSync records sync-failed');
 resetSearchModeCache();
 await assert.rejects(searchArchive({email:EMAIL,input:{query:'invoice'},query:fakePool('08006').query}),{code:'08006'},'search rejects: route falls back to IONOS');
 resetSearchModeCache();
 const warnings=[];const original=console.warn;console.warn=(...args)=>warnings.push(args.join(' '));
 try {
  const removed=await removeIndexedAfterUpdate({env:{MAIL_INDEX_DATABASE_URL:'x'},email:EMAIL,input:{id:'INBOX:1:5',action:'move',destination:'Archive'},store});
  assert.equal(removed,0);
 } finally {console.warn=original;}
 assert.deepEqual(warnings,['[Archive] immediate delete failed'],'fixed log, no ids or addresses');
});

test('42P01 (config table missing) keeps old reads and sync writes working', async () => {
 resetSearchModeCache();
 const store=archiveStore({pool:fakePool('42P01')});
 assert.equal(await store.readTable(),'mail_search_messages');
 resetSearchModeCache();
 assert.deepEqual((await store.folders(EMAIL)).map(row=>row.path),['INBOX']);
});

test('mailbox key is stable for the fake pool tests', () => {
 assert.equal(mailboxKey(EMAIL),mailboxKey(EMAIL.toUpperCase()));
});
