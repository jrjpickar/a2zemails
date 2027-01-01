-- Apply after 008. The original send reservation and its steps share one transaction.
BEGIN;
CREATE TABLE IF NOT EXISTS a2z_private.proposal_follow_ups (
 id uuid PRIMARY KEY,
 mailbox text NOT NULL,
 draft_id text NOT NULL,
 opportunity_id text NOT NULL,
 gc_email text NOT NULL,
 proposal jsonb NOT NULL,
 subject text NOT NULL,
 original_message_id text NOT NULL,
 original_sent_at timestamptz,
 stage_confirmed_at timestamptz,
 status text NOT NULL CHECK (status IN ('reserved','active','paused','stopped','completed','cancelled')),
 reason text NOT NULL DEFAULT '',
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE (mailbox,draft_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS proposal_follow_ups_active_gc ON a2z_private.proposal_follow_ups(opportunity_id,gc_email)
 WHERE status IN ('reserved','active','paused');
CREATE TABLE IF NOT EXISTS a2z_private.proposal_follow_up_steps (
 id uuid PRIMARY KEY,
 follow_up_id uuid NOT NULL REFERENCES a2z_private.proposal_follow_ups(id) ON DELETE CASCADE,
 position integer NOT NULL CHECK (position BETWEEN 0 AND 2),
 business_days integer NOT NULL CHECK (business_days BETWEEN 1 AND 60),
 send_time text NOT NULL CHECK (send_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
 template_id text NOT NULL,
 template_version text NOT NULL,
 body text NOT NULL,
 due_at timestamptz,
 state text NOT NULL CHECK (state IN ('pending','claimed','sending','uncertain','sent','skipped','failed')),
 message_id text NOT NULL UNIQUE,
 claim_token uuid,
 lease_until timestamptz,
 attempts integer NOT NULL DEFAULT 0,
 sent_at timestamptz,
 accepted_via text NOT NULL DEFAULT '',
 detail text NOT NULL DEFAULT '',
 UNIQUE (follow_up_id,position)
);
CREATE INDEX IF NOT EXISTS proposal_follow_ups_mailbox ON a2z_private.proposal_follow_ups(mailbox,created_at DESC);
CREATE INDEX IF NOT EXISTS proposal_follow_ups_original_message ON a2z_private.proposal_follow_ups(mailbox,original_message_id,created_at DESC);
CREATE INDEX IF NOT EXISTS proposal_follow_up_due ON a2z_private.proposal_follow_up_steps(due_at) WHERE state IN ('pending','claimed','sending','uncertain');
CREATE TABLE IF NOT EXISTS a2z_private.proposal_follow_up_events (
 id bigserial PRIMARY KEY,
 follow_up_id uuid NOT NULL REFERENCES a2z_private.proposal_follow_ups(id) ON DELETE CASCADE,
 step_id uuid,
 action text NOT NULL,
 actor text NOT NULL DEFAULT 'system',
 detail text NOT NULL DEFAULT '',
 at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE a2z_private.proposal_follow_ups ENABLE ROW LEVEL SECURITY;
ALTER TABLE a2z_private.proposal_follow_up_steps ENABLE ROW LEVEL SECURITY;
ALTER TABLE a2z_private.proposal_follow_up_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON a2z_private.proposal_follow_ups,a2z_private.proposal_follow_up_steps,a2z_private.proposal_follow_up_events FROM PUBLIC;
DO $$
DECLARE r text; t text;
BEGIN
 FOREACH r IN ARRAY ARRAY['a2z_mail_app','app_mail_index'] LOOP
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname=r) THEN
   EXECUTE format('GRANT USAGE ON SCHEMA a2z_private TO %I',r);
   FOREACH t IN ARRAY ARRAY['proposal_follow_ups','proposal_follow_up_steps','proposal_follow_up_events'] LOOP
    EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON a2z_private.%I TO %I',t,r);
    EXECUTE format('DROP POLICY IF EXISTS %I ON a2z_private.%I',t||'_'||r,t);
    EXECUTE format('CREATE POLICY %I ON a2z_private.%I FOR ALL TO %I USING (true) WITH CHECK (true)',t||'_'||r,t,r);
   END LOOP;
   EXECUTE format('GRANT USAGE,SELECT ON SEQUENCE a2z_private.proposal_follow_up_events_id_seq TO %I',r);
  END IF;
 END LOOP;
 IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
  REVOKE ALL ON a2z_private.proposal_follow_ups,a2z_private.proposal_follow_up_steps,a2z_private.proposal_follow_up_events FROM anon;
 END IF;
 IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN
  REVOKE ALL ON a2z_private.proposal_follow_ups,a2z_private.proposal_follow_up_steps,a2z_private.proposal_follow_up_events FROM authenticated;
 END IF;
END $$;
COMMIT;
