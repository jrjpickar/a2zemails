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
  const date = message.due || labeled(/^(?:bid due(?: date)?|due date|bid deadline)\s*:\s*(\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}\/\d{4})/im);
  const usDate = date.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  const type = labeled(/^contact type\s*:\s*(homeowner|general contractor)\b/im);
  const fields = {
    firstName, lastName: rest.join(' '), email,
    companyName: labeled(/^(?:gc company|company name|contractor)\s*:\s*([^\r\n]+)/im) || (!outgoing && message.company),
    phone: phone && '+1' + phone.slice(1).join(''),
    projectName: labeled(/^(?:project(?: name)?|job name)\s*:\s*([^\r\n]+)/im) || project || message.subject.replace(/^(?:(?:re|fw|fwd):\s*)+/i, ''),
    address: labeled(/^(?:job address|project address|site address|job location|project location|address)\s*:\s*([^\r\n]+)/im),
    dueDate: usDate ? usDate[3]+'-'+usDate[1].padStart(2,'0')+'-'+usDate[2].padStart(2,'0') : date,
    temperature: !outgoing && message.temperature,
    contactType: type && (/homeowner/i.test(type) ? 'Homeowner' : 'General Contractor'),
    planhubLink: links.find(s => /^https?:\/\/(?:[\w-]+\.)*planhub\.com(?:\/|$)/i.test(s)),
    photosLink: links.find(s => /^https?:\/\/(?:drive\.google\.com|(?:[\w-]+\.)*(?:dropbox|companycam|box)\.com)\//i.test(s)),
  };
  return Object.fromEntries(Object.entries(fields)
    .filter(([,value]) => typeof value === 'string' && value.trim())
    .map(([key,value]) => [key,value.slice(0,2048)]));
}

// Kept for deep links; the Inbox now submits the form to its own server.
export function deskLeadUrl(message, body, project, deskUrl = 'https://a2zestimatingdesk.netlify.app/') {
  const url = new URL(deskUrl);
  url.hash = new URLSearchParams({newLead:JSON.stringify(deskLeadFields(message, body, project))}).toString();
  return url.href;
}
