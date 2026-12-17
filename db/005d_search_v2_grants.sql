-- Apply after 005b (and before deploying the app or running the backfill).
-- The new Search v2 tables have row-level security on and no grants, so the restricted
-- backend roles (a2z_mail_app, app_mail_index) get "42501 permission denied" without this.
-- Safe to re-run. Roles that do not exist are skipped. Policy names include the role name.
BEGIN;
DO $$
DECLARE r text;
BEGIN
 FOREACH r IN ARRAY ARRAY['a2z_mail_app','app_mail_index'] LOOP
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname=r) THEN
   EXECUTE format('GRANT USAGE ON SCHEMA a2z_private TO %I',r);
   EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON a2z_private.mail_search_v2 TO %I',r);
   EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON a2z_private.mail_search_v2_progress TO %I',r);
   EXECUTE format('GRANT SELECT ON a2z_private.mail_search_config TO %I',r);
   EXECUTE format('DROP POLICY IF EXISTS %I ON a2z_private.mail_search_v2','v2_backend_'||r);
   EXECUTE format('CREATE POLICY %I ON a2z_private.mail_search_v2 FOR ALL TO %I USING (true) WITH CHECK (true)','v2_backend_'||r,r);
   EXECUTE format('DROP POLICY IF EXISTS %I ON a2z_private.mail_search_v2_progress','v2_progress_backend_'||r);
   EXECUTE format('CREATE POLICY %I ON a2z_private.mail_search_v2_progress FOR ALL TO %I USING (true) WITH CHECK (true)','v2_progress_backend_'||r,r);
   EXECUTE format('DROP POLICY IF EXISTS %I ON a2z_private.mail_search_config','config_backend_'||r);
   EXECUTE format('CREATE POLICY %I ON a2z_private.mail_search_config FOR SELECT TO %I USING (true)','config_backend_'||r,r);
  END IF;
 END LOOP;
END $$;
COMMIT;
