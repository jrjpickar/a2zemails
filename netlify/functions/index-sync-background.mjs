import {scanBearerMatches} from '../../server/bid-scan-session.mjs';
import {runIndexSync} from '../../server/index-sync.mjs';
import {teamDirectory} from '../../server/team-directory.mjs';

// Background function (up to 15 minutes) that fills each mailbox's search index.
export function createIndexSyncHandler(env,{run=runIndexSync,directoryFactory=teamDirectory}={}) {
 return async request=>{
  if (request.method!=='POST') return new Response(null,{status:405});
  if (env.A2Z_MODE!=='live'||!scanBearerMatches(env,request)) return new Response(null,{status:401});
  try { await run(env,{directory:directoryFactory(env)}); }
  catch (error) {
   console.warn('[Index sync] Run failed',String(error?.message||error).slice(0,200));
   return new Response(null,{status:502});
  }
  return new Response(null,{status:204});
 };
}

export default createIndexSyncHandler(process.env);
export const config={background:true};
