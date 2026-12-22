import {scanBearerMatches} from '../../server/bid-scan-session.mjs';
import {runCampaignWorker} from '../../server/campaigns/worker.mjs';
import {teamDirectory} from '../../server/team-directory.mjs';

// Background function (up to 15 minutes). Overlapping runs are safe: every message is claimed in PostgreSQL first.
export function createCampaignWorker(env,{run=runCampaignWorker,directoryFactory=teamDirectory}={}) {
 return async request=>{
  if (request.method!=='POST') return new Response(null,{status:405});
  if (env.A2Z_MODE!=='live'||!scanBearerMatches(env,request)) return new Response(null,{status:401});
  try {await run(env,{directory:directoryFactory(env)});}
  catch(error) {
   // 42P01: the tables from db/006_email_campaigns.sql are not there yet.
   if (error?.code==='42P01') return new Response(null,{status:204});
   console.warn('[Campaigns] Run failed',String(error?.code||error?.name||'Error'));
   return new Response(null,{status:502});
  }
  return new Response(null,{status:204});
 };
}
export default createCampaignWorker(process.env);
export const config={background:true};
