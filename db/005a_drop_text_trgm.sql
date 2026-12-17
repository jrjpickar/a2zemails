-- Apply after 004. Drops the largest search index (mail_search_text_trgm, ~115 MB live).
-- Transactional. Then run db/005a2_attachment_trgm.sql right after this file.
-- Plain-text Search no longer uses the dropped index.
BEGIN;
SET LOCAL search_path = a2z_private, extensions, public;
DROP INDEX IF EXISTS a2z_private.mail_search_text_trgm;
COMMIT;
