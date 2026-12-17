import pg from 'pg';
import {createHash,randomUUID} from 'node:crypto';
import {cleanDeep} from '../text-sanitize.mjs';

// Server-only, shared by inbox Search, Ask AI, MCP and scheduled index fills.
// Keep credentials out of browser bundles. The database is a rebuildable cache of IONOS.
const pools = new Map();
export function indexDatabase(connectionString) {
 let pool=pools.get(connectionString);
 if (!pool) {
  pool=new pg.Pool({connectionString,max:2,idleTimeoutMillis:30_000,connectionTimeoutMillis:5000,
   query_timeout:5000,statement_timeout:5000,allowExitOnIdle:true});
  // Idle pool errors must not crash a serverless process or expose connection details.
  pool.on('error',()=>{});
  pools.set(connectionString,pool);
 }
 return pool;
}
const hash = value => createHash('sha256').update(String(value)).digest('hex');

export function postgresIndexStore({connectionString,pool,version=randomUUID}={}) {
 if (!pool&&!connectionString) throw new TypeError('MAIL_INDEX_DATABASE_URL is required.');
 const query=(sql,params)=>(pool||indexDatabase(connectionString)).query(sql,params);
 const keys=(email,path)=>[hash(email.trim().toLowerCase()),path===null?'folders':hash(path)];
 async function read(email,path) {
  const result=await query('SELECT data, version FROM a2z_private.mail_index WHERE mailbox_key=$1 AND entry_key=$2',keys(email,path));
  const row=result.rows[0];
  return row?{data:row.data,etag:row.version}:null;
 }
 async function write(email,path,data,etag) {
  const params=[...keys(email,path),JSON.stringify(cleanDeep(data)),version()];
  const sql=etag
   ? 'UPDATE a2z_private.mail_index SET data=$3::jsonb, version=$4, updated_at=now() WHERE mailbox_key=$1 AND entry_key=$2 AND version=$5 RETURNING version'
   : 'INSERT INTO a2z_private.mail_index (mailbox_key,entry_key,data,version) VALUES ($1,$2,$3::jsonb,$4) ON CONFLICT (mailbox_key,entry_key) DO NOTHING RETURNING version';
  if (etag) params.push(etag);
  const result=await query(sql,params);
  return {modified:result.rowCount===1,etag:result.rows[0]?.version};
 }
 return {
  read:(email,path)=>read(email,path),
  write:(email,path,data,etag)=>write(email,path,data,etag),
  folders:async email=>(await read(email,null))?.data||null,
  async saveFolders(email,list) {
   await query(`INSERT INTO a2z_private.mail_index (mailbox_key,entry_key,data,version)
    VALUES ($1,$2,$3::jsonb,$4) ON CONFLICT (mailbox_key,entry_key)
    DO UPDATE SET data=excluded.data,version=excluded.version,updated_at=now()`,
   [...keys(email,null),JSON.stringify(cleanDeep({list,at:new Date().toISOString()})),version()]);
  },
 };
}
