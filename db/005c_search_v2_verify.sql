-- Search v2 verification. Run in the Supabase SQL editor AFTER the backfill reports complete.
-- Every query below is read-only. The switch and the drop are commented out on purpose.
-- Rows deleted from IONOS between steps are reconciled by sync; small differences from
-- deletes during the backfill are expected and do not block the switch.

-- 1. Row counts per mailbox: old table vs v2. The difference column should be 0.
SELECT COALESCE(o.mailbox_key,v.mailbox_key) AS mailbox_key,
 COALESCE(o.n,0) AS old_rows,COALESCE(v.n,0) AS v2_rows,COALESCE(o.n,0)-COALESCE(v.n,0) AS difference
FROM (SELECT mailbox_key,count(*) AS n FROM a2z_private.mail_search_messages GROUP BY mailbox_key) o
FULL JOIN (SELECT mailbox_key,count(*) AS n FROM a2z_private.mail_search_v2 GROUP BY mailbox_key) v
 ON v.mailbox_key=o.mailbox_key
ORDER BY 1;

-- 2. Progress rows not done. Expect zero rows.
SELECT mailbox_key,path,last_uid_validity,last_uid,rows_copied,updated_at
FROM a2z_private.mail_search_v2_progress
WHERE NOT done
ORDER BY updated_at;

-- 3. Folders without a done progress row. Expect zero rows.
SELECT f.mailbox_key,f.path
FROM a2z_private.mail_search_folders f
LEFT JOIN a2z_private.mail_search_v2_progress p ON p.mailbox_key=f.mailbox_key AND p.path=f.path
WHERE p.done IS NOT TRUE;

-- 4. Body coverage in v2. Truncated bodies are searched through IONOS fallback, by design.
SELECT count(*) FILTER (WHERE NOT body_complete) AS body_incomplete,
 count(*) FILTER (WHERE body_truncated) AS body_truncated,
 count(*) AS v2_rows
FROM a2z_private.mail_search_v2;

-- 5. Current search mode. Expected now: dual (before the switch).
SELECT key,value FROM a2z_private.mail_search_config WHERE key='search_mode';

-- MANUAL STEP 6 (run ONLY after checks 1 to 3 match). Switch reads to v2.
-- UPDATE a2z_private.mail_search_config SET value='v2' WHERE key='search_mode';

-- MANUAL STEP 7 (run ONLY after search is confirmed in v2 mode). Drop the old table.
-- This also drops its trigram indexes. Not reversible without a restore.
-- DROP TABLE a2z_private.mail_search_messages;
