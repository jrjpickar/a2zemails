# Search index plan

Status: SQL archive Search built and validated locally with 40,050 messages. Not deployed or run against a real mailbox. Earlier implementation notes are preserved below.

## Current archive Search follow-up

Inbox Search now uses normalized PostgreSQL rows with indexed predicates and keyset pagination when `MAIL_INDEX_DATABASE_URL` is set. The old 15,000-message/20-folder limits below describe the retained intelligence cache, not the new archive Search path. Scheduled archive sync has bounded pages and resumable cursors, with no total row/folder cap. Stale, incomplete and failed index searches use live IONOS fallback and record senior-admin health alerts. See [current setup and validation](supabase-email.md).

The remaining sections preserve the earlier implementation history.

## What was built
- Phase 1: `mail-index-search` action (`server/index-search.mjs`). The browser asks the index first, shows hits at once, then runs the live IMAP scan and merges by message id. A status line shows indexed message count and folders fully indexed.
- Newest-first scan: each run reads 4,096-UID windows per folder until 15,000 messages per folder are covered, 10 hits are on screen, a folder fails, or the mailbox ends. Folders that reach 15,000 pause; "Search older messages" continues with the next 15,000.
- Phase 2: index cap raised to 15,000 rows per folder; hourly `index-sync-scheduled` queues `index-sync-background`, which backfills every active mailbox with a saved password (Team access, `GHL_IONOS_MAILBOX_PASSWORDS`, or the MCP mailbox) until each folder is complete. Uses the existing `BID_DRY_RUN_TOKEN`.
- Phase 3: accent and case folding, `-term` negation, Bcc in `to:`, and `project:` that matches the project name, id, GC and aliases on both the browser and IMAP side.
- Decision: body text stays at the existing 1,200-character preview in the index. Storing 8,000 characters would make the Ask AI path load tens of MB per folder. Full-body matching comes from the live IMAP scan.

## Supabase storage follow-up

The index now supports server-only `MAIL_INDEX_DATABASE_URL`; otherwise it uses Blobs. See [setup and limits](supabase-email.md). PostgreSQL stores the existing folder JSON index; matching still runs in code. Capped folders are incomplete coverage, not fully indexed. Sent Bcc extraction, date-filter validation and timestamp sorting have regression coverage. Existing Sent rows need rebuild to recover old Bcc.

## Original plan

## What exists

`server/intel/index.mjs` already keeps a per-folder mail index in Netlify Blobs (`mail-index` store). It is built for Ask AI and MCP, not for the inbox search box.

- One blob per mailbox folder, synced by IMAP UID: new mail, then bounded backfill, then flag refresh.
- Each row holds subject, addresses, flags, attachment names and a preview of up to 1,200 characters.
- Limits: 4,000 rows per folder, 20 folders, Trash/Spam/Drafts skipped, stale after 5 minutes.
- Sync runs inside a user request with a 7 s budget and 150 older messages per run, so a large folder takes many requests to fill.
- `server/intel/service.mjs` `search()` already filters and ranks in code (sender, date, attachment, phrases, synonyms).

The inbox search box does not use it. It runs live IMAP searches in 4,096-UID windows (`searchMailboxPage`).

## Gaps for inbox search

1. Index is only filled by Ask AI/MCP traffic, so coverage depends on who asked what.
2. Body text stops at 1,200 characters; deeper body matches are missed.
3. 4,000-row cap per folder; older mail falls off.
4. No coverage signal in the UI, so "no results" can mean "not indexed".
5. Index sync needs mailbox credentials. Hosted sessions hold an encrypted token only while signed in, so a background job cannot sync every user's mailbox.

## Proposal

### Phase 1: use the index for instant results (small)
- On search, query `mailIndex().search()` first and show hits immediately, then run the existing IMAP search to add anything the index lacks. Merge by message id.
- Reuse `searchTerms`, qualifiers (`from:`, `to:`, `subject:`, `attachment:`, `date:`, `is:`) so both sources agree. Add Bcc to `to:` (done).
- UI line: "Indexed through <date>, <n>% of <folder> complete" from `status.folders`.
- Tests: index hit appears before IMAP finishes; IMAP-only message still appears; duplicates collapse.

### Phase 2: fill the index on a schedule (medium)
- Scheduled Netlify function (same pattern as `ai-sort-scheduled.mjs`) syncs with a long budget, 500+ backfill rows per run, until each folder is `complete`.
- Raise row cap and shard by folder and year so no blob grows past the Blobs size limit.
- Store body text to about 8,000 characters per message, plain text only. Attachment text stays out.
- Decision needed: which mailboxes. The MCP mailbox works today. Per-user background sync needs stored credentials or an app password, which is a security change.

### Phase 3: accuracy (medium)
- Normalize accents and case on both sides.
- `project:` matches the app's assigned project, not just text.
- `-term` negation.
- Re-sync flags on open and on a 60 s timer for the current folder.

## Risks
- Storing more body text raises privacy exposure. Keep it in Blobs keyed by hashed mailbox, never log it, and give an admin "clear index" action.
- Index can drift from IONOS (moves, deletes). Keep the IMAP pass as the source of truth and flag stale rows.
- Blobs consistency: writes already use etags; keep that.

## Acceptance checks
- Search for a phrase that sits past character 1,200 of an old message finds it.
- Search returns instantly from the index, then completes from IMAP without duplicates.
- UI shows coverage, and an incomplete index never reads as "no matches".
- Failed or timed-out folder is reported, not silently empty.

## Order
Phase 1, then Phase 2 after the mailbox-credential decision, then Phase 3.
