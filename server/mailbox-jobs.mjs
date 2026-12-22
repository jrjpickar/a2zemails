// Helpers for scheduled jobs that visit every active mailbox. One mailbox that throws or hangs
// is recorded and skipped, so the mailboxes after it still run.

// Rejects when work takes longer than ms. The abandoned work keeps its own socket timeouts and its
// late result is ignored.
export async function withDeadline(work,ms,label='Mailbox') {
 let timer;
 const running=Promise.resolve().then(work);
 running.catch(()=>{});
 try {
  return await Promise.race([running,new Promise((_,reject)=>{
   timer=setTimeout(()=>reject(Object.assign(new Error(label+' timed out after '+Math.round(ms/1000)+' s'),{code:'MAILBOX_TIMEOUT'})),ms);
  })]);
 } finally {clearTimeout(timer);}
}

export const authFailed=error=>Boolean(error?.authenticationFailed||error?.code==='EAUTH'||error?.serverResponseCode==='AUTHENTICATIONFAILED');

// Mailboxes the last run did not reach go first, so a slow run cannot starve the same mailbox every time.
export function unreachedFirst(users,lastResults=[]) {
 const waiting=new Set((lastResults||[]).filter(item=>item.status==='deferred').map(item=>item.email));
 return [...users.filter(user=>waiting.has(user.email)),...users.filter(user=>!waiting.has(user.email))];
}
