-- Apply after 002. Separate normalized archive supports indexed keyset Search.
BEGIN;
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA extensions;
SET LOCAL search_path = a2z_private, extensions, public;
CREATE TABLE IF NOT EXISTS a2z_private.mail_search_folders (
 mailbox_key text NOT NULL, path text NOT NULL, folder text NOT NULL,
 uid_validity text, high_uid bigint NOT NULL DEFAULT 0, low_uid bigint NOT NULL DEFAULT 0,
 flag_uid bigint NOT NULL DEFAULT 0,
 history_complete boolean NOT NULL DEFAULT false, fresh_complete boolean NOT NULL DEFAULT false,
 synced_at timestamptz, version uuid NOT NULL,
 PRIMARY KEY(mailbox_key,path)
);
CREATE TABLE IF NOT EXISTS a2z_private.mail_search_messages (
 mailbox_key text NOT NULL,path text NOT NULL,id text NOT NULL,uid bigint NOT NULL,uid_validity text NOT NULL,
 received_at timestamptz NOT NULL,data jsonb NOT NULL,terms jsonb NOT NULL,
 search_text text GENERATED ALWAYS AS (terms->>'text') STORED,
 starred boolean NOT NULL DEFAULT false,unread boolean NOT NULL DEFAULT true,
 body_complete boolean NOT NULL DEFAULT false,
 PRIMARY KEY(mailbox_key,path,uid_validity,uid),UNIQUE(mailbox_key,id),
 FOREIGN KEY(mailbox_key,path) REFERENCES a2z_private.mail_search_folders(mailbox_key,path) ON DELETE CASCADE
);
ALTER TABLE a2z_private.mail_search_folders ADD COLUMN IF NOT EXISTS last_attempt_at timestamptz;
ALTER TABLE a2z_private.mail_search_messages ADD COLUMN IF NOT EXISTS body_attempted_at timestamptz NOT NULL DEFAULT now();
CREATE TABLE IF NOT EXISTS a2z_private.mail_search_sync_runs (
 name text PRIMARY KEY,owner uuid NOT NULL,lease_until timestamptz NOT NULL,cursor_key text
);
CREATE INDEX IF NOT EXISTS mail_search_page ON a2z_private.mail_search_messages(mailbox_key,received_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS mail_search_folder_page ON a2z_private.mail_search_messages(mailbox_key,path,received_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS mail_search_body_repairs ON a2z_private.mail_search_messages(mailbox_key,path,body_attempted_at,uid) WHERE NOT body_complete;
-- Substring/phrase behavior stays compatible with existing Search. Bitmap scans can
-- combine the mailbox B-tree and these GIN indexes; no offset scanning is needed.
CREATE INDEX IF NOT EXISTS mail_search_text_trgm ON a2z_private.mail_search_messages USING gin(search_text gin_trgm_ops);
CREATE INDEX IF NOT EXISTS mail_search_subject_trgm ON a2z_private.mail_search_messages USING gin((terms->>'subject') gin_trgm_ops);
CREATE INDEX IF NOT EXISTS mail_search_sender_trgm ON a2z_private.mail_search_messages USING gin((terms->>'from') gin_trgm_ops);
CREATE INDEX IF NOT EXISTS mail_search_recipient_trgm ON a2z_private.mail_search_messages USING gin((terms->>'to') gin_trgm_ops);
CREATE INDEX IF NOT EXISTS mail_search_body_trgm ON a2z_private.mail_search_messages USING gin((terms->>'body') gin_trgm_ops);
CREATE INDEX IF NOT EXISTS mail_search_project_trgm ON a2z_private.mail_search_messages USING gin((terms->>'project') gin_trgm_ops);
ALTER TABLE a2z_private.mail_search_folders ENABLE ROW LEVEL SECURITY;
ALTER TABLE a2z_private.mail_search_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE a2z_private.mail_search_sync_runs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON a2z_private.mail_search_folders,a2z_private.mail_search_messages FROM PUBLIC;
REVOKE ALL ON a2z_private.mail_search_sync_runs FROM PUBLIC;
-- No browser policies. Use migration owner or a restricted backend role/policy.
COMMIT;
