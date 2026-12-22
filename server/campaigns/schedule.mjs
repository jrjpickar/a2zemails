// Sending windows, limits and completion estimates. Times are checked in the configured timezone, so
// daylight saving changes keep the same local hours.
export const providerLimits={hourly:50,daily:400}; // IONOS lowest published tier is 50 an hour (mailbox under 8 days old).
export const defaults={daily_limit:25,hourly_limit:10,days:[1,2,3,4,5],start_minute:480,end_minute:960,timezone:'America/Los_Angeles'};
const formats=new Map(),weekdays={Sun:0,Mon:1,Tue:2,Wed:3,Thu:4,Fri:5,Sat:6};

export function localTime(now,timezone) {
 let format=formats.get(timezone);
 if (!format) {
  format=new Intl.DateTimeFormat('en-US',{timeZone:timezone,weekday:'short',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
  formats.set(timezone,format);
 }
 const parts=Object.fromEntries(format.formatToParts(now).map(part=>[part.type,part.value]));
 return {weekday:weekdays[parts.weekday],minute:Number(parts.hour)*60+Number(parts.minute),day:parts.year+'-'+parts.month+'-'+parts.day};
}
export function windowOpen(rules,now) {
 const local=localTime(now,rules.timezone);
 return rules.days.includes(local.weekday)&&local.minute>=rules.start_minute&&local.minute<rules.end_minute;
}

export function cleanRules(input,base=defaults) {
 const whole=(key,min,max,label)=>{
  const value=input?.[key]===undefined?base[key]:input[key];
  if (!Number.isInteger(value)||value<min||value>max) throw new TypeError(label+' must be a whole number from '+min+' to '+max+'.');
  return value;
 };
 const rules={daily_limit:whole('daily_limit',1,providerLimits.daily,'The daily limit'),hourly_limit:whole('hourly_limit',1,providerLimits.hourly,'The hourly limit'),
  start_minute:whole('start_minute',0,1439,'The start time'),end_minute:whole('end_minute',1,1440,'The end time')};
 if (rules.end_minute<=rules.start_minute) throw new TypeError('The end time must be after the start time.');
 const days=input?.days===undefined?base.days:input.days;
 if (!Array.isArray(days)||!days.length||days.some(day=>!Number.isInteger(day)||day<0||day>6)) throw new TypeError('Choose at least one sending day.');
 rules.days=[...new Set(days)].sort();
 rules.timezone=input?.timezone===undefined?base.timezone:input.timezone;
 try {if (typeof rules.timezone!=='string'||rules.timezone.length>60) throw 0;new Intl.DateTimeFormat('en-US',{timeZone:rules.timezone});}
 catch {throw new TypeError('Choose a valid timezone.');}
 return rules;
}

// Start now and Scheduled campaigns also trickle: the hourly limit is spread over the hour.
export function pacing(campaign,mailbox) {
 if (campaign.mode==='drip') return {count:campaign.per_interval,minutes:campaign.interval_minutes};
 return {count:Math.max(1,Math.ceil(Math.min(campaign.hourly_limit,mailbox.hourly_limit)/12)),minutes:5};
}

// Walks forward in worker-sized steps with the same limits the queue applies. ahead: messages other campaigns
// already have queued on this mailbox. Returns null when the settings cannot finish within two years.
export function estimateCompletion({count,ahead=0,campaign,mailbox,now=Date.now(),sentToday=0,step=5}) {
 let left=count+ahead;
 if (!left) return null;
 const pace=pacing(campaign,mailbox),daily=Math.min(campaign.daily_limit,mailbox.daily_limit),hourly=Math.min(campaign.hourly_limit,mailbox.hourly_limit);
 let time=Math.max(now,campaign.start_at?new Date(campaign.start_at).getTime():0),day=localTime(now,mailbox.timezone).day,today=sentToday;
 const recent=[],paced=[],interval=pace.minutes*60000,end=now+730*86400000;
 while (time<end) {
  const local=localTime(time,mailbox.timezone);
  if (local.day!==day) {day=local.day;today=0;}
  if (today>=daily||!windowOpen(mailbox,time)||!windowOpen(campaign,time)) {time+=15*60000;continue;}
  while (recent.length&&time-recent[0]>=3600000) recent.shift();
  while (paced.length&&time-paced[0]>=interval) paced.shift();
  for (let room=Math.min(left,daily-today,hourly-recent.length,pace.count-paced.length);room>0;room--) {recent.push(time);paced.push(time);today++;left--;}
  if (left<=0) return new Date(time).toISOString();
  time+=step*60000;
 }
 return null;
}
