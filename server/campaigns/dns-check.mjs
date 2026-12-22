import {resolveCname,resolveTxt} from 'node:dns/promises';

// Domain authentication. 'fail' means DNS answered and the record is missing or broken.
// A lookup problem is 'unknown' and never counts as a pass or a failure.
const absent=error=>['ENOTFOUND','ENODATA'].includes(error?.code);
const ionosSelectors=['s1-ionos','s2-ionos','s42582890'];

export async function checkDomain(domain,{txt=resolveTxt,cname=resolveCname}={}) {
 const records=async name=>{
  try {return (await txt(name)).map(parts=>parts.join(''));}
  catch(error) {if (absent(error)) return [];return null;}
 };
 const [root,policy,keys]=await Promise.all([records(domain),records('_dmarc.'+domain),Promise.all(ionosSelectors.map(async selector=>{
  const name=selector+'._domainkey.'+domain;
  if ((await records(name))?.some(value=>/\bp=[A-Za-z0-9+/]/.test(value))) return true;
  try {return (await cname(name)).length>0;} catch {return false;}
 }))]);
 const spf=root?.filter(value=>/^v=spf1(?:\s|$)/i.test(value));
 const dmarc=policy?.filter(value=>/^v=DMARC1\b/i.test(value));
 return {
  spf:!spf?{status:'unknown',detail:'The SPF lookup did not finish.'}:spf.length!==1?{status:'fail',detail:spf.length?'More than one SPF record.':'No SPF record.'}:
   /ionos|perfora|kundenserver|1and1/i.test(spf[0])?{status:'ok',detail:'SPF includes IONOS.'}:{status:'warn',detail:'SPF exists but does not name IONOS. Check that IONOS may send for this domain.'},
  dkim:keys.some(Boolean)?{status:'ok',detail:'An IONOS DKIM key is published.'}:{status:'unknown',detail:'No DKIM key found under the usual IONOS names. Check DKIM in IONOS.'},
  dmarc:!dmarc?{status:'unknown',detail:'The DMARC lookup did not finish.'}:dmarc.length!==1?{status:'fail',detail:dmarc.length?'More than one DMARC record.':'No DMARC record.'}:{status:'ok',detail:'DMARC is published.'},
 };
}
export const domainFailure=dns=>['spf','dkim','dmarc'].filter(name=>dns?.[name]?.status==='fail').map(name=>name.toUpperCase()+': '+dns[name].detail).join(' ');
