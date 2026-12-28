// Bounded, read-only probes against the Desk's existing duplicate matcher.
// Keep the original query first so its exact matches retain priority.
const words=value=>value.normalize('NFKC').replace(/[’']/g,'').replace(/&/g,' and ').replace(/[^\p{L}\p{N}#\s-]/gu,' ').replace(/\s+/g,' ').trim();
const streetWords={st:'street',rd:'road',ave:'avenue',av:'avenue',blvd:'boulevard',dr:'drive',ln:'lane',ct:'court',cir:'circle',pkwy:'parkway',hwy:'highway',pl:'place',ter:'terrace',n:'north',s:'south',e:'east',w:'west'};
const addressKey=value=>words(value).replace(/\b(st|rd|ave|av|blvd|dr|ln|ct|cir|pkwy|hwy|pl|ter|n|s|e|w)\b/gi,word=>streetWords[word.toLowerCase()]);
const companyKey=value=>words(value).replace(/\b(?:incorporated|corporation|limited|inc|corp|llc|ltd)\b\s*$/gi,'').trim();
const projectKey=value=>words(value).replace(/^(?:(?:re|fwd?|itb|rfp|rfq)\s+|invitation to bid\s+|bid invitation\s+|request for (?:proposal|quote)\s+)+/gi,'').trim();

export function duplicateQueries(query) {
 const normalized={address:addressKey(query.address),companyName:companyKey(query.companyName),projectName:projectKey(query.projectName)};
 const firstLine=query.address.split(',')[0].replace(/\s+(?:suite|ste|unit|apt|apartment|floor|fl|bldg|building)\b.*$|\s*#\s*[\w-]+.*$/i,'').trim();
 const expandedStreet=addressKey(firstLine);
 const street=expandedStreet.match(/^\d+[\w-]*\s+.+?\b(?:street|road|avenue|boulevard|drive|lane|court|circle|parkway|highway|place|terrace)\b(?:\s+(?:north|south|east|west))?/i)?.[0]||firstLine;
 const candidates=[
  {query,broader:false},
  {query:normalized,broader:false},
  ...(street&&street!==query.address?[{query:{...normalized,address:addressKey(street)},broader:true}]:[]),
  ...(normalized.projectName?[{query:{...normalized,address:'',companyName:''},broader:true}]:[]),
 ];
 const seen=new Set();
 return candidates.filter(item=>{
  const key=JSON.stringify(item.query).toLowerCase();
  if (seen.has(key)) return false;
  seen.add(key);return true;
 }).slice(0,4);
}

const strength={same_address_company:0,same_address:1,same_building:2,same_project_name:3,same_contact:4,similar_name:5};
export function mergeDuplicateMatches(responses,limit=20) {
 const found=new Map();
 for (const {matches,broader} of responses) for (const raw of matches) {
  if (!raw||typeof raw!=='object') continue;
  // A street-only match must not claim the same unit or the same bid.
  const match=broader&&['same_address_company','same_address'].includes(raw.reason)?{...raw,reason:'same_building'}:raw;
  const key=match.id?JSON.stringify([match.source||'',match.id]):JSON.stringify([match.name,match.address,match.company]);
  const previous=found.get(key);
  if (!previous||(strength[match.reason]??9)<(strength[previous.reason]??9)) found.set(key,match);
 }
 return [...found.values()].sort((a,b)=>(strength[a.reason]??9)-(strength[b.reason]??9)).slice(0,limit);
}
