// Charset-tolerant decoding for mail text. imapflow already converts known charsets to UTF-8 for whole
// parts, but raw previews, unknown charsets and mislabeled mail still reach us as bytes.
const named={
 nbsp:' ',amp:'&',lt:'<',gt:'>',quot:'"',apos:"'",lsquo:'‘',rsquo:'’',ldquo:'“',rdquo:'”',
 sbquo:'‚',bdquo:'„',ndash:'–',mdash:'—',hellip:'…',bull:'•',middot:'·',
 copy:'©',reg:'®',trade:'™',deg:'°',plusmn:'±',times:'×',divide:'÷',
 laquo:'«',raquo:'»',euro:'€',pound:'£',cent:'¢',yen:'¥',sect:'§',para:'¶',
 frac12:'½',frac14:'¼',frac34:'¾',shy:'',zwnj:'',zwj:'',ensp:' ',emsp:' ',thinsp:' ',
};

export function decodeEntities(text) {
 return text.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z][a-zA-Z0-9]{1,8}));/g,(whole,dec,hex,name)=>{
  if (name) return named[name]??named[name.toLowerCase()]??whole;
  const code=dec?Number(dec):parseInt(hex,16);
  if (!code||code>0x10ffff||(code>=0xd800&&code<=0xdfff)) return '�';
  return String.fromCodePoint(code);
 });
}

// WHATWG maps latin1 and ascii labels to windows-1252, but some Node builds decode 0x80-0x9F as C1 controls.
const cp1252High='€\x81‚ƒ„…†‡ˆ‰Š‹Œ\x8dŽ\x8f\x90‘’“”•–—˜™š›œ\x9džŸ';
const cp1252Labels=new Set(['windows-1252','cp1252','x-cp1252','iso-8859-1','latin1','l1','iso8859-1','us-ascii','ascii']);
function decodeCp1252(bytes) {
 let out='';
 for (const byte of bytes) out+=byte>=0x80&&byte<=0x9f?cp1252High[byte-0x80]:String.fromCharCode(byte);
 return out;
}

function attempt(bytes,label,fatal,stream) {
 if (cp1252Labels.has(label)) return decodeCp1252(bytes);
 try {return new TextDecoder(label,{fatal,ignoreBOM:false}).decode(bytes,{stream});}
 catch {return null;}
}

// preferred: 'declared' tries the part's charset first (raw bytes); 'utf8' tries UTF-8 first (already converted).
// A strict UTF-8 pass uses streaming mode so a limit that cuts a multi-byte character does not look invalid.
export function decodeText(bytes,charset,{preferred='declared'}={}) {
 const declared=String(charset||'').trim().toLowerCase();
 const order=preferred==='utf8'?['utf-8',declared]:[declared,'utf-8'];
 for (const label of order) {
  if (!label) continue;
  const text=attempt(bytes,label,true,label==='utf-8');
  if (text!==null) return text.replace(/^﻿/,'');
 }
 return attempt(bytes,'windows-1252',false,false).replace(/^﻿/,'');
}
