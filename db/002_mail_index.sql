-- Independent of 001_init.sql: hosted Search does not use the legacy raw-mail worker.
BEGIN;
CREATE SCHEMA IF NOT EXISTS a2z_private;
REVOKE ALL ON SCHEMA a2z_private FROM PUBLIC;
CREATE TABLE IF NOT EXISTS a2z_private.mail_index (
 mailbox_key text NOT NULL,
 entry_key text NOT NULL,
 data jsonb NOT NULL,
 version uuid NOT NULL,
 updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (mailbox_key,entry_key)
);
ALTER TABLE a2z_private.mail_index ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON a2z_private.mail_index FROM PUBLIC;
-- No browser policies. Backend connects as the migration/table owner.
-- For a dedicated backend login, grant USAGE on this schema and SELECT, INSERT,
-- UPDATE on this table, then add an ALL policy limited to that backend role.
-- Never grant this role to anon/authenticated or expose this schema in the Data API.
COMMIT;
