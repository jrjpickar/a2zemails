// Send editable fields in the URL fragment. The browser does not send the
// fragment to Netlify, and the Desk removes it when it opens the booking form.
// Fields the email can pre-fill in the Create New Lead form.
export function deskLeadFields(message, body, project) {
  const text = String(body || message.body || '').slice(0, 30000);
  const labeled = pattern => text.match(pattern)?.[1]?.trim() || '';
  const outgoing = message.folder === 'Sent' || message.previousFolder === 'Sent';
  const person = outgoing ? message.to.split(',')[0] : message.name;
  const email = (outgoing ? person : message.from).match(/[\w.!#$%&'*+/=?^`{|}~-]+@[\w.-]+\.[a-z]{2,}/i)?.[0];
  const display = String(person || '').replace(/<[^>]+>/g, '').replace(/^"|"$/g, '').trim();
  const [firstName, ...rest] = (display.includes('@') ? '' : display).split(/\s+/);
  const phone = text.match(/(?:\+?1[ .-]?)?\(?([2-9]\d{2})\)?[ .-]+(\d{3})[ .-]+(\d{4})\b/);
  const links = (text.match(/https?:\/\/[^\s<>"']+/gi) || []).map(s => s.replace(/[).,;]+$/, ''));
  const dueDate = isoDate(message.due) || leadDueDate(text);
  const type = labeled(/^contact type\s*:\s*(homeowner|general contractor)\b/im);
  const fields = {
    firstName, lastName: rest.join(' '), email,
    companyName: labeled(/^(?:gc company|company name|contractor)\s*:\s*([^\r\n]+)/im) || (!outgoing && message.company),
    phone: phone && '+1' + phone.slice(1).join(''),
    projectName: labeled(/^(?:project(?: name)?|job name)\s*:\s*([^\r\n]+)/im) || project || message.subject.replace(/^(?:(?:re|fw|fwd):\s*)+/i, ''),
    address: labeled(/^(?:job address|project address|site address|job location|project location|address)\s*:\s*([^\r\n]+)/im),
    dueDate,
    temperature: !outgoing && message.temperature,
    contactType: type && (/homeowner/i.test(type) ? 'Homeowner' : 'General Contractor'),
    planhubLink: links.find(s => /^https?:\/\/(?:[\w-]+\.)*planhub\.com(?:\/|$)/i.test(s)),
    photosLink: links.find(s => /^https?:\/\/(?:drive\.google\.com|(?:[\w-]+\.)*(?:dropbox|companycam|box)\.com)\//i.test(s)),
  };
  return Object.fromEntries(Object.entries(fields)
    .filter(([,value]) => typeof value === 'string' && value.trim())
    .map(([key,value]) => [key,value.slice(0,2048)]));
}

// A street address written in running text, such as "Re: Proposal - 123 Main St, Suite 2".
// A bare number cannot sit inside the street name, so "2026 bid 123 Main St" gives 123 Main St.
const streetAddress = /\b\d{1,6}[a-z]?\s+(?:(?!\d+\b)[\w.'’-]+\s+){1,5}?(?:street|st|avenue|ave|road|rd|drive|dr|boulevard|blvd|lane|ln|court|ct|place|pl|parkway|pkwy|highway|hwy|circle|cir|terrace|ter|trail|trl|square|sq|plaza|plz|way)\b\.?(?:,?\s*(?:(?:suite|ste|unit|apt)\.?\s*|#\s*)[\w-]+)?/i;
const deskSubject = /^demo (?:bid|change order)\s*[-–—:]\s*/i;
// The Desk proposal email: "Kindly find the demolition proposal for <address> attached."
const deskSentence = /\b(?:proposal|change order)\s+for\s+(\d[^\r\n]{4,200}?)\s+attached\b/i;

// Mail sorted as General that still reads like a job.
const jobSubject = /\b(?:demo(?:lition)?|bids?|bidding|quotes?|proposals?|estimates?|pricing|plans?|scope|job ?walk|site (?:walk|visit)|project)\b/i;

// What the reader sends to find the email's Estimating Desk opportunity.
// Reads more than the Create New Lead fields do, because nothing is booked from it.
export function deskOpportunityQuery(message, body, project) {
  const fields = deskLeadFields(message, body, project);
  const subject = message.subject.replace(/^(?:(?:re|fw|fwd):\s*)+/i, '').trim();
  const fromDesk = deskSubject.test(subject);
  // Join quoted, wrapped lines so a sentence in a reply still reads as one line.
  const text = String(body || message.body || '').slice(0, 30000).replace(/\s*\r?\n[>\s]*/g, ' ');
  const address = fields.address || subject.match(streetAddress)?.[0] || text.match(deskSentence)?.[1]?.trim() || '';
  if (!project && !address && !fromDesk && !/^(Bid Invitations|Estimating|RFIs & Change Orders)$/.test(message.category || '')
    && !(message.category === 'General' && jobSubject.test(subject))) return undefined;
  return {address, companyName: fields.companyName || '', projectName: (fields.projectName || '').replace(deskSubject, ''),
    ...(fields.email ? {contactEmail: fields.email.toLowerCase()} : {})};
}

const months = ['january','february','march','april','may','june','july','august','september','october','november','december'];
const dueLabel = String.raw`(?:bids?\s+(?:are\s+)?due(?:\s+date)?|bid\s+(?:submission\s+)?(?:date|deadline)|proposals?\s+due|due\s+date|submission\s+deadline|deadline|due)`;
const dueValue = String.raw`(?:(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?,?\s+)?(\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[/-]\d{1,2}[/-]\d{2,4}|[a-z]{3,9}\.?\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4})`;
// "Due: 12/11/2026 12:00 PM PST" (PlanHub), "Bid Due Date: Thursday, December 11, 2026",
// "Bids are due on 12/11/26", "Due date - 2026-12-11". The label must start a line.
const dueLine = new RegExp(String.raw`^[\s*•\-]*` + dueLabel + String.raw`\s*(?:on\s+|by\s+|[:\u2013\u2014-]\s*(?:on\s+|by\s+)?)` + dueValue, 'im');

// YYYY-MM-DD for a real calendar date, else ''.
export function isoDate(value) {
  const match = String(value || '').trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (!match) return '';
  const iso = match[1]+'-'+match[2].padStart(2,'0')+'-'+match[3].padStart(2,'0');
  const date = new Date(iso+'T12:00:00Z');
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(iso) ? iso : '';
}

// The bid due date written in an email body, as YYYY-MM-DD for the date field.
export function leadDueDate(text) {
  const raw = String(text || '').match(dueLine)?.[1];
  if (!raw) return '';
  let match = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (match) return isoDate(raw);
  match = raw.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2}|\d{4})$/);
  if (match) return isoDate((match[3].length===2?'20'+match[3]:match[3])+'-'+match[1]+'-'+match[2]);
  match = raw.match(/^([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/i);
  // "Dec", "Sept" and "December" are months; "Decimal" is not.
  const word = match ? match[1].toLowerCase() : '';
  const month = months.findIndex(name => name.startsWith(word) || (word==='sept' && name==='september'));
  return match && month>=0 ? isoDate(match[3]+'-'+(month+1)+'-'+match[2]) : '';
}

// Kept for deep links; the Inbox now submits the form to its own server.
export function deskLeadUrl(message, body, project, deskUrl = 'https://a2zestimatingdesk.netlify.app/') {
  const url = new URL(deskUrl);
  url.hash = new URLSearchParams({newLead:JSON.stringify(deskLeadFields(message, body, project))}).toString();
  return url.href;
}
