import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {templateSeed} from '../server/campaigns/template-seed.mjs';
import {buildSql} from '../scripts/build-campaign-templates.mjs';
import {buildMessage,checkTemplate,renderTemplate,wordCount} from '../server/campaigns/render.mjs';
import {checkRows,csvCell,detectMapping,normalizeEmail,parseCsv,readPermission} from '../server/campaigns/csv.mjs';
import {estimateCompletion,windowOpen,defaults} from '../server/campaigns/schedule.mjs';
import {checkDomain,domainFailure} from '../server/campaigns/dns-check.mjs';
import {applyMigration} from './migrations.mjs';
import {engine,openDatabase} from './campaign-fixture.mjs';

test('50 starter templates, 10 in each category, follow the writing rules',()=>{
 assert.equal(templateSeed.length,50);
 const groups=templateSeed.reduce((all,item)=>({...all,[item.category]:(all[item.category]||0)+1}),{});
 assert.deepEqual(Object.values(groups),[10,10,10,10,10]);
 for (const field of ['key','name','subject','body']) assert.equal(new Set(templateSeed.map(item=>item[field])).size,50,'unique '+field);
 for (const item of templateSeed) {
  assert.deepEqual(checkTemplate(item),{subject:item.subject,body:item.body},item.key);
  for (const person of [{},{first_name:'Maria',company:'Harbor Builders',city:'Irvine'}]) {
   const {subject,body}=renderTemplate(item,person,'Alex'),words=wordCount(body);
   assert.ok(words>=25&&words<=65,item.key+' has '+words+' words');
   assert.ok(subject.length<=60,item.key+' subject is '+subject.length);
   assert.equal(/\{|\}|undefined|  | ,/.test(subject+body),false,item.key);
   assert.ok((body.match(/\?/g)||[]).length<=1,item.key+' asks one thing');
   assert.equal(/[–—!]|https?:|\$\d|licensed|insured|bonded|guarantee|free |lowest|best |public works|prevailing|\bDIR\b|great (?:meeting|speaking)|as discussed|following up|circle back|hope this|leverage|solutions|seamless/i.test(subject+' '+body),false,item.key+' wording');
  }
 }
});

test('the seed migration matches the template file, is repeatable and keeps admin edits',{skip:!engine,timeout:60000},async()=>{
 assert.equal(await readFile(new URL('../db/007_campaign_templates.sql',import.meta.url),'utf8'),buildSql(),'run node scripts/build-campaign-templates.mjs');
 const pool=await openDatabase();
 await applyMigration(pool,'007_campaign_templates.sql');
 const count=async()=>(await pool.query('SELECT (SELECT count(*)::int FROM a2z_private.campaign_templates) AS templates,(SELECT count(*)::int FROM a2z_private.campaign_template_versions) AS versions')).rows[0];
 assert.deepEqual(await count(),{templates:50,versions:50});
 await pool.query("UPDATE a2z_private.campaign_templates SET name='Edited',active=false,version=2 WHERE seed_key='gc-01'");
 await pool.query("INSERT INTO a2z_private.campaign_template_versions(template_id,version,subject,body) SELECT id,2,'s','b' FROM a2z_private.campaign_templates WHERE seed_key='gc-01'");
 await pool.exec(buildSql());
 assert.deepEqual(await count(),{templates:50,versions:51});
 assert.deepEqual((await pool.query("SELECT name,active,version FROM a2z_private.campaign_templates WHERE seed_key='gc-01'")).rows,[{name:'Edited',active:false,version:2}]);
});

test('CSV parsing handles quotes, line ends and limits',()=>{
 const {headers,rows}=parseCsv('\uFEFFE-mail Address,Company Name,Notes\r\n"a@b.example","Smith, ""Sons""","line one\nline two"\r\n\r\nc@d.example,Plain,\r\n');
 assert.deepEqual(headers,['E-mail Address','Company Name','Notes']);
 assert.deepEqual(rows,[['a@b.example','Smith, "Sons"','line one\nline two'],['c@d.example','Plain','']]);
 assert.deepEqual(detectMapping(headers),{email:0,company:1});
 for (const bad of ['','email\n','email\n"open','x\0y\n1','email\n'+'a@b.example\n'.repeat(5001),'email\n'+'x'.repeat(2*1024*1024)]) assert.throws(()=>parseCsv(bad),TypeError);
 const {contacts}=checkRows({headers:['email','Project Name'],rows:[['A@B.example','Bay\r\nBcc: x@y.example']],mapping:{email:0}});
 assert.deepEqual(contacts[0].custom,{project_name:'Bay Bcc: x@y.example'});
 assert.equal(contacts[0].eligibility,'unconfirmed','an upload is not consent');
 assert.deepEqual(['yes','No','','maybe','unsubscribed'].map(readPermission),['eligible','ineligible','unconfirmed','unconfirmed','ineligible']);
 assert.deepEqual(['<Mail@X.example>','a@b','a b@c.example','a@b.example\nBcc:c@d.example','.a@b.example'].map(normalizeEmail),['mail@x.example','','','','']);
 assert.deepEqual(['=1+1','+1','-1','@x',' =x','plain'].map(csvCell),["'=1+1","'+1","'-1","'@x","' =x",'plain']);
});

test('contact data cannot add markup, headers or new fields to a message',()=>{
 const rendered=renderTemplate({subject:'For {{company}}',body:'Hi {{first_name}}, {{custom.note|none}}'},{company:'Bad\r\nBcc: x@y.example',first_name:'<script>alert(1)</script>',custom:{note:'{{sender_name}}'}},'Alex');
 assert.equal(/[\r\n]/.test(rendered.subject),false);
 assert.match(rendered.body,/\{\{sender_name\}\}/,'braces in contact data stay text');
 const input={id:'11111111-1111-4111-8111-111111111111',mailbox:'a@a2z.example',senderName:'Alex',to:'b@gc.example',rendered,business:'A2Z',address:'100 Example St',unsubscribeUrl:'https://inbox.a2z.example/unsubscribe/x'};
 const message=buildMessage(input);
 assert.equal(message.html.includes('<script>'),false);
 assert.equal(/<img|tracking|pixel/i.test(message.html),false,'no tracking');
 for (const bad of [{to:'b@gc.example\nBcc: c@d.example'},{to:'b@gc.example,c@d.example'},{address:''},{unsubscribeUrl:'http://x.example'}]) assert.throws(()=>buildMessage({...input,...bad}));
});

test('send window and completion estimate use local time',()=>{
 const rules={...defaults},at=value=>windowOpen(rules,Date.parse(value));
 assert.equal(at('2026-01-05T15:59:00Z'),false);assert.equal(at('2026-01-05T16:00:00Z'),true);
 assert.equal(at('2026-01-06T00:00:00Z'),false,'4 PM closes');assert.equal(at('2026-07-06T15:00:00Z'),true,'summer time');assert.equal(at('2026-01-10T18:00:00Z'),false,'Saturday');
 const plan={campaign:{...rules,mode:'now'},mailbox:rules,now:Date.parse('2026-01-09T17:00:00Z')};
 assert.equal(estimateCompletion({...plan,count:26}).slice(0,10),'2026-01-12','25 on Friday, the last on Monday');
 assert.equal(estimateCompletion({...plan,count:1,sentToday:25}).slice(0,10),'2026-01-12');
 assert.equal(estimateCompletion({...plan,count:0}),null);
});

test('domain check separates broken records from lookups that failed',async()=>{
 const missing=async()=>{throw Object.assign(new Error('x'),{code:'ENOTFOUND'});},down=async()=>{throw Object.assign(new Error('x'),{code:'ETIMEOUT'});};
 const none=await checkDomain('a.example',{txt:missing,cname:missing});
 assert.match(domainFailure(none),/SPF.*DMARC/);
 assert.equal(domainFailure(await checkDomain('a.example',{txt:down,cname:down})),'','an outage is unknown, not a failure');
 const good=await checkDomain('a.example',{cname:missing,txt:async name=>name.startsWith('_dmarc')?[['v=DMARC1; p=none']]:name.includes('_domainkey')?[['p=ABC123']]:[['v=spf1 include:_spf-us.ionos.com ~all']]});
 assert.deepEqual([good.spf.status,good.dkim.status,good.dmarc.status],['ok','ok','ok']);
});
