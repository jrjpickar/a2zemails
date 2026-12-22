import {campaignDatabase,unsubscribe} from '../../server/campaigns/store.mjs';
import {unsubscribeAlarm} from '../../server/campaigns/worker.mjs';

// Public unsubscribe page. GET only shows a button, because mail scanners open links. POST saves at once and
// also serves RFC 8058 one-click requests. The answer never shows whose address the link belongs to.
const headers={'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Robots-Tag':'noindex','X-Content-Type-Options':'nosniff',
 'Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"};
const page=(title,body,status=200)=>new Response('<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>'+title+
 '</title><body style="font:16px/1.5 Arial,sans-serif;max-width:32rem;margin:15vh auto;padding:0 20px"><h1 style="font-size:1.4rem">'+title+'</h1>'+body+'</body></html>',{status,headers});

export function createUnsubscribeHandler(env,{db,alarm=unsubscribeAlarm()}={}) {
 const database=()=>db||campaignDatabase(env);
 return async request=>{
  const token=new URL(request.url).pathname.split('/').filter(Boolean).at(-1)||'';
  if (token==='health'&&request.method==='GET') {
   // Reads the tables an unsubscribe needs, so the worker only sends while requests can be saved.
   try {await database().query('SELECT r.id FROM a2z_private.campaign_recipients r LEFT JOIN a2z_private.campaign_suppressions s ON s.value=r.email LIMIT 1');return new Response('ok',{headers:{'Cache-Control':'no-store'}});}
   catch {return new Response('unavailable',{status:503});}
  }
  if (!['GET','HEAD','POST'].includes(request.method)) return new Response(null,{status:405,headers:{Allow:'GET, POST'}});
  if (token==='test') return page('This was a test email','<p>This link came from a test message, so no address was changed.</p>');
  if (request.method!=='POST') return page('Unsubscribe from A2Z emails','<p>Press the button to stop marketing emails from A2Z Construction Services.</p><form method="post"><button style="font:inherit;padding:10px 18px">Unsubscribe</button></form>');
  try {
   const done=await unsubscribe(database(),token);
   if (!done) return page('This link is not valid','<p>Reply to the email with the word "unsubscribe" and we will remove you.</p>',404);
   return page('You are unsubscribed','<p>A2Z Construction Services will not send you more marketing emails.</p>');
  } catch {
   console.warn('[Campaigns] An unsubscribe request could not be saved.');
   await alarm.raise().catch(()=>{});
   return page('We could not save your request','<p>Please try again in a few minutes, or reply to the email with the word "unsubscribe".</p>',503);
  }
 };
}
export default createUnsubscribeHandler(process.env);
export const config={path:'/unsubscribe/:token',rateLimit:{windowLimit:60,windowSize:60,aggregateBy:['ip','domain']}};
