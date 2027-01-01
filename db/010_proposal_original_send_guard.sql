BEGIN;
CREATE TABLE IF NOT EXISTS a2z_private.proposal_original_send_guard (
 mailbox text NOT NULL, draft_id uuid NOT NULL, message_id text NOT NULL,
 state text NOT NULL CHECK (state IN ('sending','sent')), created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (mailbox,draft_id)
);
ALTER TABLE a2z_private.proposal_original_send_guard ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON a2z_private.proposal_original_send_guard FROM PUBLIC;
DO $$
DECLARE r text;
BEGIN
 FOREACH r IN ARRAY ARRAY['a2z_mail_app','app_mail_index'] LOOP
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname=r) THEN
   EXECUTE format('GRANT USAGE ON SCHEMA a2z_private TO %I',r);
   EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON a2z_private.proposal_original_send_guard TO %I',r);
   EXECUTE format('DROP POLICY IF EXISTS %I ON a2z_private.proposal_original_send_guard','original_guard_'||r);
   EXECUTE format('CREATE POLICY %I ON a2z_private.proposal_original_send_guard FOR ALL TO %I USING (true) WITH CHECK (true)','original_guard_'||r,r);
  END IF;
 END LOOP;
 FOREACH r IN ARRAY ARRAY['anon','authenticated'] LOOP
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname=r) THEN
   EXECUTE format('REVOKE ALL ON a2z_private.proposal_original_send_guard FROM %I',r);
  END IF;
 END LOOP;
END $$;
COMMIT;
