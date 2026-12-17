import assert from 'node:assert/strict';
import {test} from 'node:test';

// Route-level check for the update action: immediate index removal for move and delete-forever only.
// Mock mailbox and mock archive store. Synthetic data only.
const env={A2Z_MODE:'live',A2Z_ENABLE_LIVE:'true',IONOS_EMAIL:'mailbox@example.com',IONOS_PASSWORD:'fixture-only'};
const INDEX_ENV={...env,MAIL_INDEX_DATABASE_URL:'postgres://unused.invalid/index',SESSION_SECRET:'fixture-session-key-only-000000000000000000000000000000',
 IONOS_ALLOWED_MAILBOXES:env.IONOS_EMAIL};

async function harness({removeMessage,env:overrides={}}={}) {
 const {createHostedHandler}=await import('../netlify/functions/ionos.mjs');
 const updates=[],removals=[];
 class FakeImap {
  constructor(config){assert.equal(config.auth.user,env.IONOS_EMAIL);}
  on(){}
  async connect(){}
  close(){}
 }
 const handler=createHostedHandler({...INDEX_ENV,...overrides},{
  Imap:FakeImap,
  mailboxFactory:config=>({
   async update(input){updates.push(input);return {ok:true};},
   async mail(){return {email:config.email,mail:[],contacts:[]};},
  }),
  archiveFactory:()=>({removeMessage:removeMessage||(async(email,options)=>{removals.push({email,...options});return 1;})}),
 });
 const call=(action,{body,token}={})=>handler(new Request('https://test.example/.netlify/functions/ionos?action='+action,{
  method:body?'POST':'GET',
  headers:{...(body?{'Content-Type':'application/json'}:{}),...(token?{Authorization:'Bearer '+token}:{})},
  body:body?JSON.stringify(body):undefined,
 }));
 const login=await call('login',{body:{email:env.IONOS_EMAIL,password:env.IONOS_PASSWORD}});
 const {token}=await login.json();
 return {call:(action,opts)=>call(action,{...opts,token}),updates,removals};
}

test('move and delete-forever remove the index row for the signed-in mailbox only', async()=>{
 const {call,removals,updates}=await harness();
 const moved=await call('update',{body:{id:'INBOX:2:7',action:'move',destination:'Archive',email:'attacker@example.test'}});
 assert.equal(moved.status,200);
 assert.deepEqual(await moved.json(),{ok:true});
 const gone=await call('update',{body:{id:'Trash:2:8',action:'delete-forever'}});
 assert.equal(gone.status,200);
 assert.equal(updates.length,2);
 assert.deepEqual(removals,[
  {email:env.IONOS_EMAIL,id:'INBOX:2:7',destination:'Archive'},
  {email:env.IONOS_EMAIL,id:'Trash:2:8'},
 ]);
});

test('read, unread, star and unstar never touch the index', async()=>{
 const {call,removals}=await harness();
 for (const action of ['read','unread','star','unstar']) {
  const response=await call('update',{body:{id:'INBOX:2:7',action}});
  assert.equal(response.status,200);
 }
 assert.deepEqual(removals,[]);
});

test('the update request succeeds when the index store throws, and logs no id or content', async()=>{
 const {call}=await harness({removeMessage:async()=>{throw new Error('connection to secret-host failed INBOX:2:7');}});
 const logged=[];const warn=console.warn,log=console.log,error=console.error;
 const capture=(...args)=>logged.push(args.map(String).join(' '));
 console.warn=capture;console.log=capture;console.error=capture;
 let response;
 try {
  response=await call('update',{body:{id:'INBOX:2:7',action:'delete-forever'}});
 } finally {console.warn=warn;console.log=log;console.error=error;}
 assert.equal(response.status,200);
 assert.deepEqual(await response.json(),{ok:true});
 assert.deepEqual(logged,['[Archive] immediate delete failed']);
 assert.doesNotMatch(logged.join('\n'),/INBOX|secret-host|2:7/);
});

test('a hanging index write cannot delay the reply beyond the 2 s bound', async()=>{
 const {call}=await harness({removeMessage:()=>new Promise(()=>{})});
 const started=Date.now();
 const response=await call('update',{body:{id:'INBOX:2:7',action:'move',destination:'Archive'}});
 const elapsed=Date.now()-started;
 assert.equal(response.status,200);
 assert.ok(elapsed<2600,'reply took '+elapsed+' ms');
});

test('no index database configured means no removal call', async()=>{
 const {createHostedHandler}=await import('../netlify/functions/ionos.mjs');
 const calls=[];
 class FakeImap{on(){}async connect(){}close(){}}
 const handler=createHostedHandler({...env,SESSION_SECRET:INDEX_ENV.SESSION_SECRET,IONOS_ALLOWED_MAILBOXES:env.IONOS_EMAIL},{
  Imap:FakeImap,
  mailboxFactory:()=>({update:async()=>({ok:true})}),
  archiveFactory:()=>({removeMessage:async()=>{calls.push(1);return 1;}}),
 });
 const login=await handler(new Request('https://test.example/.netlify/functions/ionos?action=login',{method:'POST',
  headers:{'Content-Type':'application/json'},body:JSON.stringify({email:env.IONOS_EMAIL,password:env.IONOS_PASSWORD})}));
 const {token}=await login.json();
 const response=await handler(new Request('https://test.example/.netlify/functions/ionos?action=update',{method:'POST',
  headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify({id:'INBOX:2:7',action:'move',destination:'Archive'})}));
 assert.equal(response.status,200);
 assert.deepEqual(calls,[]);
});
