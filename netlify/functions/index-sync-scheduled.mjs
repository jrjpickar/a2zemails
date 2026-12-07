// Queues the background index fill every hour. Uses the same shared token as the AI sort schedule.
export function createScheduledIndexSync(env,{fetcher=fetch}={}) {
 return async () => {
  const token=env.BID_DRY_RUN_TOKEN?.trim();
  if (!env.URL||!token||token.length<32) {
   console.warn('[Index sync] Set URL and BID_DRY_RUN_TOKEN to run the scheduled index fill.');
   return new Response(null,{status:503});
  }
  const response=await fetcher(new URL('/.netlify/functions/index-sync-background',env.URL),{
   method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:'{}',signal:AbortSignal.timeout(8000),
  });
  console.info('[Index sync] Queued',response.status);
  return new Response(null,{status:response.ok||response.status===202?202:502});
 };
}

export default createScheduledIndexSync(process.env);
export const config={schedule:'20 * * * *'};
