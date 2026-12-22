-- Email campaigns. Apply after 002 (uses the a2z_private schema). Safe to re-run.
-- Sending stays off after this migration: every mailbox starts disabled.
BEGIN;
CREATE SCHEMA IF NOT EXISTS a2z_private;

CREATE TABLE IF NOT EXISTS a2z_private.campaign_settings (
 id int PRIMARY KEY DEFAULT 1 CHECK (id=1),
 paused_all boolean NOT NULL DEFAULT false, paused_reason text NOT NULL DEFAULT '',
 business_name text NOT NULL DEFAULT 'A2Z Construction Services',
 mailing_address text NOT NULL DEFAULT '',
 unsubscribe_failures int NOT NULL DEFAULT 0,
 worker_seen_at timestamptz,
 updated_by text, updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO a2z_private.campaign_settings(id) VALUES (1) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS a2z_private.campaign_mailboxes (
 email text PRIMARY KEY CHECK (email=lower(email)),
 enabled boolean NOT NULL DEFAULT false,
 daily_limit int NOT NULL DEFAULT 25 CHECK (daily_limit BETWEEN 1 AND 400),
 hourly_limit int NOT NULL DEFAULT 10 CHECK (hourly_limit BETWEEN 1 AND 50),
 days int[] NOT NULL DEFAULT '{1,2,3,4,5}',
 start_minute int NOT NULL DEFAULT 480 CHECK (start_minute BETWEEN 0 AND 1439),
 end_minute int NOT NULL DEFAULT 960 CHECK (end_minute BETWEEN 1 AND 1440),
 timezone text NOT NULL DEFAULT 'America/Los_Angeles',
 sender_name text NOT NULL DEFAULT '', reply_to text NOT NULL DEFAULT '',
 auth_failures int NOT NULL DEFAULT 0, rate_failures int NOT NULL DEFAULT 0,
 cooldown_until timestamptz, last_error text NOT NULL DEFAULT '', last_error_at timestamptz,
 dns jsonb, dns_checked_at timestamptz,
 updated_by text, updated_at timestamptz NOT NULL DEFAULT now(),
 CHECK (end_minute>start_minute)
);

-- mailboxes: campaign mailboxes this person may send from. Senior admins need no row.
CREATE TABLE IF NOT EXISTS a2z_private.campaign_managers (
 email text PRIMARY KEY CHECK (email=lower(email)),
 mailboxes text[] NOT NULL DEFAULT '{}',
 added_by text NOT NULL, added_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS a2z_private.campaign_templates (
 id uuid PRIMARY KEY, seed_key text UNIQUE,
 category text NOT NULL, name text NOT NULL, active boolean NOT NULL DEFAULT true,
 version int NOT NULL DEFAULT 1,
 updated_by text, updated_at timestamptz NOT NULL DEFAULT now()
);
-- Versions are never edited, so a sent message can always be traced to its exact text.
CREATE TABLE IF NOT EXISTS a2z_private.campaign_template_versions (
 template_id uuid NOT NULL REFERENCES a2z_private.campaign_templates(id),
 version int NOT NULL, subject text NOT NULL, body text NOT NULL,
 created_by text, created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(template_id,version)
);

CREATE TABLE IF NOT EXISTS a2z_private.campaigns (
 id uuid PRIMARY KEY, name text NOT NULL, mailbox text NOT NULL,
 status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','scheduled','running','paused','completed','cancelled','expired')),
 mode text NOT NULL DEFAULT 'now' CHECK (mode IN ('now','scheduled','drip')),
 start_at timestamptz, expires_at timestamptz,
 per_interval int NOT NULL DEFAULT 1 CHECK (per_interval BETWEEN 1 AND 50),
 interval_minutes int NOT NULL DEFAULT 5 CHECK (interval_minutes BETWEEN 5 AND 10080),
 daily_limit int NOT NULL DEFAULT 25 CHECK (daily_limit BETWEEN 1 AND 400),
 hourly_limit int NOT NULL DEFAULT 10 CHECK (hourly_limit BETWEEN 1 AND 50),
 days int[] NOT NULL DEFAULT '{1,2,3,4,5}',
 start_minute int NOT NULL DEFAULT 480, end_minute int NOT NULL DEFAULT 960,
 timezone text NOT NULL DEFAULT 'America/Los_Angeles',
 rotation text NOT NULL DEFAULT 'single' CHECK (rotation IN ('single','round_robin','random','weighted')),
 templates jsonb NOT NULL DEFAULT '[]'::jsonb,
 import_summary jsonb, eligibility jsonb,
 reply_to text NOT NULL DEFAULT '', -- fixed at launch, so replies to earlier messages are still read after a settings change
 pause_reason text NOT NULL DEFAULT '', auto_paused boolean NOT NULL DEFAULT false,
 reviewed_bounces int NOT NULL DEFAULT 0, reviewed_complaints int NOT NULL DEFAULT 0,
 last_sent_at timestamptz,
 created_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 launched_by text, launched_at timestamptz, finished_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS campaigns_active ON a2z_private.campaigns(mailbox,status);

-- One row per campaign and address: the unique key plus the state column make a second send impossible.
-- state: pending (draft), queued, claimed (no SMTP yet), sending (SMTP may have started), accepted, failed,
-- skipped, cancelled, uncertain (outcome unknown, being checked), review (a person must decide).
CREATE TABLE IF NOT EXISTS a2z_private.campaign_recipients (
 id uuid PRIMARY KEY, campaign_id uuid NOT NULL REFERENCES a2z_private.campaigns(id) ON DELETE CASCADE,
 position int NOT NULL, email text NOT NULL CHECK (email=lower(email)),
 first_name text NOT NULL DEFAULT '', last_name text NOT NULL DEFAULT '', company text NOT NULL DEFAULT '',
 company_key text NOT NULL DEFAULT '', phone text NOT NULL DEFAULT '', city text NOT NULL DEFAULT '', contact_type text NOT NULL DEFAULT '',
 source text NOT NULL DEFAULT '', permission text NOT NULL DEFAULT '', custom jsonb NOT NULL DEFAULT '{}'::jsonb,
 eligibility text NOT NULL DEFAULT 'unconfirmed' CHECK (eligibility IN ('eligible','unconfirmed')),
 template_id uuid, template_version int,
 state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','queued','claimed','sending','accepted','failed','skipped','cancelled','uncertain','review')),
 attempts int NOT NULL DEFAULT 0, next_attempt_at timestamptz,
 lease_owner uuid, lease_until timestamptz, uncertain_since timestamptz,
 sent_at timestamptz, smtp_code int, detail text NOT NULL DEFAULT '',
 delivered_at timestamptz, bounce text CHECK (bounce IN ('hard','soft')), bounced_at timestamptz,
 replied_at timestamptz, unsubscribed_at timestamptz, complained_at timestamptz, won_at timestamptz,
 unsubscribe_token text NOT NULL UNIQUE,
 UNIQUE(campaign_id,email), UNIQUE(campaign_id,position)
);
CREATE INDEX IF NOT EXISTS campaign_recipients_queue ON a2z_private.campaign_recipients(campaign_id,state,next_attempt_at,position);
CREATE INDEX IF NOT EXISTS campaign_recipients_email ON a2z_private.campaign_recipients(email);

CREATE TABLE IF NOT EXISTS a2z_private.campaign_rejects (
 campaign_id uuid NOT NULL REFERENCES a2z_private.campaigns(id) ON DELETE CASCADE,
 row_number int NOT NULL, email text NOT NULL DEFAULT '', reason text NOT NULL, data jsonb NOT NULL DEFAULT '{}'::jsonb,
 PRIMARY KEY(campaign_id,row_number)
);

CREATE TABLE IF NOT EXISTS a2z_private.campaign_suppressions (
 kind text NOT NULL CHECK (kind IN ('email','domain','company')), value text NOT NULL,
 reason text NOT NULL CHECK (reason IN ('unsubscribe','bounce','complaint','manual','invalid')),
 campaign_id uuid, note text NOT NULL DEFAULT '', created_by text NOT NULL DEFAULT 'system',
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(kind,value)
);

-- Send ledger. A slot is written before SMTP starts, so a crash can only make the limits stricter.
CREATE TABLE IF NOT EXISTS a2z_private.campaign_sends (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 mailbox text NOT NULL, campaign_id uuid, recipient_id uuid, kind text NOT NULL DEFAULT 'campaign' CHECK (kind IN ('campaign','test')),
 at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS campaign_sends_mailbox ON a2z_private.campaign_sends(mailbox,at DESC);
CREATE INDEX IF NOT EXISTS campaign_sends_campaign ON a2z_private.campaign_sends(campaign_id,at DESC);

-- mailbox sent the campaign. inbox_mailbox holds the reply; it differs when a reply-to address is set.
CREATE TABLE IF NOT EXISTS a2z_private.campaign_replies (
 message_id text NOT NULL, recipient_id uuid NOT NULL REFERENCES a2z_private.campaign_recipients(id) ON DELETE CASCADE,
 campaign_id uuid NOT NULL, mailbox text NOT NULL, inbox_mailbox text NOT NULL, inbox_id text NOT NULL,
 sender text NOT NULL DEFAULT '', subject text NOT NULL DEFAULT '', excerpt text NOT NULL DEFAULT '', received_at timestamptz NOT NULL,
 classification text NOT NULL DEFAULT 'needs_review' CHECK (classification IN
  ('bid_opportunity','interested','future_opportunity','not_interested','unsubscribe','out_of_office','invalid_contact','needs_review')),
 classified_by text, classified_at timestamptz,
 PRIMARY KEY(message_id,recipient_id)
);
CREATE INDEX IF NOT EXISTS campaign_replies_mailbox ON a2z_private.campaign_replies(mailbox,received_at DESC);

CREATE TABLE IF NOT EXISTS a2z_private.campaign_scans (
 mailbox text PRIMARY KEY, uid_validity text, last_uid bigint NOT NULL DEFAULT 0, attempted_at timestamptz, scanned_at timestamptz, error text NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS a2z_private.campaign_events (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(),
 actor text NOT NULL, action text NOT NULL, mailbox text, campaign_id uuid, recipient_id uuid, detail jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS campaign_events_campaign ON a2z_private.campaign_events(campaign_id,id DESC);

-- The audit log is append only.
CREATE OR REPLACE FUNCTION a2z_private.campaign_events_locked() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'The campaign audit log cannot be changed.'; END $$;
DROP TRIGGER IF EXISTS campaign_events_locked ON a2z_private.campaign_events;
CREATE TRIGGER campaign_events_locked BEFORE UPDATE OR DELETE ON a2z_private.campaign_events
 FOR EACH ROW EXECUTE FUNCTION a2z_private.campaign_events_locked();

-- A template assignment is fixed once the message enters the sending process.
CREATE OR REPLACE FUNCTION a2z_private.campaign_assignment_locked() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.state<>'pending' AND (NEW.template_id IS DISTINCT FROM OLD.template_id OR NEW.template_version IS DISTINCT FROM OLD.template_version) THEN
  RAISE EXCEPTION 'The template for a queued recipient cannot change.';
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS campaign_assignment_locked ON a2z_private.campaign_recipients;
CREATE TRIGGER campaign_assignment_locked BEFORE UPDATE ON a2z_private.campaign_recipients
 FOR EACH ROW EXECUTE FUNCTION a2z_private.campaign_assignment_locked();

-- No browser access. The restricted backend roles, when they exist, get the same access as in 005d.
DO $$
DECLARE t text; r text;
BEGIN
 FOREACH t IN ARRAY ARRAY['campaign_settings','campaign_mailboxes','campaign_managers','campaign_templates','campaign_template_versions',
  'campaigns','campaign_recipients','campaign_rejects','campaign_suppressions','campaign_sends','campaign_replies','campaign_scans','campaign_events'] LOOP
  EXECUTE format('ALTER TABLE a2z_private.%I ENABLE ROW LEVEL SECURITY',t);
  EXECUTE format('REVOKE ALL ON a2z_private.%I FROM PUBLIC',t);
  FOREACH r IN ARRAY ARRAY['a2z_mail_app','app_mail_index'] LOOP
   IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname=r) THEN
    EXECUTE format('GRANT USAGE ON SCHEMA a2z_private TO %I',r);
    EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON a2z_private.%I TO %I',t,r);
    EXECUTE format('DROP POLICY IF EXISTS %I ON a2z_private.%I',t||'_'||r,t);
    EXECUTE format('CREATE POLICY %I ON a2z_private.%I FOR ALL TO %I USING (true) WITH CHECK (true)',t||'_'||r,t,r);
   END IF;
  END LOOP;
 END LOOP;
END $$;
COMMIT;
