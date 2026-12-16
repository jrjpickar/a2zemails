-- Exact Message-ID lookup across permitted active mailboxes; apply after 003.
BEGIN;
CREATE INDEX IF NOT EXISTS mail_search_message_id_mailbox
 ON a2z_private.mail_search_messages ((data->>'messageId'),mailbox_key)
 WHERE COALESCE(data->>'deleted','false')<>'true';
COMMIT;
