# Supabase + email: plain breakdown

IONOS holds mail. Sends mail. Receives mail. Supabase holds the searchable copy.

With server-only `MAIL_INDEX_DATABASE_URL` set, inbox Search now filters rows inside PostgreSQL. It returns 100 matches per page, up to 200 when requested. **More matching messages** loads the next page. No 15,000-message or 20-folder cap applies to this archive index. Existing folder/date filters still apply; select **All folders · Any time** to search the whole archive.

Search uses indexed substring matching, quoted phrases, accent folding, negation, and the existing qualifiers. It uses keyset pagination rather than offsets. Search requests load a result page, not all message bodies into Node memory. Trigram indexes support text and field matching; mailbox/date indexes support paging. Coverage is counted in PostgreSQL.

If coverage is missing, older mail is still being indexed, body text is incomplete, the index is over 15 minutes old, or PostgreSQL fails, the browser continues through authenticated IONOS Search. Its existing bounded scan and **Search older messages** control remain available. Healthy PostgreSQL searches do not require an IMAP connection.

## Enable it

1. Apply [002_mail_index.sql](../db/002_mail_index.sql), then [003_archive_search.sql](../db/003_archive_search.sql) as the migration owner. The second migration enables `pg_trgm` and creates the normalized archive tables/indexes. `001_init.sql` is unrelated legacy worker storage.
2. Set **Functions-only** `MAIL_INDEX_DATABASE_URL` to the database connection URL. Use verified TLS and a compatible pooled endpoint for serverless deployment. Do not disable certificate checks or put this URL in `VITE_*`, browser code, logs, or source control. The server pool uses at most two connections per process and five-second connection/query timeouts.
3. Connect as table owner for initial setup, or provision a dedicated backend login with schema USAGE and the necessary SELECT/INSERT/UPDATE/DELETE grants on the archive tables, plus an RLS policy restricted to that backend login. The older `mail_index` cache needs SELECT/INSERT/UPDATE. Keep `a2z_private` outside the Data API and browser roles.
4. Configure `URL` and `BID_DRY_RUN_TOKEN` (32+ characters). Each active mailbox must be enrolled in Team and have a saved credential through Team, `GHL_IONOS_MAILBOX_PASSWORDS`, or the matching MCP mailbox environment settings. Without saved credentials, background fill skips that mailbox.
5. Set `SENIOR_ADMIN_EMAILS` to the senior admins. Incident email alerts are off by default; they are sent only when `SEARCH_HEALTH_EMAIL_ALERTS=true`, through the existing IONOS SMTP path with the authenticated/saved mailbox credential. Keep Netlify Blobs available: it stores incidents independently of PostgreSQL, plus the app's existing drafts and other state.
6. Deploy the application and Functions together when authorized. The scheduled index fill now queues every five minutes. First fill may need several runs; Search uses IONOS while it catches up. Existing Blobs/JSON indexes are not automatically copied.

The migration uses a private schema and RLS without browser policies. A table-owner connection bypasses RLS. Existing IONOS server authentication plus parameterized, hashed mailbox keys isolate requests. This does not create Supabase Auth accounts. Backend credentials can access multiple mailboxes for sync and must remain private.

## Sync and health

Sync reads bounded pages, normally 250 new and 250 older messages per folder. It saves UID generation/cursors transactionally. Each round handles at most eight folders and a time budget; later rounds start with the least recently attempted folder, so failed folders cannot block the rest. All readable folders are discovered. A persistent 14-minute lease prevents overlapping scheduled jobs; a 12-minute job budget and saved mailbox cursor rotate later users into subsequent runs, including after interruption. Folder deletion and UID-generation changes remove obsolete indexed rows. Old flags/deletes are reconciled in rotating 200-message pages.

Readable body text includes quoted history. Downloads are bounded to 256 KiB per body part and 4 MiB per sync page. Up to 64 incomplete bodies per folder are retried in rotating order on later passes. Oversized, unavailable, or unprocessed bodies remain explicitly incomplete. Negative body terms cannot claim a match from truncated text. Attachment names are indexed; attachment contents are not.

Atomic version checks prevent concurrent sync from overwriting newer cursors. A normal concurrent conflict retries later without raising an outage alert. Real sync failures are recorded.

**Admin console > Health** probes the Search database and reports coverage problems. The Mailbox search check lists active incidents (mailbox, reason, time) and the Health tab shows their count as a badge. Degraded searches or failed syncs are always recorded; no email is sent unless `SEARCH_HEALTH_EMAIL_ALERTS=true`, which is exact, trimmed, case-insensitive `true` only. When enabled, messages include mailbox, reason, and time to configured senior admins; no search query or email content. Incidents never store mail content or query text. Atomic claims and a one-hour per-mailbox cooldown suppress parallel and repeated incidents, whether or not email is enabled, including after recovery. With email enabled, failed notifications retry on a later incident after the cooldown. Email disabled records `notification: disabled`.

## Search semantics after v2

- Plain-text Search no longer matches category, date, or project id strings. Use the qualifiers and filters for those.
- Body search is word-level. A term of 3 or more characters is a prefix match (`inv` finds `invoice`). Terms under 3 characters match whole words only. Quoted phrases match whole words, with no prefix.
- Quoted reply history is not searchable in v2. Bodies over 20,000 characters are stored truncated and marked incomplete, so Search uses IONOS for them.

## What stays separate

- IONOS still handles sign-in, sending, receiving, full message reads and live fallback.
- Drafts, attachments, team credentials and other app stores keep their current storage.
- Ask AI/MCP retain their existing bounded intelligence cache. With `MAIL_INDEX_DATABASE_URL`, that cache uses the earlier PostgreSQL JSON adapter. The new uncapped SQL path is for inbox Search.
- `worker/sync.mjs` and its `DATABASE_URL` write separate raw-mail tables. Do not start it to enable archive Search.
- Removing `MAIL_INDEX_DATABASE_URL` returns Search to its previous Blobs-plus-IONOS behavior. No index data is deleted automatically.

## Verification and rollout checks

Local tests execute both migrations and generated Search SQL in a temporary PostgreSQL WASM engine with 40,050 messages and bodies beyond the old preview length. They verify all 201 pages, no duplicates, mailbox isolation, UTC filters, literal LIKE escaping, deep-body matches, trigram query-plan use, incomplete/stale fallback, cursor conflicts, flag/delete updates, resets and denied browser-role access. This engine is a temporary test tool, not an application dependency.

Run `pnpm test` and `pnpm build`. To repeat the optional database test, install `@electric-sql/pglite` in a temporary directory, then set `A2Z_PGLITE_PATH` to that package directory and run `node --test test/archive-scale.test.mjs`.

No live Supabase database, IONOS archive, SMTP alert, browser workflow, or deployment was tested. Before rollout, verify two-mailbox isolation with the real credentials, first-fill progress to full coverage, date/folder and deep-body searches, pagination while new mail arrives, deliberate database outage fallback, senior-admin alert delivery/cooldown, and recovery in Health. Local WASM timings are not production latency guarantees. Old historical flags/deletes can remain stale until their rotating reconciliation page runs.
