import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {backfillPool} from '../scripts/backfill-search-v2.mjs';

// The backfill script builds its own single-connection pool with a bounded query time.
test('backfill script pool: one connection, 60 s query timeout, URL only in connectionString', async () => {
 const url='postgresql://user:secret@db.example.test:5432/postgres?sslmode=verify-full';
 const pool=backfillPool(url);
 try {
  assert.equal(pool.options.max,1);
  assert.equal(pool.options.query_timeout,60000);
  assert.equal(pool.options.connectionString,url);
 } finally {await pool.end();}
});

test('backfill script never prints the connection string or the raw error message', async () => {
 const source=await readFile(new URL('../scripts/backfill-search-v2.mjs',import.meta.url),'utf8');
 assert.ok(!/console\.\w+\([^)]*\burl\b/.test(source),'the URL variable is never logged');
 assert.ok(/code: '\+\(error\?\.code\?\?'unknown'\)/.test(source),'only the error code is printed');
 assert.ok(/--batch=|args\.batch/.test(source) && /\?args\.batch:200|args\.batch:200/.test(source),'default batch is 200');
});
