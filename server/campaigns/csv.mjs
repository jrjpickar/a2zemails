// CSV reading, column mapping and row checks for campaign imports. No network, no storage.
export const MAX_CSV_BYTES=2*1024*1024;
export const MAX_ROWS=5000;
const MAX_COLUMNS=60;

// RFC 4180 parser: quoted fields, doubled quotes, CR, LF or CRLF line ends, optional BOM.
export function parseCsv(input) {
 if (typeof input!=='string'||!input.trim()) throw new TypeError('Choose a CSV file with a header row.');
 if (Buffer.byteLength(input)>MAX_CSV_BYTES) throw new TypeError('The CSV is larger than 2 MB. Split it into smaller files.');
 if (input.includes('\0')) throw new TypeError('This file is not a plain CSV. Export it as CSV UTF-8 and try again.');
 const text=input.replace(/^\uFEFF/,'');
 const rows=[];
 let row=[],cell='',quoted=false,wasQuoted=false;
 const endCell=()=>{row.push(wasQuoted?cell:cell.trim());cell='';wasQuoted=false;};
 const endRow=()=>{endCell();if (row.some(value=>value.trim())) rows.push(row);row=[];
  if (rows.length>MAX_ROWS+1) throw new TypeError('Import up to '+MAX_ROWS.toLocaleString('en-US')+' contacts at a time.');};
 for (let index=0;index<text.length;index++) {
  const char=text[index];
  if (quoted) {
   if (char!=='"') cell+=char;
   else if (text[index+1]==='"') {cell+='"';index++;}
   else quoted=false;
  } else if (char==='"'&&!cell.trim()) {quoted=true;wasQuoted=true;cell='';}
  else if (char===',') endCell();
  else if (char==='\n'||char==='\r') {if (char==='\r'&&text[index+1]==='\n') index++;endRow();}
  else cell+=char;
 }
 if (quoted) throw new TypeError('A quoted field in this CSV never ends. Fix the file and try again.');
 if (cell||row.length) endRow();
 const headers=(rows.shift()||[]).map(value=>value.trim().slice(0,80));
 if (!headers.length||headers.length>MAX_COLUMNS) throw new TypeError('The CSV needs a header row with up to '+MAX_COLUMNS+' columns.');
 if (!rows.length) throw new TypeError('The CSV has a header row but no contacts.');
 return {headers,rows};
}

export const fields=['email','first_name','last_name','company','phone','city','contact_type','source','permission'];
const aliases={
 email:['email','emailaddress','workemail','businessemail','contactemail','primaryemail','mail'],
 first_name:['firstname','first','givenname','fname','contactfirstname'],
 last_name:['lastname','last','surname','familyname','lname','contactlastname'],
 company:['company','companyname','business','businessname','organization','organisation','account','gccompany','contractor'],
 phone:['phone','phonenumber','mobile','cell','telephone','workphone','businessphone'],
 city:['city','town','locality','companycity','businesscity'],
 contact_type:['contacttype','type','category','trade','role'],
 source:['source','leadsource','origin','listsource','sourceurl'],
 permission:['permission','marketingpermission','contacteligibility','eligibility','consent','optin','marketingconsent','subscribed','eligible'],
};
const plain=value=>String(value||'').toLowerCase().replace(/[^a-z0-9]/g,'');

// Returns {field: columnIndex}. Exact alias matches only, first matching column wins.
export function detectMapping(headers) {
 const names=headers.map(plain),mapping={};
 for (const field of fields) {
  for (const alias of aliases[field]) {
   const index=names.indexOf(alias);
   if (index>=0&&!Object.values(mapping).includes(index)) {mapping[field]=index;break;}
  }
 }
 return mapping;
}

export function cleanMapping(input,headers) {
 const mapping={};
 for (const field of fields) {
  const index=input?.[field];
  if (index===undefined||index===null||index===-1||index==='') continue;
  if (!Number.isInteger(index)||index<0||index>=headers.length) throw new TypeError('Choose a column from this CSV for '+field.replace('_',' ')+'.');
  mapping[field]=index;
 }
 if (mapping.email===undefined) throw new TypeError('Choose the column that holds the email address.');
 return mapping;
}

export function normalizeEmail(value) {
 const text=String(value||'').trim().replace(/^mailto:/i,'').replace(/^<|>$/g,'').toLowerCase();
 if (text.length>254) return '';
 const match=/^([a-z0-9!#$%&'*+/=?^_`{|}~.-]{1,64})@((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63})$/.exec(text);
 return match&&!match[1].startsWith('.')&&!match[1].endsWith('.')&&!match[1].includes('..')?text:'';
}
export const normalizeCompany=value=>String(value||'').toLowerCase().replace(/&/g,' and ').replace(/[^a-z0-9 ]+/g,' ')
 .replace(/\b(?:inc|llc|ltd|corp|corporation|co|company|lp|llp)\b/g,' ').replace(/\s+/g,' ').trim().slice(0,120);

const single=(value,limit)=>String(value||'').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g,' ').replace(/\s+/g,' ').trim().slice(0,limit);
const yes=new Set(['yes','y','true','1','optin','optedin','consent','consented','granted','eligible','subscribed','permission','allowed']);
const no=new Set(['no','n','false','0','optout','optedout','unsubscribed','donotcontact','dnc','denied','ineligible','noteligible','notallowed','revoked','donotemail']);

// A blank or unknown value is never read as permission: an admin has to confirm those contacts.
export function readPermission(value) {
 const word=plain(value);
 return no.has(word)?'ineligible':yes.has(word)?'eligible':'unconfirmed';
}

// suppressed: (email,company)=>'' or a reason. Every input row ends up in exactly one bucket.
export function checkRows({headers,rows,mapping,suppressed=()=>'',existing=new Set()}) {
 const used=new Set(Object.values(mapping)),seen=new Set(existing);
 const contacts=[],rejects=[];
 const counts={total:rows.length,valid:0,duplicates:0,invalid:0,suppressed:0,ineligible:0,unconfirmed:0};
 rows.forEach((row,index)=>{
  const read=(field,limit)=>mapping[field]===undefined?'':single(row[mapping[field]],limit);
  const raw=read('email',320),email=normalizeEmail(raw),company=read('company',120);
  const reject=(bucket,reason)=>{counts[bucket]++;rejects.push({row:index+2,email:email||raw,reason,
   data:Object.fromEntries(headers.map((header,at)=>[header||'Column '+(at+1),single(row[at],500)]))});};
  if (!email) return reject('invalid',raw?'Invalid email address':'Missing email address');
  if (seen.has(email)) return reject('duplicates','Duplicate email address');
  seen.add(email);
  const blocked=suppressed(email,company);
  if (blocked) return reject('suppressed','Suppressed: '+blocked);
  const eligibility=readPermission(read('permission',60));
  if (eligibility==='ineligible') return reject('ineligible','Marked as not eligible for marketing email');
  counts.valid++;
  if (eligibility==='unconfirmed') counts.unconfirmed++;
  const custom={};
  headers.forEach((header,at)=>{
   const key=header.toLowerCase().replace(/[^a-z0-9]+/g,'_').replace(/^_|_$/g,'').slice(0,40);
   const value=single(row[at],200);
   if (!used.has(at)&&key&&value&&Object.keys(custom).length<20) custom[key]=value;
  });
  contacts.push({email,first_name:read('first_name',60),last_name:read('last_name',60),company,phone:read('phone',30),city:read('city',60),
   contact_type:read('contact_type',60),source:read('source',200),permission:read('permission',60),eligibility,custom});
 });
 return {contacts,rejects,counts};
}

// Spreadsheet programs run cells that start with these characters, so they are written as text.
export function csvCell(value) {
 let text=String(value??'');
 if (/^[\t\r\n]|^\s*[=+\-@]/.test(text)) text="'"+text;
 return /[",\r\n]/.test(text)?'"'+text.replaceAll('"','""')+'"':text;
}
export function rejectsCsv(rejects) {
 const columns=[...new Set(rejects.flatMap(item=>Object.keys(item.data||{})))];
 return '\uFEFF'+[['Row','Reason',...columns],...rejects.map(item=>[item.row,item.reason,...columns.map(name=>item.data?.[name]??'')])]
  .map(row=>row.map(csvCell).join(',')+'\r\n').join('');
}
