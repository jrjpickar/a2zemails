import test from 'node:test';
import assert from 'node:assert/strict';
import {toolNamed} from '../server/intel/tools.mjs';

// email_move contract: one IONOS move per id, result {moved: ids.length}, failed moves still counted in
// the response, no index removal without a database URL. Synthetic ids only.
test('email_move keeps its contract: moves each id in order and returns the requested count', async () => {
 const updates=[];
 const ctx={env:{},email:'mover@example.test',describe:ids=>ids.length+' item(s)',
  mailbox:{async update(input){updates.push(input.id);return {ok:input.id!=='INBOX:1:2'};}}};
 const result=await toolNamed('email_move').run(ctx,{ids:['INBOX:1:1','INBOX:1:2','INBOX:1:3'],folder:'Archive'});
 assert.deepEqual(result,{moved:3});
 assert.deepEqual(updates,['INBOX:1:1','INBOX:1:2','INBOX:1:3']);
});
