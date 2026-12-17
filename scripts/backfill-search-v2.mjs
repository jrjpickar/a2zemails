#!/usr/bin/env node
// Copies old search rows into mail_search_v2. Prints counts only. Re-run until complete: yes.
// Usage: node --env-file=.env scripts/backfill-search-v2.mjs [--max-ms=240000] [--batch=200]
// Own pool: one connection, bounded query time. TLS comes from the URL (sslmode), as in
// server/intel/postgres-index-store.mjs indexDatabase, which also passes only connectionString.
import pg from 'pg';
import {pathToFileURL} from 'node:url';
import {backfillRun} from '../server/search-v2-backfill.mjs';

export function backfillPool(connectionString) {
 return new pg.Pool({connectionString,max:1,idleTimeoutMillis:30_000,connectionTimeoutMillis:5000,
  query_timeout:60000,allowExitOnIdle:true});
}

async function main(argv) {
 const args=Object.fromEntries(argv.slice(2).map(arg=>{
  const match=arg.match(/^--([a-z-]+)=(\d+)$/);
  return match?[match[1],Number(match[2])]:[arg,true];
 }));
 const maxMs=Number.isFinite(args['max-ms'])?args['max-ms']:240000;
 const batchSize=Number.isFinite(args.batch)?args.batch:200;

 const url=process.env.MAIL_INDEX_DATABASE_URL;
 if (!url) {
  console.error('MAIL_INDEX_DATABASE_URL is not set.');
  process.exitCode=1;
  return;
 }
 const pool=backfillPool(url);
 pool.on('error',()=>{});
 try {
  const result=await backfillRun({query:pool,batchSize,maxMs});
  console.log('copied: '+result.copied);
  console.log('skipped: '+result.skipped);
  if (result.blocked) console.log('blocked: '+result.blocked+' (search_mode must be dual to backfill)');
  console.log(result.complete?'complete: yes':'complete: no, re-run until yes');
 } catch(error) {
  // Print the error code only: messages can carry connection details.
  console.error('Backfill failed. code: '+(error?.code??'unknown'));
  process.exitCode=1;
 } finally {
  await pool.end().catch(()=>{});
 }
}

if (process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) await main(process.argv);
