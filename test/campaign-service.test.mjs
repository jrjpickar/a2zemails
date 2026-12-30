import test from 'node:test';
import assert from 'node:assert/strict';
import {admin,box,engine,env,fixture,hour,manager,member,minute,monday,second,senior} from './campaign-fixture.mjs';
import {createHostedHandler} from '../netlify/functions/ionos.mjs';
import {createUnsubscribeHandler} from '../netlify/functions/campaign-unsubscribe.mjs';
import {teamDirectory} from '../server/team-directory.mjs';

const options={skip:!engine,timeout:120000};

test('mailboxes start disabled and only a senior admin can change campaign settings',options,async()=>{
 const app=await fixture();
 const first=await app.ok(senior,'admin-get');
 assert.equal(first.mailboxes.length,6);
 assert.ok(first.mailboxes.every(item=>item.enabled===false),'every mailbox starts disabled');
 assert.deepEqual([first.mailboxes[0].daily_limit,first.mailboxes[0].hourly_limit,first.mailboxes[0].days,first.mailboxes[0].start_minute,first.mailboxes[0].end_minute,first.mailboxes[0].timezone],[25,10,[1,2,3,4,5],480,960,'America/Los_Angeles']);
 assert.equal(JSON.stringify(first).includes('fixture-password'),false,'no credential reaches the browser');
 for (const op of ['admin-get','admin-settings','admin-mailbox','admin-manager','pause-all']) for (const actor of [admin,manager,member]) {
  assert.equal((await app.call(actor,op,{email:box,enabled:true})).status,403,op+' for '+actor);
 }
 for (const op of ['overview','templates','save','suppressions','replies','launch']) assert.equal((await app.call(member,op)).status,403,op);
 assert.deepEqual(await app.ok(member,'access'),{ready:true,canManage:false,admin:false,senior:false});
 assert.equal((await app.call(senior,'constructor')).status,404);
});

test('a primary business mailbox needs its address typed before it can send',options,async()=>{
 const app=await fixture();
 for (const email of [second,senior,admin]) {
  assert.match((await app.call(senior,'admin-mailbox',{email,enabled:true,senderName:'A2Z'})).body.error,/primary business mailbox/);
 }
 await app.ok(senior,'admin-mailbox',{email:second,enabled:true,senderName:'A2Z',confirmEmail:second});
 await app.ok(senior,'admin-mailbox',{email:box,enabled:true,senderName:'A2Z'});
 app.state.noPassword.add(member);
 assert.match((await app.call(senior,'admin-mailbox',{email:member,enabled:true,senderName:'A2Z'})).body.error,/password/);
 assert.equal((await app.call(senior,'admin-mailbox',{email:box,daily_limit:401})).status,400,'above the provider limit');
 assert.equal((await app.call(senior,'admin-mailbox',{email:box,hourly_limit:51})).status,400);
 assert.equal((await app.call(senior,'admin-mailbox',{email:box,senderName:'A2Z\r\nBcc: x@y.example'})).status,400,'no header injection');
 assert.equal((await app.call(senior,'admin-mailbox',{email:box,replyTo:'other@gmail.example'})).status,400,'reply-to stays in the inbox');
});

test('a manager works only with the mailboxes they were given',options,async()=>{
 const app=await fixture();await app.enable();
 await app.ok(senior,'admin-mailbox',{email:second,enabled:true,senderName:'A2Z',confirmEmail:second});
 const templates=[{id:await app.template()}];
 assert.equal((await app.call(manager,'save',{name:'x',mailbox:second,templates})).status,403);
 const hidden=(await app.ok(senior,'save',{name:'Private',mailbox:second,templates})).id;
 for (const op of ['campaign','preview','launch','delete-draft','cancel','rejected-csv','resume']) assert.equal((await app.call(manager,op,{id:hidden,confirm:true})).status,404,op);
 assert.equal((await app.ok(manager,'overview')).campaigns.length,0);
 assert.equal((await app.ok(senior,'overview')).campaigns.length,1);
 await app.ok(senior,'admin-manager',{email:manager,remove:true});
 assert.equal((await app.call(manager,'overview')).status,403,'removal applies at once');
});

test('import removes duplicates, bad, suppressed and ineligible rows and explains each one',options,async()=>{
 const app=await fixture();await app.enable();
 await app.ok(manager,'suppress-add',{kind:'email',value:'Stop@GC.example'});
 await app.ok(manager,'suppress-add',{kind:'company',value:'Blocked Builders, Inc.'});
 await app.ok(manager,'suppress-add',{kind:'domain',value:'nodomain.example'});
 const id=await app.draft({people:[['One@GC.example','=cmd()','Good Co','Irvine','yes'],['one@gc.example','Dup','Good Co','Irvine','yes'],['not-an-email','Bad','X','Y','yes'],
  ['stop@gc.example','S','X','Y','yes'],['p@blocked.example','P','Blocked Builders LLC','Y','yes'],['q@nodomain.example','Q','Z','Y','yes'],['no@gc.example','N','X','Y','no'],['two@gc.example','T','X','Y','']]});
 const detail=await app.ok(manager,'campaign',{id});
 const {total,valid,duplicates,invalid,suppressed,ineligible,unconfirmed}=detail.campaign.importSummary;
 assert.deepEqual({total,valid,duplicates,invalid,suppressed,ineligible,unconfirmed},{total:8,valid:2,duplicates:1,invalid:1,suppressed:3,ineligible:1,unconfirmed:1});
 const file=await app.ok(manager,'rejected-csv',{id});
 assert.equal(file.csv.trim().split('\r\n').length,7);
 assert.match(file.csv,/Suppressed: manual \(company\)/);
 assert.equal(/(?:^|,)=/m.test(file.csv),false,'no spreadsheet formula');
 // Importing again replaces the list.
 const text=app.csv(['new@gc.example']);
 await app.ok(manager,'import',{id,csv:text,mapping:{email:0}});
 assert.deepEqual((await app.ok(manager,'campaign',{id})).recipients.map(row=>row.email),['new@gc.example']);
});

test('launch needs an administrator eligibility check, the exact count and full setup',options,async()=>{
 const app=await fixture();await app.enable();
 const id=await app.draft();
 assert.equal((await app.call(manager,'launch',{id,recipients:3})).status,400,'no confirmation');
 assert.match((await app.call(manager,'launch',{id,confirm:true,recipients:3})).body.error,/administrator must confirm/);
 assert.equal((await app.call(manager,'confirm',{id,confirm:true,basis:'me'})).status,403,'a manager cannot confirm eligibility');
 assert.equal((await app.call(senior,'confirm',{id,confirm:true,basis:''})).status,400);
 await app.confirm(id,'Opted in on our form');
 assert.equal((await app.call(manager,'launch',{id,confirm:true,recipients:99})).status,409,'count must match the review');
 app.state.dns={spf:{status:'fail',detail:'No SPF record.'}};
 await app.rows('UPDATE a2z_private.campaign_mailboxes SET dns=NULL');
 assert.match((await app.call(manager,'launch',{id,confirm:true,recipients:3})).body.error,/SPF/);
 app.state.dns={spf:{status:'ok'},dkim:{status:'unknown'},dmarc:{status:'ok'}};
 await app.rows('UPDATE a2z_private.campaign_mailboxes SET dns=NULL');
 await app.ok(senior,'pause-all',{paused:true});
 assert.equal((await app.call(manager,'launch',{id,confirm:true,recipients:3})).status,409);
 await app.ok(senior,'pause-all',{paused:false});
 // New contacts cancel the earlier confirmation.
 await app.ok(manager,'add-contacts',{id,contacts:[{address:'d@gc.example',name:'Dan Lee',companyName:'Lee Co'},{address:'a@gc.example',name:'Again'}]});
 assert.match((await app.call(manager,'launch',{id,confirm:true,recipients:4})).body.error,/administrator must confirm/);
 assert.deepEqual(await app.launch(id),{status:'running',recipients:4});
 assert.equal((await app.call(manager,'save',{id,name:'x',mailbox:box})).status,409,'locked after launch');
 assert.equal((await app.call(manager,'launch',{id,confirm:true,recipients:4})).status,409,'cannot launch twice');
 const actions=(await app.rows('SELECT action FROM a2z_private.campaign_events')).map(row=>row.action);
 for (const action of ['create','import','confirm-eligibility','launch','settings','mailbox-enable','manager-set','template-save','pause-all','resume-all']) assert.ok(actions.includes(action),action+' is audited');
 await assert.rejects(app.rows('DELETE FROM a2z_private.campaign_events'),/audit log/);
});

test('sending stays off without CAMPAIGN_SENDING_ENABLED or a mailing address',options,async()=>{
 const off=await fixture({overrides:{env:{CAMPAIGN_SENDING_ENABLED:''}}});await off.enable();
 const id=await off.draft();
 await off.confirm(id);
 assert.match((await off.call(manager,'launch',{id,confirm:true,recipients:3})).body.error,/turned off/);
 assert.match((await off.call(manager,'test',{id,confirm:true,to:manager})).body.error,/turned off/);
 const app=await fixture();await app.enable();
 await app.rows("UPDATE a2z_private.campaign_settings SET mailing_address=''");
 const other=await app.draft();
 await app.confirm(other);
 assert.match((await app.call(manager,'launch',{id:other,confirm:true,recipients:3})).body.error,/mailing address/);
});

test('test email goes only to an active A2Z mailbox, needs confirmation and uses a send slot',options,async()=>{
 const app=await fixture();await app.enable(box,{hourly_limit:1});
 const id=await app.draft();
 assert.equal((await app.call(manager,'test',{id,to:manager})).status,400);
 assert.equal((await app.call(manager,'test',{id,confirm:true,to:'a@gc.example'})).status,400,'not a recipient');
 await app.ok(manager,'test',{id,confirm:true,to:manager});
 assert.equal(app.state.sent.length,1);
 assert.equal(app.state.sent[0].to,manager);
 assert.match(app.state.sent[0].subject,/^\[Test\] /);
 assert.match(app.state.sent[0].headers['List-Unsubscribe'],/\/unsubscribe\/test>$/);
 assert.equal((await app.call(manager,'test',{id,confirm:true,to:manager})).status,429,'counted under the hourly limit');
});

test('templates keep versions, block unsafe content and are edited by administrators only',options,async()=>{
 const app=await fixture();await app.enable();
 const id=await app.template('Intro','Hi {{first_name}}, one.');
 for (const bad of [{subject:'Re: hello',body:'x'},{subject:'Hi\nBcc: a@b.example',body:'x'},{subject:'Hi',body:'<img src=x onerror=1>'},{subject:'Hi',body:'{{password}}'},{subject:'Hi',body:'{{first_name'}]) {
  assert.equal((await app.call(senior,'template-save',{name:'Bad',...bad})).status,400,JSON.stringify(bad));
 }
 assert.equal((await app.call(manager,'template-save',{id,name:'Intro',subject:'s',body:'b'})).status,403);
 assert.equal((await app.call(manager,'template-active',{id,active:false})).status,403);
 assert.deepEqual(await app.ok(senior,'template-save',{id,name:'Intro',subject:'New {{company}}',body:'Two.'}),{id,version:2});
 assert.equal((await app.rows('SELECT body FROM a2z_private.campaign_template_versions WHERE template_id=$1 ORDER BY version',[id])).map(row=>row.body).join('|'),'Hi {{first_name}}, one.|Two.');
 const copy=await app.ok(senior,'template-duplicate',{id});
 assert.notEqual(copy.id,id);
 await app.ok(senior,'template-active',{id,active:false});
 assert.equal((await app.call(manager,'save',{name:'x',mailbox:box,templates:[{id}]})).status,400,'disabled template');
 const preview=await app.ok(manager,'template-preview',{subject:'Hello {{company}}',body:'Hi {{first_name}} in {{city}}'});
 assert.equal(preview.fallback.body,'Hi there in your area');
});

test('rotation is saved per recipient with its version and cannot change after launch',options,async()=>{
 const app=await fixture();await app.enable();
 const people=Array.from({length:12},(_,index)=>'p'+index+'@gc.example');
 const one=await app.template('One'),two=await app.template('Two');
 const count=async id=>(await app.rows('SELECT template_id,template_version,count(*)::int AS total FROM a2z_private.campaign_recipients WHERE campaign_id=$1 GROUP BY 1,2',[id])).reduce((all,row)=>({...all,[row.template_id]:row.total}),{});
 const weighted=await app.draft({people,templates:[{id:one,weight:3},{id:two,weight:1}],rotation:'weighted'});await app.launch(weighted);
 assert.deepEqual(await count(weighted),{[one]:9,[two]:3});
 const random=await app.draft({people,templates:[{id:one},{id:two}],rotation:'random'});await app.launch(random);
 assert.deepEqual(await count(random),{[one]:6,[two]:6});
 const robin=await app.draft({people,templates:[{id:one},{id:two}],rotation:'round_robin'});await app.launch(robin);
 const order=await app.rows('SELECT template_id,template_version FROM a2z_private.campaign_recipients WHERE campaign_id=$1 ORDER BY position',[robin]);
 assert.ok(order.every((row,index)=>row.template_id===(index%2?two:one)&&row.template_version===1));
 await assert.rejects(app.rows('UPDATE a2z_private.campaign_recipients SET template_id=$1 WHERE campaign_id=$2',[one,robin]),/cannot change/);
 // An edit makes version 2, but queued messages keep version 1.
 await app.ok(senior,'template-save',{id:one,name:'One',subject:'Changed',body:'Changed text.'});
 await app.work();
 assert.ok(app.state.sent.length>0&&app.state.sent.every(message=>message.subject!=='Changed'));
 assert.equal((await app.call(manager,'save',{name:'x',mailbox:box,rotation:'single',templates:[{id:one},{id:two}]})).status,400);
});

test('unsubscribe page needs a POST, saves for every mailbox and reports a database fault',options,async()=>{
 const app=await fixture();await app.enable();
 const id=await app.draft();await app.launch(id);
 const other=await app.draft({name:'Second',people:['a@gc.example','z@gc.example']});await app.launch(other);
 const [row]=await app.rows("SELECT unsubscribe_token AS token FROM a2z_private.campaign_recipients WHERE campaign_id=$1 AND email='a@gc.example'",[id]);
 const page=createUnsubscribeHandler(env,{db:app.db,alarm:app.state.alarm}),url='https://inbox.a2z.example/unsubscribe/';
 const shown=await page(new Request(url+row.token));
 assert.equal(shown.status,200);
 assert.equal((await shown.text()).includes('a@gc.example'),false,'address is not shown');
 assert.equal((await app.rows('SELECT * FROM a2z_private.campaign_suppressions')).length,0,'opening the link changes nothing');
 const done=await page(new Request(url+row.token,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:'List-Unsubscribe=One-Click'}));
 assert.equal(done.status,200);
 assert.equal((await page(new Request(url+row.token,{method:'POST'}))).status,200,'repeat is fine');
 const states=await app.rows("SELECT state FROM a2z_private.campaign_recipients WHERE email='a@gc.example'");
 assert.deepEqual(states.map(item=>item.state),['skipped','skipped'],'both campaigns drop the address');
 assert.equal((await app.call(senior,'suppress-remove',{kind:'email',value:'a@gc.example'})).status,409,'an unsubscribe is permanent');
 assert.equal((await page(new Request(url+'x'.repeat(32),{method:'POST'}))).status,404);
 assert.equal((await page(new Request(url+'health'))).status,200);
 const broken=createUnsubscribeHandler(env,{alarm:app.state.alarm,db:{tx:async()=>{throw new Error('down');},query:async()=>{throw new Error('down');}}});
 assert.equal((await broken(new Request(url+row.token,{method:'POST'}))).status,503);
 assert.equal((await broken(new Request(url+'health'))).status,503);
 await app.work();
 assert.deepEqual((await app.rows('SELECT DISTINCT status FROM a2z_private.campaigns')).map(item=>item.status),['paused'],'a lost unsubscribe pauses everything');
 assert.equal(app.state.sent.length,0);
});

test('schedule preview shows completion time and warns when the end date comes first',options,async()=>{
 const app=await fixture();await app.enable();
 const people=Array.from({length:60},(_,index)=>'p'+index+'@gc.example');
 const id=await app.draft({people,mode:'drip',perInterval:5,intervalMinutes:30,expiresAt:new Date(monday+24*hour).toISOString()});
 const preview=await app.ok(manager,'preview',{id});
 assert.equal(preview.sendable,60);
 // 25 a day: Monday, Tuesday, then the last 10 on Wednesday.
 assert.equal(preview.estimate.slice(0,10),'2026-01-07');
 assert.equal(preview.endsBeforeDone,true);
 assert.equal((await app.call(manager,'save',{name:'x',mailbox:box,expiresAt:new Date(monday-minute).toISOString()})).status,400);
});

test('unmeasured results are null, measured zero is zero',options,async()=>{
 const app=await fixture();await app.enable();
 const id=await app.draft();await app.launch(id);
 let stats=(await app.ok(manager,'campaign',{id})).stats;
 assert.equal(stats.accepted,0);assert.equal(stats.hardBounces,null);assert.equal(stats.replies,null);assert.equal(stats.delivered,null);
 app.state.clock.now+=5*minute;await app.work();
 stats=(await app.ok(manager,'campaign',{id})).stats;
 assert.equal(stats.accepted,1);assert.equal(stats.hardBounces,0);assert.equal(stats.replies,0);assert.equal(stats.delivered,null,'SMTP acceptance is not delivery');
 const overview=await app.ok(manager,'overview');
 assert.equal(overview.mailboxes[0].sentToday,1);assert.equal(overview.mailboxes[0].remainingToday,24);
 assert.ok(overview.campaigns[0].estimate);
 assert.equal(overview.templates[0].stats.accepted,1);
});

test('the hosted endpoint requires a session, same origin and campaign permission',options,async()=>{
 const seen=[];
 class Imap {on(){} async connect(){} close(){}}
 const store=()=>({async get(){return null;},async getWithMetadata(){return null;},async setJSON(){return {modified:true};}});
 const live={...env,IONOS_ALLOWED_MAILBOXES:member,SENIOR_ADMIN_EMAILS:senior};
 const handler=createHostedHandler(live,{Imap,directoryFactory:value=>teamDirectory(value,{storeFactory:store,ttl:0}),adminFactory:()=>({record:async()=>{}}),
  campaignsFactory:()=>({run:async(actor,input)=>{seen.push([actor,input.op]);return {status:403,body:{error:'no'}};}})});
 const url='https://inbox.a2z.example/api?action=';
 const post=(action,body,headers={})=>handler(new Request(url+action,{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(body)}));
 assert.equal((await post('campaigns',{op:'overview'})).status,401);
 const {token}=await (await post('login',{email:member,password:'fixture'})).json();
 const auth={authorization:'Bearer '+token};
 assert.equal((await post('campaigns',{op:'overview'},{...auth,origin:'https://evil.example'})).status,403);
 assert.equal(seen.length,0);
 assert.equal((await post('campaigns',{op:'overview'},{...auth,'x-a2z-mailbox':senior})).status,403);
 assert.deepEqual(seen,[[member,'overview']],'the signed-in person is checked, not the switched mailbox');
});

test('campaign files respect mailbox access, limits and launch lock',options,async()=>{
 const app=await fixture();await app.enable();
 const id=await app.draft({people:['a@gc.example']});
 const file={id,filename:'plans.pdf',content:Buffer.from('sample').toString('base64')};
 assert.equal((await app.call(member,'attachment-add',file)).status,403);
 const added=await app.ok(manager,'attachment-add',file);
 const detail=await app.ok(manager,'campaign',{id});
 assert.equal(detail.campaign.attachments[0].filename,'plans.pdf');
 assert.equal(detail.campaign.attachments[0].content,undefined);
 await app.ok(manager,'test',{id,to:senior,confirm:true});
 assert.equal(app.state.sent.at(-1).attachments[0].content.toString(),'sample');
 await app.ok(manager,'attachment-remove',{id,attachment:added.id});
 assert.equal((await app.call(manager,'attachment-remove',{id,attachment:added.id})).status,404);
 await app.ok(manager,'attachment-add',file);
 assert.equal((await app.call(manager,'attachment-add',{...file,content:Buffer.alloc(3*1024*1024).toString('base64')})).status,400);
 await app.launch(id);
 assert.equal((await app.call(manager,'attachment-add',file)).status,409);
 await app.work();
 assert.equal(app.state.sent.at(-1).attachments[0].filename,'plans.pdf');
});

test('sender name can be changed or cleared for enabled campaigns',options,async()=>{
 const app=await fixture();await app.enable();
 const id=await app.draft({people:['a@gc.example']});
 await app.ok(senior,'admin-mailbox',{email:box,enabled:true,senderName:''});
 await app.ok(manager,'test',{id,to:senior,confirm:true});
 assert.equal(app.state.sent.at(-1).from,box);
 await app.launch(id);
 await app.work();
 assert.equal(app.state.sent.at(-1).from,box);
 await app.ok(senior,'admin-mailbox',{email:box,enabled:true,senderName:'Estimating Team'});
 const data=await app.ok(senior,'admin-get');
 assert.equal(data.mailboxes.find(item=>item.email===box).senderName,'Estimating Team');
 assert.equal((await app.call(senior,'admin-mailbox',{email:box,senderName:'Bad\r\nBcc: x@y.example'})).status,400);
});
