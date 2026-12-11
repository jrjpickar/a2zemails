// Mailbox roles and the profile switcher rules.
// SENIOR_ADMIN_EMAILS: open any mailbox. ADMIN_EMAILS: open any mailbox except a senior admin's.
// Everyone else: their own mailbox only. Senior wins when an address is in both lists.

const listFrom = value => (value||'').split(',').map(entry=>entry.trim().toLowerCase()).filter(Boolean);
const clean = email => String(email||'').trim().toLowerCase();

export const roles = ['senior','admin','user'];

export function seniorAdmins(env) {
 return new Set([...listFrom(env.SENIOR_ADMIN_EMAILS),...listFrom(env.SENIOR_ADMIN_EMAIL)]);
}

export function mailboxAdmins(env) {
 const seniors = seniorAdmins(env);
 return new Set([...listFrom(env.ADMIN_EMAILS),...listFrom(env.ADMIN_EMAIL)].filter(email=>!seniors.has(email)));
}

export function roleOf(env,email) {
 const address = clean(email);
 if (seniorAdmins(env).has(address)) return 'senior';
 if (mailboxAdmins(env).has(address)) return 'admin';
 return 'user';
}

export const roleLabel = role => role==='senior'?'Senior admin':role==='admin'?'Admin':'Member';

// True when actor may open target's mailbox. Same address is always allowed.
export function canOpenMailbox(env,actor,target) {
 const from = clean(actor), to = clean(target);
 if (!from || !to) return false;
 if (from===to) return true;
 const actorRole = roleOf(env,from);
 if (actorRole==='senior') return true;
 if (actorRole==='admin') return roleOf(env,to)!=='senior';
 return false;
}

function envPasswords(env) {
 try {
  return new Map(Object.entries(JSON.parse(env.GHL_IONOS_MAILBOX_PASSWORDS||'{}')||{})
   .filter(([,value])=>typeof value==='string'&&value).map(([email,value])=>[clean(email),value]));
 } catch { return new Map(); }
}

// Password for a mailbox the server opens on someone's behalf: Team access saved password, then GHL_IONOS_MAILBOX_PASSWORDS.
// Never returned to a browser or a caller.
export async function storedMailboxPassword(env,directory,email) {
 const address = clean(email);
 const saved = await directory?.credential(address).catch(()=>null);
 return saved || envPasswords(env).get(address) || null;
}

// Mailboxes the actor can switch to, for the switcher menu. No secrets.
export async function switchableMailboxes(env,directory,actor) {
 const self = clean(actor);
 const passwords = envPasswords(env);
 const actorRole=(await directory.access(self)).role||roleOf(env,self);
 const users = await directory.list();
 return users
  .filter(user=>user.status==='active'&&(user.email===self||actorRole==='senior'||(actorRole==='admin'&&(user.role||roleOf(env,user.email))!=='senior')))
  .map(user=>({email:user.email,name:user.name,role:user.role||roleOf(env,user.email),self:user.email===self,
   ready:user.email===self||Boolean(user.ghlSaved||passwords.has(user.email))}))
  .sort((a,b)=>Number(b.self)-Number(a.self)||a.name.localeCompare(b.name));
}

export class MailboxSwitchError extends Error {
 constructor(message,status) { super(message); this.status=status; this.code='mailbox_switch'; }
}

// Resolves the mailbox a request should open. Returns {email,password} for the target.
// Throws MailboxSwitchError (403 not allowed, 409 no saved password) so callers never fall back silently.
export async function resolveMailboxSwitch(env,directory,actorLogin,requested) {
 const target = clean(requested);
 if (!target || target===clean(actorLogin.email)) return actorLogin;
 if (!/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/u.test(target) || target.length>254) throw new MailboxSwitchError('Choose a full mailbox address.',400);
 const [actorAccess,access]=await Promise.all([directory.access(actorLogin.email),directory.access(target)]);
 const actorRole=actorAccess.role||roleOf(env,actorLogin.email);
 const targetRole=access.role||roleOf(env,target);
 if (actorRole!=='senior' && !(actorRole==='admin'&&targetRole!=='senior')) throw new MailboxSwitchError('You do not have access to that mailbox.',403);
 if (!access.allowed) throw new MailboxSwitchError('That mailbox is not active in Team access.',403);
 const password = await storedMailboxPassword(env,directory,target);
 if (!password) throw new MailboxSwitchError('Save this mailbox password in Team access before switching to it.',409);
 return {email:target,password};
}
