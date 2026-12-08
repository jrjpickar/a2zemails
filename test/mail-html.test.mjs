import test from 'node:test';
import assert from 'node:assert/strict';
import {MAIL_FRAME_SANDBOX,applyFrameStyles,baseCss,hideBrokenImages,buildMailDocument,fitRatio,mailFrameCsp,resolveImage,safeUrl} from '../src/mail-html.mjs';

// DOM cases need jsdom (not a project dependency). Run with it on the path to cover them.
let purify, parse;
try {
 const {JSDOM}=await import('jsdom');
 const {default:createDOMPurify}=await import('dompurify');
 const {window}=new JSDOM('');
 purify=createDOMPurify(window);
 parse=html=>new JSDOM(html).window.document;
} catch {}
const dom={skip:purify?false:'jsdom not installed'};
const png='data:image/png;base64,iVBORw0KGgo=';
const render=(html,options={})=>{
 const result=buildMailDocument(html,{purify,...options});
 return {...result,doc:parse(result.srcdoc)};
};

test('frame sandbox never allows scripts, forms or top navigation', () => {
 assert.doesNotMatch(MAIL_FRAME_SANDBOX,/allow-scripts|allow-forms|allow-top-navigation/);
 assert.match(MAIL_FRAME_SANDBOX,/allow-popups-to-escape-sandbox/);
});

test('CSP blocks script and gates remote images and fonts on the user choice', () => {
 const blocked=mailFrameCsp({remoteImages:false});
 assert.match(blocked,/default-src 'none'/);
 assert.match(blocked,/img-src data:;/);
 assert.doesNotMatch(blocked,/script-src|https:/);
 assert.match(mailFrameCsp({remoteImages:true}),/img-src data: https:/);
});

test('base CSS never forces wrapping or widths that collapse sender tables', () => {
 const css=baseCss('light');
 assert.doesNotMatch(css,/anywhere|!important|table\s*\{/);
 assert.match(css,/overflow-wrap:break-word/);
});

test('image and link URL policy', () => {
 assert.deepEqual(resolveImage('https://cdn.example.test/a.png',{},false),{url:'',remote:true});
 assert.equal(resolveImage('https://cdn.example.test/a.png',{},true).url,'https://cdn.example.test/a.png');
 assert.equal(resolveImage('http://cdn.example.test/a.png',{},true).url,'https://cdn.example.test/a.png','http images upgrade to https');
 assert.deepEqual(resolveImage('http://cdn.example.test/a.png',{},false),{url:'',remote:true});
 assert.equal(resolveImage('http://u:p@cdn.example.test/a.png',{},true).url,'');
 assert.equal(resolveImage('data:image/svg+xml;base64,PHN2Zz4=',{},true).url,'');
 assert.equal(resolveImage(png,{},false).url,png);
 assert.equal(resolveImage('cid:%3CLogo@x%3E',{'logo@x':png},false).url,png);
 assert.equal(resolveImage('/api/delete?all=1',{},true).url,'');
 assert.equal(safeUrl('javascript:alert(1)',['https:']),'');
 assert.equal(safeUrl('https://user:pass@example.test',['https:']),'');
});

test('wide fixed-width mail scales down instead of reflowing', () => {
 assert.equal(fitRatio(600,800),1);
 assert.equal(fitRatio(700,350),0.5);
 assert.equal(fitRatio(200,300),1);
 assert.equal(fitRatio(300,300),1);
 assert.equal(fitRatio(900,0),1);
 assert.equal(fitRatio(2000,500),0.5);
});

test('scripts, handlers, active tags and forms are removed', dom, () => {
 const {doc}=render(`<html><head><meta http-equiv="refresh" content="0;url=https://evil.test"><base href="https://evil.test/"><link rel="stylesheet" href="https://evil.test/x.css"><script>alert(1)</script></head>
  <body onload="alert(1)"><img src="x" onerror="alert(1)"><svg><script>alert(1)</script></svg><iframe src="https://evil.test"></iframe>
  <form action="https://evil.test"><input name="password"><button>Sign in</button></form><a href="javascript:alert(1)">x</a><object data="x"></object></body></html>`);
 assert.equal(doc.querySelectorAll('script,iframe,form,input,object,svg,base,link,meta[http-equiv=refresh]').length,0);
 assert.equal(doc.querySelectorAll('[onload],[onerror]').length,0);
 assert.equal(doc.querySelector('a').hasAttribute('href'),false);
});

test('CSP meta is the first head element and matches remote choice', dom, () => {
 const {doc}=render('<p>Hi</p>',{remoteImages:false});
 const first=doc.head.firstElementChild;
 assert.equal(doc.head.querySelector('meta[http-equiv]').getAttribute('content'),mailFrameCsp({remoteImages:false}));
 assert.ok(first.matches('meta[charset]'));
 assert.ok(first.nextElementSibling.matches('meta[http-equiv="Content-Security-Policy"]'));
});

test('sender stylesheet, classes and layout attributes survive intact', dom, () => {
 const html=`<html><head><style>.preheader{display:none!important}.hero{background:#003366;width:600px}@media (max-width:600px){.col{display:block!important}}</style></head>
  <body bgcolor="#eeeeee" text="#222222"><span class="preheader">Hidden preview</span>
  <table class="hero" width="600" cellpadding="0" cellspacing="0" align="center" style="table-layout:fixed;min-width:600px"><tr><td class="col" valign="top" nowrap style="background:#fff">Cell</td></tr></table></body></html>`;
 const {doc}=render(html);
 const style=[...doc.querySelectorAll('style')].map(item=>item.textContent).join('\n');
 assert.match(style,/\.preheader\{display:none!important\}/);
 assert.match(style,/@media \(max-width:600px\)/);
 const table=doc.querySelector('table.hero');
 assert.equal(table.getAttribute('width'),'600');
 assert.equal(table.getAttribute('cellpadding'),'0');
 assert.match(table.getAttribute('style'),/table-layout:\s*fixed/);
 assert.equal(doc.querySelector('td').hasAttribute('nowrap'),true);
 assert.equal(doc.body.getAttribute('bgcolor'),'#eeeeee');
 assert.equal(doc.body.getAttribute('text'),'#222222');
 assert.ok(doc.querySelector('.preheader'));
});

test('base defaults come before sender styles so the sender wins the cascade', dom, () => {
 const {doc}=render('<html><head><style>body{padding:0}</style></head><body>x</body></html>');
 const styles=[...doc.head.querySelectorAll('style')];
 assert.match(styles[0].textContent,/overflow-wrap:break-word/);
 assert.equal(styles[1].textContent,'body{padding:0}');
});

test('remote images and CSS backgrounds obey the external image choice', dom, () => {
 const html='<table background="https://t.example.test/bg.png"><tr><td style="background:url(https://t.example.test/px.gif)"><img src="https://t.example.test/pixel.gif" width="1" height="1"><img src="http://t.example.test/plain.png" alt="Plain"></td></tr></table>';
 const hidden=render(html,{remoteImages:false});
 assert.equal(hidden.hasRemote,true);
 const [pixel,plain]=hidden.doc.querySelectorAll('img');
 assert.equal(pixel.hasAttribute('src'),false);
 assert.equal(pixel.getAttribute('width'),'1');
 assert.equal(pixel.getAttribute('alt'),'External image');
 assert.equal(plain.hasAttribute('src'),false);
 assert.equal(plain.getAttribute('alt'),'Plain');
 assert.equal(hidden.doc.querySelector('table').hasAttribute('background'),false);
 const shown=render(html,{remoteImages:true});
 assert.equal(shown.doc.querySelector('img').getAttribute('src'),'https://t.example.test/pixel.gif');
 assert.equal(shown.doc.querySelector('img').getAttribute('referrerpolicy'),'no-referrer');
 assert.equal(shown.doc.querySelectorAll('img')[1].getAttribute('src'),'https://t.example.test/plain.png');
 assert.equal(shown.doc.querySelector('table').getAttribute('background'),'https://t.example.test/bg.png');
 assert.equal(render('<p style="background:url(//t.example.test/x)">x</p>').hasRemote,true);
});

test('cid images resolve; svg, relative and unknown sources do not load', dom, () => {
 const {doc}=render(`<img src="cid:logo@x" alt="Logo"><img src="cid:missing@x"><img src="data:image/svg+xml;base64,PHN2Zz4="><img src="/api/mail?id=1"><p>See [cid:Logo@X]</p>`,{images:{'logo@x':png}});
 const images=[...doc.querySelectorAll('img')];
 assert.equal(images[0].getAttribute('src'),png);
 assert.equal(images[0].getAttribute('alt'),'Logo');
 assert.ok(images.slice(1,4).every(image=>!image.hasAttribute('src')));
 assert.equal(images[1].getAttribute('alt'),'Image unavailable');
 assert.equal(images[4].getAttribute('src'),png);
 assert.doesNotMatch(doc.body.textContent,/\[cid:/);
});

test('links open outside the frame; fragments stay; bad schemes lose href', dom, () => {
 const {doc}=render('<a href="https://example.test/bid">Bid</a><a href="mailto:pm@example.test">Mail</a><a href="#top">Top</a><a href="data:text/html,<script>1</script>">D</a><a href="https://u:p@example.test">C</a><a href="relative/path">R</a>');
 const [bid,mail,top,data,creds,relative]=doc.querySelectorAll('a');
 assert.equal(bid.getAttribute('target'),'_blank');
 assert.equal(bid.getAttribute('rel'),'noopener noreferrer');
 assert.equal(mail.getAttribute('href'),'mailto:pm@example.test');
 assert.equal(top.getAttribute('href'),'#top');
 assert.equal(top.hasAttribute('target'),false);
 for (const link of [data,creds,relative]) assert.equal(link.hasAttribute('href'),false);
});

test('dark mode keeps styled mail on its own light canvas', dom, () => {
 assert.equal(render('<p>Plain note</p>',{dark:true}).canvas,'dark');
 assert.equal(render('<table bgcolor="#fff"><tr><td>Styled</td></tr></table>',{dark:true}).canvas,'light');
 assert.equal(render('<p style="color:#000">Styled</p>',{dark:true}).canvas,'light');
 assert.equal(render('<p>Plain</p>',{dark:false}).canvas,'light');
});

test('fragments without html or body still produce a complete document', dom, () => {
 const {srcdoc,doc}=render('Hello <b>there</b>');
 assert.match(srcdoc,/^<!DOCTYPE html>\n<html/);
 assert.equal(doc.body.querySelector('b').textContent,'there');
});

test('frame CSS is re-applied through CSSOM so an inherited host CSP cannot drop it', () => {
 class Sheet {replaceSync(text) {if (text==='bad') throw new Error('bad');this.text=text;}}
 const element=(style)=>({getAttribute:()=>style,style:{cssText:''}});
 const styles=[{textContent:'p.MsoNormal{margin:0}'},{textContent:'bad'},{textContent:'a{color:#00f}'}];
 const styled=[element('font-family:Calibri,sans-serif'),element('color:#333')];
 const doc={adoptedStyleSheets:[],defaultView:{CSSStyleSheet:Sheet},
  querySelectorAll:selector=>selector==='style'?styles:styled};
 applyFrameStyles(doc);
 assert.deepEqual(doc.adoptedStyleSheets.map(sheet=>sheet.text),['p.MsoNormal{margin:0}','a{color:#00f}']);
 assert.deepEqual(styled.map(item=>item.style.cssText),['font-family:Calibri,sans-serif','color:#333']);
 assert.doesNotThrow(()=>applyFrameStyles(null));
});

test('remote images that fail to load are hidden, not shown as broken icons', () => {
 const image=(complete,naturalWidth)=>({complete,naturalWidth,alt:'Icon',style:{visibility:''},setAttribute(name,value){this[name]=value;}});
 const images=[image(true,0),image(true,24),image(false,0)];
 hideBrokenImages({querySelectorAll:()=>images});
 assert.deepEqual(images.map(item=>[item.style.visibility,item.alt]),[['hidden',''],['','Icon'],['','Icon']],'alt text would widen the hidden box');
 assert.doesNotThrow(()=>hideBrokenImages(null));
});
