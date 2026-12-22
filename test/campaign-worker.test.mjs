import test from 'node:test';
import assert from 'node:assert/strict';
import {box,engine,fixture,hour,manager,minute,monday,realPostgres,second,senior} from './campaign-fixture.mjs';
import {beginSending,claimNext,LEASE_MS,markAccepted,recoverLeases} from '../server/campaigns/queue.mjs';
import {smtpOutcome} from '../server/campaigns/worker.mjs';
import {readReply} from '../server/campaigns/signals.mjs';
import {createCampaignWorker} from '../netlify/functions/campaign-worker-background.mjs';
import {createCampaignSchedule} from '../netlify/functions/campaign-worker-scheduled.mjs';
import {runTool,tools} from '../server/intel/tools.mjs';

const options={skip:!engine,timeout:120000};
const people=count=>Array.from({length:count},(_,index)=>'p'+index+'@gc.example');
const smtpError=(responseCode,response,extra={})=>Object.assign(new Error(response),{responseCode,response,...extra});
const states=async(app,id)=>(await app.rows('SELECT state,count(*)::int AS total FROM a2z_private.campaign_recipients WHERE campaign_id=$1 GROUP BY state',[id])).reduce((all,row)=>({...all,[row.state]:row.total}),{});
const campaign=async(app,id)=>(await app.rows('SELECT * FROM a2z_private.campaigns WHERE id=$1',[id]))[0];
async function runFor(app,duration,step=5*minute) {for (const end=app.state.clock.now+duration;app.state.clock.now<end;app.state.clock.now+=step) await app.work();}
// The recipient ID of a sent message, as a receiving server would quote it.
const idOf=message=>/out-([0-9a-f-]{36})/.exec(message.messageId)[1];
const reply=(message,text,extra={})=>readReply({ids:[idOf(message)],headers:'',subject:'Re: '+message.subject,sender:message.to,date:new Date(monday+hour).toISOString(),messageId:'<r-'+idOf(message)+'@gc.example>',inboxId:'INBOX:1:'+idOf(message).slice(0,4),text,...extra});

test('sends each recipient once with the right headers, saves a Sent copy and completes',options,async()=>{
 const app=await fixture();await app.enable();
 const id=await app.draft();await app.launch(id);
 await runFor(app,hour);
 assert.equal(app.state.sent.length,3);
 assert.equal(new Set(app.state.sent.map(message=>message.to)).size,3);
 assert.equal(app.state.copies.length,3);
 const [message]=app.state.sent;
 assert.deepEqual(message.from,{name:'Alex Rivera',address:box});
 assert.match(message.headers['List-Unsubscribe'],/^<https:\/\/inbox\.a2z\.example\/unsubscribe\/[\w-]{32}>$/);
 assert.equal(message.headers['List-Unsubscribe-Post'],'List-Unsubscribe=One-Click');
 assert.match(message.text,/100 Example St, Costa Mesa/);
 assert.match(message.text,/^Hi Maria,/);
 assert.equal((await campaign(app,id)).status,'completed');
 await runFor(app,hour);
 assert.equal(app.state.sent.length,3,'nothing repeats');
});

test('keeps the hourly and daily limits, and the Pacific weekday window',options,async()=>{
 const app=await fixture();await app.enable();
 const id=await app.draft({people:people(60)});
 app.state.clock.now=monday-3*hour;await app.launch(id);
 await runFor(app,2*hour);
 assert.equal(app.state.sent.length,0,'before 8 AM Pacific');
 const at=[];app.state.smtp=async()=>{at.push(app.state.clock.now);return {response:'250'};};
 await runFor(app,24*hour,5*minute);
 assert.equal(at.length,25,'25 on the first day');
 for (const start of at) assert.ok(at.filter(value=>value>=start&&value<start+hour).length<=10,'never more than 10 in an hour');
 assert.ok(at.every(value=>value>=monday-hour&&value<monday+7*hour));
 // Saturday stays quiet.
 app.state.clock.now=Date.parse('2026-01-10T18:00:00Z');await runFor(app,hour);
 assert.equal(at.length,25);
});

test('daily limit is shared by every campaign on the mailbox and follows daylight saving time',options,async()=>{
 const app=await fixture();await app.enable(box,{daily_limit:4,hourly_limit:4});
 for (const name of ['One','Two']) await app.launch(await app.draft({name,people:people(5).map(email=>name.toLowerCase()+email)}));
 await runFor(app,6*hour);
 assert.equal(app.state.sent.length,4);
 // Monday 9 March 2026 is after the clock change: 8 AM Pacific is 15:00 UTC.
 app.state.clock.now=Date.parse('2026-03-09T14:55:00Z');await app.work();
 assert.equal(app.state.sent.length,4);
 app.state.clock.now=Date.parse('2026-03-09T15:00:00Z');await app.work();
 assert.equal(app.state.sent.length,6,'one from each campaign');
});

test('scheduled start waits, drip keeps its interval and an expired campaign stops',options,async()=>{
 const app=await fixture();await app.enable();
 const id=await app.draft({people:people(9),mode:'drip',perInterval:2,intervalMinutes:60,startAt:new Date(monday+hour).toISOString(),expiresAt:new Date(monday+3*hour+minute).toISOString()});
 assert.equal((await app.launch(id)).status,'scheduled');
 await runFor(app,hour);
 assert.equal(app.state.sent.length,0);
 await runFor(app,hour);
 assert.equal(app.state.sent.length,2);
 await runFor(app,2*hour);
 assert.equal(app.state.sent.length,6,'2 at each hour mark up to the end date');
 assert.equal((await campaign(app,id)).status,'expired');
 assert.deepEqual(await states(app,id),{accepted:6,cancelled:3});
});

test('pause, resume, cancel, mailbox disable and global pause stop the next message',options,async()=>{
 const app=await fixture();await app.enable();
 const id=await app.draft({people:people(8)});await app.launch(id);
 const step=async()=>{app.state.clock.now+=10*minute;await app.work();return app.state.sent.length;};
 assert.equal(await step(),1);
 await app.ok(manager,'pause',{id});assert.equal(await step(),1);
 await app.ok(manager,'resume',{id});assert.equal(await step(),2);
 await app.ok(senior,'pause-all',{paused:true});assert.equal(await step(),2);
 await app.ok(senior,'pause-all',{paused:false});assert.equal(await step(),3);
 await app.ok(senior,'admin-mailbox',{email:box,enabled:false});assert.equal(await step(),3);
 await app.ok(senior,'admin-mailbox',{email:box,enabled:true});assert.equal(await step(),4);
 app.state.inactive.add(box);assert.equal(await step(),4,'removed from Team access');
 app.state.inactive.delete(box);
 assert.equal((await campaign(app,id)).status,'paused');
 assert.equal((await app.call(manager,'resume',{id,reviewed:true})).status,403,'an automatic pause needs an administrator');
 assert.equal((await app.call(senior,'resume',{id})).status,400);
 await app.ok(senior,'resume',{id,reviewed:true});assert.equal(await step(),5);
 assert.equal((await app.call(manager,'cancel',{id})).status,400);
 assert.equal((await app.ok(manager,'cancel',{id,confirm:true})).stopped,3);
 assert.equal(await step(),5);
});

test('last checks run after the claim: a pause or a new suppression still stops the message',options,async()=>{
 const app=await fixture();await app.enable();
 const id=await app.draft();await app.launch(id);
 const owner='00000000-0000-4000-8000-000000000001',now=app.state.clock.now;
 const claim=await claimNext(app.db,{mailbox:box,owner,now});
 await app.ok(manager,'suppress-add',{kind:'email',value:claim.recipient.email});
 assert.equal(await beginSending(app.db,{...claim,owner,now}),false);
 assert.equal((await app.rows('SELECT state FROM a2z_private.campaign_recipients WHERE id=$1',[claim.recipient.id]))[0].state,'skipped');
 const next=await claimNext(app.db,{mailbox:box,owner,now});
 await app.ok(manager,'pause',{id});
 assert.equal(await beginSending(app.db,{...next,owner,now}),false);
 const [row]=await app.rows('SELECT state,attempts FROM a2z_private.campaign_recipients WHERE id=$1',[next.recipient.id]);
 assert.deepEqual(row,{state:'queued',attempts:0});
 assert.equal((await app.rows('SELECT * FROM a2z_private.campaign_sends')).length,0,'unused slots go back');
});

test('overlapping workers never send the same recipient twice or pass the limit',options,async()=>{
 const app=await fixture();await app.enable(box,{hourly_limit:50,daily_limit:50});
 await app.launch(await app.draft({people:people(40),mode:'drip',perInterval:50,intervalMinutes:5}));
 app.state.smtp=async()=>{await new Promise(resolve=>setTimeout(resolve,3));return {response:'250'};};
 await Promise.all(Array.from({length:6},()=>app.work()));
 assert.equal(app.state.sent.length,40);
 assert.equal(new Set(app.state.sent.map(message=>message.to)).size,40);
 const limited=await fixture();await limited.enable(box,{hourly_limit:7});
 await limited.launch(await limited.draft({people:people(30),mode:'drip',perInterval:50,intervalMinutes:5}));
 await Promise.all(Array.from({length:6},()=>limited.work()));
 assert.equal(limited.state.sent.length,7,realPostgres?'real row locks':'single connection');
});

test('restart: a claimed message is queued again, a message in SMTP is checked and never resent alone',options,async()=>{
 const app=await fixture();await app.enable();
 const id=await app.draft();await app.launch(id);
 const owner='00000000-0000-4000-8000-000000000001',now=app.state.clock.now;
 const first=await claimNext(app.db,{mailbox:box,owner,now});
 await recoverLeases(app.db,{mailbox:box,now:now+LEASE_MS-1});
 assert.equal((await states(app,id)).claimed,1,'a live lease is left alone');
 await recoverLeases(app.db,{mailbox:box,now:now+LEASE_MS+1});
 assert.deepEqual(await states(app,id),{queued:3});
 // The old worker wakes up late: it lost its lease and cannot start.
 assert.equal(await beginSending(app.db,{...first,owner,now:now+LEASE_MS+2}),false);
 app.state.clock.now+=10*minute;
 const again=await claimNext(app.db,{mailbox:box,owner,now:app.state.clock.now});
 assert.equal(await beginSending(app.db,{...again,owner,now:app.state.clock.now}),true);
 await app.ok(manager,'pause',{id});
 app.state.clock.now+=10*minute;await app.work();
 assert.equal((await states(app,id)).uncertain,1);
 app.state.clock.now+=31*minute;await app.work();
 assert.equal((await states(app,id)).review,1,'no proof: a person decides');
 assert.equal(app.state.sent.length,0);
 await markAccepted(app.db,{...again,owner,now:app.state.clock.now});
 assert.equal((await states(app,id)).review,1,'a late worker cannot overwrite the result');
 await app.ok(manager,'resolve',{recipient:again.recipient.id,decision:'resend'});
 await app.ok(manager,'resume',{id});await runFor(app,hour);
 assert.equal(app.state.sent.length,3);
 assert.ok(app.state.sent.some(message=>idOf(message)===again.recipient.id),'same Message-ID');
});

test('a lost SMTP answer is settled from the Sent folder without a second message',options,async()=>{
 const app=await fixture();await app.enable();
 const id=await app.draft({people:['a@gc.example']});await app.launch(id);
 app.state.smtp=async message=>{app.state.sentCopies.add(message.messageId);throw Object.assign(new Error('Connection closed'),{code:'ECONNECTION',command:'DATA'});};
 let tries=0;const smtp=app.state.smtp;app.state.smtp=async message=>{tries++;return smtp(message);};
 await app.work();
 assert.deepEqual(await states(app,id),{uncertain:1});
 app.state.clock.now+=5*minute;await app.work();
 assert.deepEqual(await states(app,id),{accepted:1});
 assert.equal(tries,1);
});

test('temporary errors back off and stop after 5 tries, permanent errors are never retried',options,async()=>{
 const app=await fixture();await app.enable();
 const id=await app.draft({people:['slow@gc.example']});await app.launch(id);
 const at=[];app.state.smtp=async()=>{at.push(app.state.clock.now);throw smtpError(451,'451 4.3.0 Try later');};
 await runFor(app,7*hour);
 assert.equal(at.length,5);
 const gaps=at.slice(1).map((value,index)=>value-at[index]);
 assert.ok(gaps.every((gap,index)=>!index||gap>gaps[index-1]),'each wait is longer');
 assert.deepEqual(await states(app,id),{failed:1});
 const other=await fixture();await other.enable();
 const bad=await other.draft({people:['gone@gc.example']});await other.launch(bad);
 let tries=0;other.state.smtp=async()=>{tries++;throw smtpError(550,'550 5.1.1 User unknown',{command:'RCPT TO'});};
 await runFor(other,2*hour);
 assert.equal(tries,1);
 assert.deepEqual((await other.rows('SELECT value,reason FROM a2z_private.campaign_suppressions')),[{value:'gone@gc.example',reason:'bounce'}]);
});

test('SMTP errors are read correctly',()=>{
 const kind=error=>smtpOutcome(error).kind;
 assert.equal(kind(smtpError(450,'450 Mail send limit exceeded')),'rate');
 assert.equal(kind(smtpError(535,'535 Authentication credentials invalid')),'auth');
 assert.equal(kind(smtpError(550,'550 5.7.26 DMARC policy failed')),'systemic');
 assert.equal(kind(smtpError(554,'554 5.7.1 Blocked')),'permanent');
 assert.equal(smtpOutcome(smtpError(554,'554 5.7.1 Recipient rejected')).badAddress,false);
 assert.equal(kind(smtpError(550,'550 mailbox unavailable. Sender address is not allowed',{command:'MAIL FROM'})),'sender');
 assert.equal(smtpOutcome(smtpError(550,'550 5.1.1 User unknown',{command:'RCPT TO'})).badAddress,true);
 assert.equal(kind(Object.assign(new Error('x'),{code:'ECONNREFUSED'})),'transient');
 assert.equal(kind(Object.assign(new Error('x'),{code:'ETIMEDOUT'})),'uncertain');
});

test('repeated sign-in failures, rate limits and authentication failures pause the mailbox',options,async()=>{
 for (const [error,setup,pattern] of [['auth',app=>{app.state.verify=async()=>{throw smtpError(535,'535 bad');};},/sign-in 3 times/],
  ['rate',app=>{app.state.smtp=async()=>{throw smtpError(450,'450 Mail send limit exceeded');};},/sending limit 3 times/]]) {
  const app=await fixture();await app.enable();
  const id=await app.draft();await app.launch(id);setup(app);
  await app.work();
  assert.equal((await campaign(app,id)).status,'running',error+': the first failure only waits');
  await runFor(app,5*hour);
  const row=await campaign(app,id);
  assert.equal(row.status,'paused');assert.match(row.pause_reason,pattern);
  assert.equal((await states(app,id)).queued,3,'recipients keep their turn');
 }
 const app=await fixture();await app.enable();
 const id=await app.draft();await app.launch(id);
 app.state.smtp=async()=>{throw smtpError(550,'550 5.7.26 Unauthenticated email, DMARC failed');};
 await app.work();
 assert.match((await campaign(app,id)).pause_reason,/DMARC/);
 assert.equal((await app.rows('SELECT * FROM a2z_private.campaign_suppressions')).length,0,'the recipient is not to blame');
 const broken=await fixture();await broken.enable();
 const two=await broken.draft();await broken.launch(two);
 broken.state.dns={spf:{status:'fail',detail:'No SPF record.'}};broken.state.clock.now+=25*hour;await broken.work();
 assert.match((await campaign(broken,two)).pause_reason,/SPF/);
 assert.equal(broken.state.sent.length,0);
});

test('hard bounces at 2% and a first complaint pause the campaign; after review only new ones count',options,async()=>{
 const app=await fixture();await app.enable(box,{hourly_limit:50,daily_limit:200});
 const id=await app.draft({people:people(60),mode:'drip',perInterval:50,intervalMinutes:60});await app.launch(id);
 await app.work();
 assert.equal(app.state.sent.length,50);
 const bounce=(message,status='5.1.1')=>({id:'out-'+idOf(message),date:new Date(monday).toISOString(),recipients:[{address:message.to,action:status[0]==='5'?'failed':'delayed',status,detail:'user unknown'}]});
 app.state.inbox[box]={reports:[bounce(app.state.sent[0],'4.4.1')]};
 app.state.clock.now+=5*minute;await app.work();
 assert.equal((await campaign(app,id)).status,'running','a soft bounce does not pause');
 app.state.inbox[box]={reports:[bounce(app.state.sent[1])]};
 app.state.clock.now+=5*minute;await app.work();
 let row=await campaign(app,id);
 assert.equal(row.status,'paused');assert.match(row.pause_reason,/Hard bounces reached 2\.0%/);
 await app.ok(senior,'resume',{id,reviewed:true});
 app.state.clock.now+=5*minute;await app.work();
 assert.equal((await campaign(app,id)).status,'running','the reviewed bounce does not pause it again');
 app.state.inbox[box]={complaints:[{ids:[idOf(app.state.sent[2])],date:new Date(monday).toISOString()}]};
 app.state.clock.now+=5*minute;await app.work();
 row=await campaign(app,id);
 assert.equal(row.status,'paused');assert.match(row.pause_reason,/complaint/);
 const reasons=await app.rows('SELECT value,reason FROM a2z_private.campaign_suppressions ORDER BY reason');
 assert.deepEqual(reasons.map(item=>item.reason),['bounce','complaint']);
 const stats=(await app.ok(manager,'campaign',{id})).stats;
 assert.deepEqual([stats.softBounces,stats.hardBounces,stats.complaints],[1,1,1]);
});

test('delivery reports already filed by the inbox still count',options,async()=>{
 const app=await fixture();await app.enable();
 const id=await app.draft();await app.launch(id);await app.work();
 const [message]=app.state.sent;
 app.state.saved[box]={['out-'+idOf(message)]:{updatedAt:new Date(monday).toISOString(),recipients:{[message.to]:{action:'delivered',status:'2.0.0'}}}};
 app.state.clock.now+=5*minute;await app.work();
 assert.equal((await app.ok(manager,'campaign',{id})).stats.delivered,1);
});

test('replies link to the campaign, stop other queued mail and can be classified by a person or the assistant',options,async()=>{
 const app=await fixture();await app.enable();
 const id=await app.draft();await app.launch(id);await runFor(app,20*minute);
 assert.equal(app.state.sent.length,3);
 const later=await app.draft({name:'Later',people:['a@gc.example','b@gc.example','c@gc.example','d@gc.example']});await app.launch(later);
 await app.ok(manager,'pause',{id:later});
 const [a,b,c]=app.state.sent;
 app.state.inbox[box]={replies:[reply(a,'Yes, please send your bid for our Irvine remodel.'),reply(b,'Please remove me from your list.'),reply(c,'I am away.',{headers:'Auto-Submitted: auto-replied\n'})]};
 await app.work();
 const {replies}=await app.ok(manager,'replies');
 assert.deepEqual(Object.fromEntries(replies.map(item=>[item.email,item.classification])),{[a.to]:'needs_review',[b.to]:'unsubscribe',[c.to]:'out_of_office'});
 const queued=await app.rows('SELECT email FROM a2z_private.campaign_recipients WHERE campaign_id=$1 AND state=\'queued\' ORDER BY email',[later]);
 assert.deepEqual(queued.map(row=>row.email),['c@gc.example','d@gc.example'],'a reply and an unsubscribe stop later mail, an auto-reply does not');
 const ctx={email:box,campaignPool:app.pool,env:{}};
 const listed=await runTool(ctx,'campaign_list_replies',{classification:'needs_review'});
 assert.equal(listed.replies.length,1);
 await runTool(ctx,'campaign_classify_reply',{messageId:listed.replies[0].messageId,classification:'bid_opportunity'});
 await assert.rejects(runTool({...ctx,email:second},'campaign_classify_reply',{messageId:listed.replies[0].messageId,classification:'interested'}),/not a reply to one of your campaigns/);
 assert.equal(tools.find(tool=>tool.name==='campaign_classify_reply').kind,'write');
 await app.ok(manager,'won',{recipient:listed.replies[0].recipientId,won:true});
 const stats=(await app.ok(manager,'campaign',{id})).stats;
 assert.deepEqual([stats.replies,stats.positiveReplies,stats.bidOpportunities,stats.jobsWon],[2,1,1,1]);
 // Reading the same message again changes nothing.
 app.state.inbox[box]={replies:[reply(a,'Yes, please send your bid for our Irvine remodel.')]};await app.work();
 assert.equal((await app.ok(manager,'replies')).replies.find(item=>item.email===a.to).classification,'bid_opportunity');
});

test('replies sent to a separate reply-to mailbox are linked too',options,async()=>{
 const app=await fixture();await app.enable(box,{replyTo:second});
 const id=await app.draft();await app.launch(id);await app.work();
 assert.equal(app.state.sent[0].replyTo,second);
 app.state.inbox[second]={replies:[reply(app.state.sent[0],'Call me.')]};
 await app.work();
 const {replies:[linked]}=await app.ok(manager,'replies');
 assert.deepEqual([linked.mailbox,linked.inboxMailbox],[box,second]);
 assert.equal((await runTool({email:second,campaignPool:app.pool,env:{}},'campaign_list_replies',{})).replies.length,1,'the assistant on that mailbox sees it');
});

test('one broken mailbox does not stop campaigns on another',options,async()=>{
 const app=await fixture();await app.enable();
 await app.ok(senior,'admin-mailbox',{email:second,enabled:true,senderName:'A2Z',confirmEmail:second});
 const templates=[{id:await app.template()}];
 const one=await app.draft({templates}),two=await app.draft({actor:senior,mailbox:second,templates,people:['x@gc.example']});
 await app.launch(one);await app.launch(two,{actor:senior});
 app.state.scanError[box]=new Error('IMAP down');
 const results=await app.work();
 assert.equal(results.find(item=>item.email===box).status,'failed');
 assert.equal(results.find(item=>item.email===second).sent,1);
 assert.equal(app.state.sent[0].to,'x@gc.example');
 assert.match((await app.ok(senior,'overview')).mailboxes.find(item=>item.email===box).scanError,/could not be read/);
});

test('nothing goes out while the unsubscribe page is down, and a second failure pauses',options,async()=>{
 const app=await fixture();await app.enable();
 const id=await app.draft();await app.launch(id);
 app.state.health=false;await app.work();
 assert.equal((await campaign(app,id)).status,'running');
 await app.work();
 assert.match((await campaign(app,id)).pause_reason,/unsubscribe page/);
 assert.equal(app.state.sent.length,0);
});

test('worker endpoints need the schedule token and tolerate a missing migration',async()=>{
 const env={A2Z_MODE:'live',URL:'https://inbox.a2z.example',MAIL_INDEX_DATABASE_URL:'postgres://fixture',BID_DRY_RUN_TOKEN:'fixture-schedule-token-000000000000000'};
 let runs=0;
 const worker=createCampaignWorker(env,{run:async()=>{runs++;throw Object.assign(new Error('x'),{code:'42P01'});},directoryFactory:()=>({})});
 const request=token=>new Request('https://inbox.a2z.example/',{method:'POST',headers:token?{authorization:'Bearer '+token}:{}});
 assert.equal((await worker(request())).status,401);assert.equal(runs,0);
 assert.equal((await worker(request(env.BID_DRY_RUN_TOKEN))).status,204);assert.equal(runs,1);
 const calls=[];
 const schedule=createCampaignSchedule(env,{fetcher:async(url,init)=>{calls.push([String(url),init.headers.Authorization]);return {ok:true,status:202};}});
 assert.equal((await schedule()).status,202);
 assert.deepEqual(calls,[['https://inbox.a2z.example/.netlify/functions/campaign-worker-background','Bearer '+env.BID_DRY_RUN_TOKEN]]);
 assert.equal((await createCampaignSchedule({...env,MAIL_INDEX_DATABASE_URL:''},{fetcher:()=>assert.fail()})()).status,204);
});

// Regression tests from the independent review.
test('one malformed email cannot stop a mailbox or hide the opt-out behind it',options,async()=>{
 const app=await fixture();await app.enable();
 const id=await app.draft();await app.launch(id);await app.work();
 const [message]=app.state.sent;
 app.state.inbox[box]={replies:[reply(message,'bad\u0000 text',{messageId:'<nul@gc.example>'}),reply(message,'x',{date:'not a date',messageId:'<date@gc.example>'}),reply(message,'Unsubscribe')]};
 assert.equal((await app.work())[0].status,'ok');
 assert.deepEqual(await app.rows('SELECT value,reason FROM a2z_private.campaign_suppressions'),[{value:message.to,reason:'unsubscribe'}]);
});

test('nothing goes out when the reply-to mailbox cannot be read, and it is read before sending',options,async()=>{
 const app=await fixture();
 app.state.noPassword.add(second);await app.enable();
 assert.match((await app.call(senior,'admin-mailbox',{email:box,replyTo:second})).body.error,/password/);
 app.state.noPassword.delete(second);await app.ok(senior,'admin-mailbox',{email:box,replyTo:second});
 const id=await app.draft();await app.launch(id);
 app.state.scanError[second]=new Error('IMAP down');
 assert.match((await app.work())[0].detail,/Replies go to estimating/);
 assert.equal(app.state.sent.length,0);
 delete app.state.scanError[second];await app.work();
 const [message]=app.state.sent;
 // The address changes later. Replies to the earlier message are still read at the old one.
 await app.ok(senior,'admin-mailbox',{email:box,replyTo:''});
 app.state.inbox[second]={replies:[reply(message,'Remove me')],complaints:[{ids:[idOf(message)],date:new Date(monday).toISOString()}]};
 app.state.clock.now+=5*minute;await app.work();
 assert.equal((await app.ok(manager,'replies')).replies[0].classification,'unsubscribe');
 assert.match((await campaign(app,id)).pause_reason,/complaint/);
 assert.equal(app.state.sent.length,1,'the complaint in the reply-to inbox stops the same run');
 app.state.noPassword.add(second);
 await app.ok(senior,'resume',{id,reviewed:true});await app.work();
 assert.match((await campaign(app,id)).pause_reason,/Replies go to estimating.*password/);
});

test('an incident saved just before a crash still pauses the next run',options,async()=>{
 const app=await fixture();await app.enable();
 const id=await app.draft();await app.launch(id);await app.work();
 await app.rows('UPDATE a2z_private.campaign_recipients SET complained_at=$1 WHERE id=$2',[new Date(monday).toISOString(),idOf(app.state.sent[0])]);
 app.state.clock.now+=5*minute;await app.work();
 assert.equal((await campaign(app,id)).status,'paused');
 assert.equal(app.state.sent.length,1);
});

test('a complaint during a manual pause still needs an administrator',options,async()=>{
 const app=await fixture();await app.enable();
 const id=await app.draft();await app.launch(id);await app.work();
 await app.ok(manager,'pause',{id});
 app.state.inbox[box]={complaints:[{ids:[idOf(app.state.sent[0])],date:new Date(monday).toISOString()}]};await app.work();
 assert.equal((await app.ok(manager,'campaign',{id})).needsReview,true);
 assert.equal((await app.call(manager,'resume',{id,reviewed:true})).status,403);
 assert.equal((await app.call(senior,'resume',{id})).status,400);
 await app.ok(senior,'resume',{id,reviewed:true});
});

test('mail that did arrive is still matched after a person chose skip or resend',options,async()=>{
 for (const decision of ['skip','resend']) {
  const app=await fixture();await app.enable();
  const id=await app.draft({people:['a@gc.example','b@gc.example']});await app.launch(id);
  let first;app.state.smtp=async message=>{first||=message;throw Object.assign(new Error('closed'),{code:'ESOCKET'});};
  await app.work();await app.ok(manager,'pause',{id});
  app.state.clock.now+=31*minute;await app.work();
  await app.ok(manager,'resolve',{recipient:idOf(first),decision});
  app.state.inbox[box]={replies:[reply(first,'Please unsubscribe me.')]};await app.work();
  const [row]=await app.rows('SELECT state,unsubscribed_at FROM a2z_private.campaign_recipients WHERE id=$1',[idOf(first)]);
  assert.equal(row.state,'accepted',decision);assert.ok(row.unsubscribed_at);
  app.state.smtp=async()=>({response:'250'});await app.ok(manager,'resume',{id});await runFor(app,hour);
  assert.deepEqual(app.state.sent.map(message=>message.to),['b@gc.example'],'no second copy');
 }
});

test('opt-out wording is recognized without blocking people who want a bid',()=>{
 const type=text=>readReply({text,headers:'',subject:'Re: Demolition'}).classification;
 for (const text of ['STOP','Stop.\nBob Ray\n555-0100','unsubscribe please','Please remove me from your list','Take us off this list.','Do not contact us again','Please stop sending me these','We no longer wish to receive these.','Remove']) assert.equal(type(text),'unsubscribe',text);
 for (const text of ['Stop by the office Tuesday and pick up the plans.','Yes, send a price. Please remove this wall and the ceiling grid.','Please take this as our invitation to bid.','Remove the storefront and flooring only.','Can you take us through your price?',"Don't send the crew before Monday."]) assert.equal(type(text),'needs_review',text);
});

test('an unsubscribe reply blocks the recipient, and a forged sender cannot block strangers',options,async()=>{
 const app=await fixture();await app.enable();
 const id=await app.draft();await app.launch(id);await app.work();
 const [message]=app.state.sent;
 app.state.inbox[box]={replies:[reply(message,'unsubscribe',{sender:'ceo@other.example',messageId:'<1@x>'}),reply(message,'unsubscribe',{sender:'colleague@gc.example',messageId:'<2@x>'})]};
 await app.work();
 assert.deepEqual((await app.rows('SELECT value,reason FROM a2z_private.campaign_suppressions ORDER BY value')).map(row=>row.value+' '+row.reason),[message.to+' unsubscribe','colleague@gc.example manual']);
 await app.ok(senior,'suppress-remove',{kind:'email',value:'colleague@gc.example'});
});

test('a refused sender pauses the mailbox and leaves recipients alone',options,async()=>{
 const app=await fixture();await app.enable();
 const id=await app.draft();await app.launch(id);
 app.state.smtp=async()=>{throw smtpError(550,'550 mailbox unavailable. Sender address is not allowed',{command:'MAIL FROM'});};
 await app.work();
 assert.match((await campaign(app,id)).pause_reason,/refused this mailbox as the sender/);
 assert.deepEqual(await states(app,id),{queued:3});
 assert.equal((await app.rows('SELECT * FROM a2z_private.campaign_suppressions')).length,0);
});

test('eligibility covers only the list the administrator saw',options,async()=>{
 const app=await fixture();await app.enable();
 const id=await app.draft(),{listKey}=await app.ok(senior,'campaign',{id});
 app.state.clock.now+=1000;
 await app.ok(manager,'import',{id,csv:app.csv(['x@gc.example','y@gc.example','z@gc.example']),mapping:{email:0}});
 assert.equal((await app.call(senior,'confirm',{id,confirm:true,basis:'ok',listKey})).status,409);
});
