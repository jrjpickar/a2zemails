import {createHash,timingSafeEqual} from 'node:crypto';

const digest=value=>createHash('sha256').update(value).digest();

// mailbox (optional): another allowed mailbox to act on, for proposal drafts a senior admin saves for a teammate.
// It must be in IONOS_ALLOWED_MAILBOXES and have its own entry in GHL_IONOS_MAILBOX_PASSWORDS. The bearer token still gates it.
export function mcpMailboxLogin(env,request,tokenName,mailbox='') {
 const token=env[tokenName];
 const fallback=env.MCP_IONOS_EMAIL?.trim().toLowerCase();
 const requested=typeof mailbox==='string'?mailbox.trim().toLowerCase():'';
 if (requested&&!/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(requested)) return {status:400};
 const email=requested||fallback;
 const allowed=(env.IONOS_ALLOWED_MAILBOXES||'').split(',').map(value=>value.trim().toLowerCase());
 if (env.A2Z_MODE!=='live'||!token||token.length<32||!email||!allowed.includes(email)) return {status:503};
 const authorization=request.headers.get('authorization')||'';
 if (!timingSafeEqual(digest(authorization),digest('Bearer '+token))) return {status:401};
 let password=email===fallback?env.MCP_IONOS_PASSWORD:undefined;
 if (!password) {
  try {
   const mapping=JSON.parse(env.GHL_IONOS_MAILBOX_PASSWORDS||'{}');
   password=Object.entries(mapping).find(([key])=>key.trim().toLowerCase()===email)?.[1];
  } catch {}
 }
 return typeof password==='string'&&password?{email,password}:{status:503};
}
