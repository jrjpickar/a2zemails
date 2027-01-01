const operations = new Set(['pause', 'resume', 'cancel', 'edit']);
const scheduleId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

// The hosted handler has already authenticated the actor and opened an allowed mailbox.
export async function proposalFollowUpSchedulesRequest({method,input,mailbox,actor,store,checkStage,validateSelection}) {
 if (method==='GET') {
  const messageId=input?.messageId;
  if (messageId&&(messageId.length>998||!/^<[^<>\s]+>$/.test(messageId))) {
   return {status:400,body:{error:'Choose a valid proposal message.'}};
  }
  const schedules=messageId?[await store.getByMessage({mailbox,messageId})].filter(Boolean):await store.list(mailbox);
  const items=[];
  for (let index=0;index<schedules.length;index+=5) {
   const inspected=await Promise.all(schedules.slice(index,index+5).map(async item=>{
    const decision=await checkStage(item.proposal,actor);
    return decision.authorized===true?item:null;
   }));
   items.push(...inspected.filter(Boolean));
  }
  return {status:200,body:{items}};
 }
 if (method!=='POST') return {status:405,body:{error:'Method not allowed.'}};
 if (typeof input?.id!=='string'||!scheduleId.test(input.id)||!operations.has(input.operation)) {
  return {status:400,body:{error:'Choose a schedule and an action.'}};
 }
 const item=await store.get({mailbox,id:input.id});
 const decision=item&&await checkStage(item.proposal,actor);
 if (decision?.authorized!==true) return {status:404,body:{error:'Follow-up schedule not found.'}};
 try {
  if (input.operation==='edit'&&Array.isArray(input.steps)&&validateSelection) {
   const newVersions=input.steps.filter((step,index)=>{
    const prior=item.steps[index];
    return step?.templateId!==prior?.templateId||step?.templateVersion!==prior?.templateVersion;
   });
   if (newVersions.length) await validateSelection({enabled:true,steps:newVersions});
  }
  const updated=await store.change({mailbox,id:item.id,operation:input.operation,steps:input.steps,actor});
  return {status:200,body:{item:updated}};
 } catch (error) {
  if (error instanceof TypeError) return {status:400,body:{error:error.message}};
  if ([404,409].includes(error.status)) return {status:error.status,body:{error:error.message}};
  throw error;
 }
}
