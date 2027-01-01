// Convert Pacific wall time to UTC using the zone's offset on the target date.
const formatter=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Los_Angeles',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
function parts(value) {
 const fields=Object.fromEntries(formatter.formatToParts(value).filter(p=>p.type!=='literal').map(p=>[p.type,Number(p.value)]));
 return fields;
}
const stamp=p=>Date.UTC(p.year,p.month-1,p.day,p.hour||0,p.minute||0,p.second||0);
export function followUpDate(sentAt,businessDays,time='09:00') {
 const date=new Date(sentAt);
 if (!Number.isFinite(date.getTime())||!Number.isInteger(businessDays)||businessDays<1||businessDays>60||!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new TypeError('Choose 1–60 business days and a valid time.');
 const local=parts(date);
 const day=new Date(Date.UTC(local.year,local.month-1,local.day));
 let left=businessDays;
 while (left) {day.setUTCDate(day.getUTCDate()+1);if (day.getUTCDay()!==0&&day.getUTCDay()!==6) left--;}
 const [hour,minute]=time.split(':').map(Number);
 const target=Date.UTC(day.getUTCFullYear(),day.getUTCMonth(),day.getUTCDate(),hour,minute);
 // For a missing spring-forward time, advance to the first valid minute after the gap.
 let guess=target;
 for (let i=0;i<4;i++) {
  const delta=target-stamp(parts(new Date(guess)));
  if (!delta) return new Date(guess).toISOString();
  guess+=delta;
 }
 for (let i=0;i<=180;i++) {
  const candidate=target+8*3600000+i*60000;
  if (stamp(parts(new Date(candidate)))>=target) return new Date(candidate).toISOString();
 }
 throw new TypeError('Unable to schedule this time.');
}
