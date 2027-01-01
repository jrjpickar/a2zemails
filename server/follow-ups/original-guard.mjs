const table='a2z_private.proposal_original_send_guard';
export function originalSendGuard(db) {
 const key=(mailbox,id)=>[mailbox.toLowerCase(),id];
 return {
  async find(mailbox,id) {
   const {rows}=await db.query('SELECT message_id,state FROM '+table+' WHERE mailbox=$1 AND draft_id=$2',key(mailbox,id));
   return rows[0]||null;
  },
  async acquire(mailbox,id,messageId) {
   const result=await db.query("INSERT INTO "+table+"(mailbox,draft_id,message_id,state) VALUES ($1,$2,$3,'sending') ON CONFLICT DO NOTHING RETURNING draft_id",[...key(mailbox,id),messageId]);
   return result.rows.length===1;
  },
  async sent(mailbox,id) {
   await db.query("UPDATE "+table+" SET state='sent' WHERE mailbox=$1 AND draft_id=$2",key(mailbox,id));
  },
  async release(mailbox,id) {
   await db.query("DELETE FROM "+table+" WHERE mailbox=$1 AND draft_id=$2 AND state='sending'",key(mailbox,id));
  }
 };
}
