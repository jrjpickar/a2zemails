// Starts the campaign worker every five minutes. Uses the shared schedule token, like index sync and AI sort.
export function createCampaignSchedule(env,{fetcher=fetch}={}) {
 return async ()=>{
  if (!env.MAIL_INDEX_DATABASE_URL||env.A2Z_MODE!=='live') return new Response(null,{status:204});
  const token=env.BID_DRY_RUN_TOKEN?.trim();
  if (!env.URL||!token||token.length<32) {
   console.warn('[Campaigns] Set URL and BID_DRY_RUN_TOKEN to run the campaign worker.');
   return new Response(null,{status:503});
  }
  const response=await fetcher(new URL('/.netlify/functions/campaign-worker-background',env.URL),{method:'POST',
   headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:'{}',signal:AbortSignal.timeout(8000)});
  return new Response(null,{status:response.ok||response.status===202?202:502});
 };
}
export default createCampaignSchedule(process.env);
export const config={schedule:'*/5 * * * *'};
