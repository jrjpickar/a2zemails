# Proposal follow-ups

Follow-ups start in the Estimating Desk’s **Draft Email** action. In the Inbox proposal draft, turn on **Schedule follow-ups**, review each date and message, and send the original proposal. The default is 9:00 a.m. Pacific time on the third and seventh business days after SMTP accepts the original. Business days are Monday through Friday. The draft shows estimated dates until the original is accepted.

The proposal’s Sent view links to its schedule. **Proposal schedules** also lists schedules for the active mailbox. Staff with access to the mailbox and opportunity can change, pause, resume, or cancel pending steps. **Proposal templates** lets admins preview, create, edit and archive templates. Scheduled steps retain the approved body and template version.

**Older proposals** reviews Sent messages at least seven days old. It uses proposal PDF names or subjects, Desk matches and live mailbox activity to find candidates. The queue labels uncertain results. A reviewer can open the thread, create an editable reply draft, defer for seven days, or dismiss. Review drafts use the original thread and are sent only from compose.

## Migration and rollout

1. Apply `db/009_proposal_follow_ups.sql` and `db/010_proposal_original_send_guard.sql`, in that order, after migrations `006`, `007` and `008`. Confirm the role used by `MAIL_INDEX_DATABASE_URL` can access the new tables and event sequence in `a2z_private`.
2. Configure the same `ESTIMATING_DESK_IMPORT_SECRET` in both services. Keep the existing `MCP_MAIL_DRAFT_TOKEN`, `ESTIMATING_DESK_URL` and Desk location settings. Keep the proposal follow-up flag unset while releasing the code.
3. Release the Emails patch from the GitHub application root, which is `app/` in the local historical workspace. Release the Desk companion patch on Desk main. The verified patch bases are Emails `7c7130fe4af40e356f3a6a9776304e37662ce9af` and Desk `b255529546e78e1d337df2533859b0bbe94dd541`.
4. Confirm the existing `campaign-worker-scheduled` function can invoke the background worker with `URL` and `BID_DRY_RUN_TOKEN`. Confirm the pilot mailbox has an authorized stored IONOS credential available to the worker. Desk Draft Email and follow-ups use separate checks for creating the draft and for sending scheduled mail.
5. Set `PROPOSAL_FOLLOW_UPS_ENABLED=true` when the Desk and Emails changes are available. Reopen the Inbox and create a new proposal draft from the Desk. Existing drafts without verified Desk provenance and historical Sent messages stay outside automatic enrollment. Enable the toggle only for a proposal approved for the pilot.

Unset `PROPOSAL_FOLLOW_UPS_ENABLED` to stop new opt-ins and future worker sends while investigating an issue. Open **Proposal schedules** to inspect each step and its history. A send with an unknown SMTP outcome stays on hold unless the worker can reconcile it. Check the original mailbox’s Sent folder before any manual resend.

## Local verification

From the Emails application root, run the application tests and build with `pnpm test` and `pnpm build`. The cross-application test requires a patched local Desk tree and a local database. The test stubs IONOS, GHL, Make and file storage.

```sh
A2Z_DESK_DIR=/absolute/path/to/patched-desk \
A2Z_PGLITE_PATH=/absolute/path/to/@electric-sql/pglite \
node --test test/integration/inbox-desk.test.mjs
```
