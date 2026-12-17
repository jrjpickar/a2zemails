-- Apply right after 005a. Small trigram index on attachment names (about 2-5 MB).
-- Plain CREATE INDEX so it runs in the Supabase SQL editor, which wraps scripts in a transaction.
-- It blocks writes to the table for a few seconds while it builds; a sync during that time waits.
-- CONCURRENTLY is not used because it cannot run inside a transaction block.
BEGIN;
SET LOCAL search_path = a2z_private, extensions, public;
CREATE INDEX IF NOT EXISTS mail_search_attachment_trgm ON a2z_private.mail_search_messages USING gin(((terms->'attachment')::text) gin_trgm_ops);
COMMIT;
