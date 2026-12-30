-- Apply after 006. Files are private and share the campaign's lifecycle.
BEGIN;
CREATE TABLE IF NOT EXISTS a2z_private.campaign_attachments (
 id uuid PRIMARY KEY,
 campaign_id uuid NOT NULL REFERENCES a2z_private.campaigns(id) ON DELETE CASCADE,
 filename text NOT NULL CHECK (length(filename) BETWEEN 1 AND 120),
 content_type text NOT NULL,
 content bytea NOT NULL,
 size int NOT NULL CHECK (size BETWEEN 1 AND 3145728 AND octet_length(content)=size),
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS campaign_attachments_campaign ON a2z_private.campaign_attachments(campaign_id);
ALTER TABLE a2z_private.campaign_attachments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON a2z_private.campaign_attachments FROM PUBLIC;
DO $$
DECLARE r text;
BEGIN
 FOREACH r IN ARRAY ARRAY['a2z_mail_app','app_mail_index'] LOOP
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname=r) THEN
   EXECUTE format('GRANT USAGE ON SCHEMA a2z_private TO %I',r);
   EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON a2z_private.campaign_attachments TO %I',r);
   EXECUTE format('DROP POLICY IF EXISTS %I ON a2z_private.campaign_attachments','campaign_attachments_'||r);
   EXECUTE format('CREATE POLICY %I ON a2z_private.campaign_attachments FOR ALL TO %I USING (true) WITH CHECK (true)','campaign_attachments_'||r,r);
  END IF;
 END LOOP;
 IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
  REVOKE ALL ON a2z_private.campaign_attachments FROM anon;
 END IF;
 IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN
  REVOKE ALL ON a2z_private.campaign_attachments FROM authenticated;
 END IF;
END $$;
COMMIT;
