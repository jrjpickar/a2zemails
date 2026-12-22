import {mcpMailboxLogin} from '../../server/mcp-mail-auth.mjs';
import {createIonosMailbox,ionosConfig} from '../../server/ionos.mjs';
import {MailboxSwitchError,resolveMailboxSwitch} from '../../server/mailbox-roles.mjs';
import {teamDirectory} from '../../server/team-directory.mjs';
import {commandCenterStats} from '../../src/model.mjs';

const reply=(body,status=200,headers={})=>Response.json(body,{status,headers:{'Cache-Control':'no-store','X-Content-Type-Options':'nosniff',...headers}});

export function createCommandCenterHandler(env,makeMailbox=createIonosMailbox,directoryFactory=teamDirectory) {
 return async request=>{
  if (request.method!=='GET') return reply({error:'Method not allowed'},405);
  const login=mcpMailboxLogin(env,request,'MCP_COMMAND_CENTER_TOKEN');
  if (login.status) return reply({error:login.status===401?'Unauthorized':'Command Center integration is unavailable.'},login.status);
  let {email,password}=login;
  // X-A2Z-Mailbox: the signed-in person's own mailbox, under the same Team access rules as the mail feed. The mailbox
  // that was opened is echoed. A refusal is returned. It never falls back to the default mailbox (MCP_IONOS_EMAIL).
  const requested=(request.headers.get('x-a2z-mailbox')||'').trim().toLowerCase();
  if (requested&&requested!==email) {
   try {({email,password}=await resolveMailboxSwitch(env,directoryFactory(env),{email,password},requested));}
   catch (error) {
    if (error instanceof MailboxSwitchError) return reply({error:error.message,code:'mailbox_switch'},error.status);
    console.warn('[MCP] Mailbox access check could not complete.');
    return reply({error:'Command Center integration is unavailable.'},503);
   }
  }
  try {
   const mailbox=makeMailbox(ionosConfig({...env,A2Z_ENABLE_LIVE:'true',IONOS_EMAIL:email,IONOS_PASSWORD:password}));
   const {mail}=await mailbox.mail({includeTrash:false});
   return reply({stats:commandCenterStats(mail),asOf:new Date().toISOString(),coverage:'recent_mail'},200,requested?{'X-A2Z-Mailbox':email}:{});
  } catch {
   console.warn('[MCP] Command Center mailbox could not be read.');
   return reply({error:'Could not load Command Center stats.'},502);
  }
 };
}
export default createCommandCenterHandler(process.env);
export const config={path:'/api/mcp/command-center',rateLimit:{windowLimit:12,windowSize:60,aggregateBy:['ip','domain']}};
