// datetime-local values are wall time in the campaign's timezone, not the browser's.
function wall(ms,timezone) {
 const parts=Object.fromEntries(new Intl.DateTimeFormat('en-US',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(ms).map(part=>[part.type,part.value]));
 return parts.year+'-'+parts.month+'-'+parts.day+'T'+parts.hour+':'+parts.minute;
}
export const isoToLocal=(iso,timezone)=>iso?wall(Date.parse(iso),timezone):'';
export function localToIso(value,timezone) {
 if (!value) return null;
 const target=Date.parse(value+':00Z');
 let guess=target;
 // Two passes settle the offset on days when the clock changes.
 for (let pass=0;pass<2;pass++) guess+=target-Date.parse(wall(guess,timezone)+':00Z');
 return new Date(guess).toISOString();
}
export const minutesToTime=minutes=>minutes>=1440?'23:59':String(Math.floor(minutes/60)).padStart(2,'0')+':'+String(minutes%60).padStart(2,'0');
export function timeToMinutes(value) {const [hours,minutes]=String(value).split(':').map(Number);return hours*60+minutes;}
