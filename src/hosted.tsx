import {useState,type FormEvent} from 'react';

export const rememberedSession='MailboxCookie';
export const hostedEndpoint='/.netlify/functions/ionos';

// Profile switcher: the mailbox this tab opens. Kept per tab (sessionStorage), like Google's account switcher.
// The server checks every request: admins open non-senior mailboxes, senior admins open any.
const activeMailboxKey='a2z-active-mailbox';
export function activeMailbox() {
 try { return sessionStorage.getItem(activeMailboxKey)||''; } catch { return ''; }
}
export function switchMailbox(email:string) {
 try { if (email) sessionStorage.setItem(activeMailboxKey,email); else sessionStorage.removeItem(activeMailboxKey); } catch {}
 location.reload();
}
export function clearActiveMailbox() {
 try { sessionStorage.removeItem(activeMailboxKey); } catch {}
}
export function mailboxHeaders(token?:string):Record<string,string> {
 const mailbox=activeMailbox();
 return {...(token?{Authorization:token===rememberedSession?token:'Bearer '+token}:{}),...(token&&mailbox?{'X-A2Z-Mailbox':mailbox}:{})};
}

export async function hostedRequest(action:string, body?:object, token?:string, signal?:AbortSignal) {
 const response = await fetch(hostedEndpoint+'?action='+action,{
  method:body?'POST':'GET',cache:'no-store',signal,
  headers:{...mailboxHeaders(token),...(body?{'Content-Type':'application/json'}:{})},
  body:body?JSON.stringify(body):undefined,
 });
 const payload = await response.json().catch(()=>null);
 const data=payload&&typeof payload==='object'?payload:{};
 if (!response.ok||!payload||data.error) {
  const error=new Error(data.error||(response.status===429?'Too many mailbox requests. Wait a moment and try again.':
   response.status===502||response.status===503||response.status===504?'The mailbox service did not complete the request. Try again.':'IONOS request failed.'));
  Object.assign(error,{status:response.status,reason:data.reason,requestId:data.reference||response.headers.get('x-nf-request-id')});
  // A mailbox the switcher can no longer open: drop back to the signed-in mailbox on next load.
  if (data.reason==='mailbox_switch') { try { sessionStorage.removeItem(activeMailboxKey); } catch {} }
  throw error;
 }
 return data;
}

// Server-Sent Events over POST (Ask AI streaming). Calls onEvent(name,data) for each event.
export async function hostedStream(action:string,body:object,token:string|undefined,signal:AbortSignal,onEvent:(event:string,data:any)=>void) {
 const response=await fetch(hostedEndpoint+'?action='+action,{method:'POST',cache:'no-store',signal,
  headers:{...mailboxHeaders(token),'Content-Type':'application/json',Accept:'text/event-stream'},
  body:JSON.stringify(body)});
 if (!response.ok||!response.body) {
  const data=await response.json().catch(()=>({}));
  throw Object.assign(new Error(data.error||(response.status===429?'Too many requests. Wait a moment and try again.':'Ask AI could not start.')),{status:response.status});
 }
 const reader=response.body.getReader();
 const decoder=new TextDecoder();
 let buffer='';
 for (;;) {
  const {value,done}=await reader.read();
  if (done) break;
  buffer+=decoder.decode(value,{stream:true});
  let index;
  while ((index=buffer.indexOf('\n\n'))>=0) {
   const block=buffer.slice(0,index);buffer=buffer.slice(index+2);
   const event=block.match(/^event: (.+)$/m)?.[1]||'message';
   const data=block.match(/^data: (.*)$/m)?.[1];
   if (data!==undefined) {try {onEvent(event,JSON.parse(data));} catch {}}
  }
 }
}

// True when the inbox runs as an installed Chrome app (its own window), not a browser tab.
export const installedApp=()=>['standalone','window-controls-overlay','minimal-ui','fullscreen']
 .some(mode=>window.matchMedia?.('(display-mode: '+mode+')').matches)||(navigator as {standalone?:boolean}).standalone===true;

export function MailboxLogin({ready,onLogin,notice,retry}:{ready:boolean;onLogin:(token:string)=>void;notice?:string;retry?:()=>void}) {
 const [busy,setBusy]=useState(false);
 const [error,setError]=useState('');
 const [showPassword,setShowPassword]=useState(false);
 const [appWindow]=useState(installedApp);
 async function signIn(event:FormEvent<HTMLFormElement>) {
  event.preventDefault();
  if (busy||!ready) return;
  const form=event.currentTarget;
  const fields=new FormData(form);
  setBusy(true);
  setError('');
  try {
   const data=await hostedRequest('login',{email:fields.get('email'),password:fields.get('password'),remember:fields.get('remember')==='device'?'device':fields.has('remember')});
   onLogin(data.token);
  } catch (error) {
   setError(error instanceof Error?error.message:'Unable to sign in.');
  } finally {
   const password=form.elements.namedItem('password') as HTMLInputElement;
   password.value='';
   setShowPassword(false);
   setBusy(false);
  }
 }
 return <div className="login-page"><form className="signature-settings" onSubmit={signIn}>
  <header><b>A2Z Construction</b><span>IONOS Mail</span></header>
  <div className="signature-fields">
   <h1>Sign in to your mailbox</h1>
   <a className="project-tag" href="?sandbox=1">Open sandbox</a>
   {notice&&<p role="status">{notice}</p>}
   {retry&&<button type="button" className="project-tag" onClick={retry}>Try HighLevel sign-in again</button>}
   <label>IONOS email address<input name="email" type="email" autoComplete="username" inputMode="email" autoCapitalize="none" autoCorrect="off" spellCheck={false} required disabled={!ready||busy}/></label>
   <label htmlFor="mailbox-password">Mailbox password</label>
   <div className="mailbox-password-field">
    <input id="mailbox-password" name="password" type={showPassword?'text':'password'} autoComplete="current-password"
     autoCapitalize="none" autoCorrect="off" spellCheck={false} required disabled={!ready||busy}/>
    <button type="button" className="project-tag" aria-pressed={showPassword} disabled={!ready||busy}
     onClick={()=>setShowPassword(value=>!value)}>{showPassword?'Hide password':'Show password'}</button>
   </div>
   {window.parent===window&&(appWindow?<label className="remember-mailbox">
    <input name="remember" type="checkbox" value="device" disabled={!ready||busy}/> Stay permanently signed in on this device
   </label>:<label className="remember-mailbox">
    <input name="remember" type="checkbox" disabled={!ready||busy}/> Remember me for 7 days on this browser
   </label>)}
   {(!ready||error)&&<p role="alert">{error||'This deployment needs a session secret and allowed mailbox addresses.'}</p>}
   <button className="send" disabled={!ready||busy}>{busy?'Signing in…':'Sign in'}</button>
  </div>
 </form></div>;
}

const highLevelNotices:Record<string,string> = {
 ghl_origin:'This HighLevel host isn’t enabled for auto sign-in. Check GHL_PARENT_ORIGINS.',
 ghl_context:'Inbox couldn’t read the HighLevel session. Check the Shared Secret for this exact Marketplace app.',
 ghl_agency:'This HighLevel agency doesn’t match GHL_COMPANY_ID.',
 ghl_location:'Open Inbox inside an approved HighLevel sub-account. Check GHL_LOCATION_IDS.',
 ghl_ionos_auth:'HighLevel verified your account, but IONOS rejected the saved mailbox credential.',
 ghl_ionos_unavailable:'HighLevel verified your account, but Inbox could not open the IONOS mailbox.',
 session_expired:'Your mailbox session expired.',
 ghl_mailbox:'This HighLevel user has no matching IONOS mailbox configured for auto sign-in.',
 ghl_setup:'HighLevel auto sign-in is not configured on this deployment.',
 ghl_timeout:'HighLevel did not send a user session. Open Inbox from the installed Marketplace Custom Page and check the portal hostname.',
};

export function highLevelSignInNotice(error:unknown) {
 const reason=(error as {reason?:string}|null)?.reason;
 const detail=reason && Object.hasOwn(highLevelNotices,reason) ? highLevelNotices[reason] : 'Inbox couldn’t complete HighLevel sign-in.';
 const requestId=(error as {requestId?:string}|null)?.requestId;
 return detail+' You can still sign in with your IONOS mailbox.'+(requestId?' Reference: '+requestId:'');
}

export function requestHighLevelContext(origins:string[],signal:AbortSignal) {
 return new Promise<{encryptedData:string;parentOrigin:string}>((resolve,reject)=>{
  const frames=new Set([window.parent,window.top].filter(Boolean));
  const retryTimers:number[]=[];
  function cleanup() {
   window.clearTimeout(timer);
   retryTimers.forEach(id=>window.clearTimeout(id));
   window.removeEventListener('message',receive);
   signal.removeEventListener('abort',abort);
  }
  function abort() {cleanup();reject(new Error('HighLevel sign-in was interrupted.'));}
  function receive(event:MessageEvent) {
   if (!frames.has(event.source as Window) || !origins.includes(event.origin) ||
       event.data?.message!=='REQUEST_USER_DATA_RESPONSE' || typeof event.data.payload!=='string') return;
   cleanup();
   resolve({encryptedData:event.data.payload,parentOrigin:event.origin});
  }
  function send() {
   for (const frame of frames) {
    if (!frame || frame===window) continue;
    for (const origin of origins) frame.postMessage({message:'REQUEST_USER_DATA'},origin);
   }
  }
  const timer=window.setTimeout(()=>{
   cleanup();
   reject(Object.assign(new Error('HighLevel did not provide a sign-in session.'),{reason:'ghl_timeout'}));
  },6000);
  if (signal.aborted) {abort();return;}
  window.addEventListener('message',receive);
  signal.addEventListener('abort',abort,{once:true});
  send();
  for (const delay of [400,1500,3000]) retryTimers.push(window.setTimeout(send,delay));
 });
}
