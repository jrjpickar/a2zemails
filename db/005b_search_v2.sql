-- Apply after 005a. Slim search table v2: one text copy (no data/terms/search_text duplicates),
-- word-level body search (simple config, GIN), trigram on short metadata columns.
-- Mode lives in mail_search_config: 'old' (default), 'dual' (seeded here), 'v2'.
BEGIN;
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA extensions;
SET LOCAL search_path = a2z_private, extensions, public;
CREATE TABLE IF NOT EXISTS a2z_private.mail_search_v2 (
 mailbox_key text NOT NULL,path text NOT NULL,id text NOT NULL,uid bigint NOT NULL,uid_validity text NOT NULL,
 received_at timestamptz NOT NULL,
 starred boolean NOT NULL DEFAULT false,unread boolean NOT NULL DEFAULT true,
 body_complete boolean NOT NULL DEFAULT false,body_truncated boolean NOT NULL DEFAULT false,
 body_attempted_at timestamptz NOT NULL DEFAULT now(),
 subject text NOT NULL DEFAULT '',sender text NOT NULL DEFAULT '',recipients text NOT NULL DEFAULT '',
 project text NOT NULL DEFAULT '',attachments text NOT NULL DEFAULT '',
 meta jsonb NOT NULL DEFAULT '{}'::jsonb,
 body text NOT NULL DEFAULT '',
 PRIMARY KEY(mailbox_key,path,uid_validity,uid),UNIQUE(mailbox_key,id),
 FOREIGN KEY(mailbox_key,path) REFERENCES a2z_private.mail_search_folders(mailbox_key,path) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS a2z_private.mail_search_v2_progress (
 mailbox_key text NOT NULL,path text NOT NULL,last_uid_validity text,last_uid bigint NOT NULL DEFAULT 0,
 done boolean NOT NULL DEFAULT false,rows_copied bigint NOT NULL DEFAULT 0,updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(mailbox_key,path),
 FOREIGN KEY(mailbox_key,path) REFERENCES a2z_private.mail_search_folders(mailbox_key,path) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS a2z_private.mail_search_config (
 key text PRIMARY KEY,value text NOT NULL
);
INSERT INTO a2z_private.mail_search_config (key,value) VALUES ('search_mode','dual') ON CONFLICT (key) DO NOTHING;
CREATE INDEX IF NOT EXISTS mail_search_v2_page ON a2z_private.mail_search_v2(mailbox_key,received_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS mail_search_v2_folder_page ON a2z_private.mail_search_v2(mailbox_key,path,received_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS mail_search_v2_body_repairs ON a2z_private.mail_search_v2(mailbox_key,path,body_attempted_at,uid) WHERE NOT body_complete;
CREATE INDEX IF NOT EXISTS mail_search_v2_body_fts ON a2z_private.mail_search_v2 USING gin(to_tsvector('simple',body));
CREATE INDEX IF NOT EXISTS mail_search_v2_subject_trgm ON a2z_private.mail_search_v2 USING gin(subject gin_trgm_ops);
CREATE INDEX IF NOT EXISTS mail_search_v2_sender_trgm ON a2z_private.mail_search_v2 USING gin(sender gin_trgm_ops);
CREATE INDEX IF NOT EXISTS mail_search_v2_recipient_trgm ON a2z_private.mail_search_v2 USING gin(recipients gin_trgm_ops);
CREATE INDEX IF NOT EXISTS mail_search_v2_project_trgm ON a2z_private.mail_search_v2 USING gin(project gin_trgm_ops);
CREATE INDEX IF NOT EXISTS mail_search_v2_attachment_trgm ON a2z_private.mail_search_v2 USING gin(attachments gin_trgm_ops);
CREATE INDEX IF NOT EXISTS mail_search_v2_message_id ON a2z_private.mail_search_v2((meta->>'messageId'),mailbox_key);
ALTER TABLE a2z_private.mail_search_v2 ENABLE ROW LEVEL SECURITY;
ALTER TABLE a2z_private.mail_search_v2_progress ENABLE ROW LEVEL SECURITY;
ALTER TABLE a2z_private.mail_search_config ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON a2z_private.mail_search_v2,a2z_private.mail_search_v2_progress,a2z_private.mail_search_config FROM PUBLIC;
-- No browser policies. Use migration owner or a restricted backend role/policy.
COMMIT;
