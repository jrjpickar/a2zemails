# A2Z Construction Inbox — local sandbox

Use Node.js 22.16+ and pnpm 11. From the extracted repository root:

```sh
pnpm install --frozen-lockfile
pnpm dev
pnpm test
pnpm build
```

Open the local URL printed by Vite. No credentials or environment file are needed. Compose, reply, reply all, forward, and **Send test email** only update this browser. Use **Sandbox → Simulate incoming mail** to run a sample message through classification and project matching. Drafts and mail actions persist in local storage. Inbox shows incoming messages newest first. Deleted messages move to Trash. Workspace views show categorized mail and unread counts, with General available for messages without a specific category. Additional IONOS folders appear alphabetically in the sidebar. The top bar switches between GHL dark mode and color mode. Use **Sandbox → Email signatures** to set a plain text signature for each sender. The compose window previews the signature and lets you omit it for the current draft.

Command Center shows bid deadlines in due-date order, urgent unread correspondence, likely requests with no later reply, and unread invoice mail. These queues use mail metadata and simple content rules. Attachments resolve to a same-origin sample PDF; they are safe placeholders. To start fresh, clear site data for the preview origin.

Try searching `project:"Harbor Point" attachment:"Plan Set"`. Search qualifiers include `from:`, `to:`, `subject:`, `project:`, `date:`, and `attachment:`. Use the reader's Project and Category menus to correct matches. Saving a domain rule explicitly affects future classifications. If multiple projects match, the message stays unassigned.

### Forwarded mail and HTML checks

Plain-looking forwarded messages now remove repeated `>` gutters and excess blank lines while preserving links and emphasis. Styled sender tables and layouts retain their original formatting. Outgoing plain-text forwards get a readable HTML alternative; their original plain-text alternative stays unchanged. Missing inline images show a text placeholder. Unavailable source images cannot be restored by formatting changes.

`jsdom` is a locked development dependency. The HTML sanitizer/rendering tests now load it directly; missing dependencies fail the run instead of skipping the nine safety/layout checks. Run `pnpm test` after `pnpm install --frozen-lockfile`.

## Connect a local IONOS mailbox

1. Copy `.env.example` to `.env`. Set `A2Z_MODE=live`, `A2Z_ENABLE_LIVE=true`, `IONOS_EMAIL` to the complete mailbox address, and `IONOS_PASSWORD` to the mailbox password. Keep this file local.
2. Run `pnpm build`, then `pnpm ionos`.
3. Open the IONOS inbox printed by the server at `http://127.0.0.1:4174/`. Use **IONOS → Refresh mailbox** to fetch new mail and **IONOS → Email signatures** to set your signature. **Send email** submits a real SMTP message from the configured mailbox.

Defaults follow [IONOS mail client settings](https://www.ionos.com/help/email/other-email-programs/add-a-mail-basic-email-account-to-mozilla-thunderbird/). IMAP uses TLS on 993 and SMTP uses TLS on 465 (587 enables required STARTTLS). Credentials stay in the local Node process. The app binds to loopback for use by the local desktop user. This mode does not require PostgreSQL.

The IONOS client loads up to 200 recent messages from Inbox and 25 from each other readable mail folder. It reads plain text previews within its download budget. If the list skips a body, opening the message fetches only the readable MIME part. HTML email keeps supported sender formatting and embedded images. External HTTPS images load only when selected in the reader. Plain text remains available for messages with no HTML, and large attachments are skipped. It supports read status, stars and folder moves on the server, and sends signed plain text mail. After SMTP acceptance it tries to save a copy to IONOS Sent. Syncing drafts to the native IMAP Drafts folder is outside this version. The hosted inbox supports sending file attachments and cross-device drafts through Netlify Blobs. Hosted draft edits can be recovered after a reload in the same browser tab while waiting for the next cloud save. Thread attachments appear above the body. Real account login and delivery still require validation with an authorized mailbox.

Recipient suggestions in To and Cc come from sender and recipient addresses found in recent IONOS mail, including Sent. Saved-only entries in the separate Webmail Address Book are outside this integration. Use **⌘R** for Reply, **⌘⇧R** for Refresh and **⌘F** for Forward with focus inside the app. Some browser or GHL shortcuts may be intercepted before they reach the iframe. The corresponding controls are available in the reader and IONOS menu.

## Netlify

Import the repository and use the checked-in Netlify settings, `pnpm build`, publish `dist`, and load functions from `netlify/functions`. Run `netlify dev` with the Netlify CLI to exercise `GET /.netlify/functions/sandbox?q=...`. That endpoint only exposes synthetic read-only fixtures. The browser keeps its own sandbox state and does not write to the endpoint. No hosted deployment was performed.

### Optional Groq inbox classification

Set `GROQ_API_KEY` in Netlify under **Production → Functions** and redeploy, or set it in the server's local `.env` for local IONOS. Use a Groq API key with access to `openai/gpt-oss-120b`. Keep it in server environment settings.

On live mailbox load and refresh, the server asks Groq to classify the recent Inbox messages. Groq receives subjects and preview excerpts of up to 1,200 characters with common quoted history removed. The request omits attachment data, mailbox credentials and address fields. Recent results are cached in memory. If the model abstains, the request fails or times out, or the key is absent, the built-in rules supply the category.

### Ask AI and Contact Temperature

Set `GEMINI_API_KEY` in Netlify **Production → Functions**, or in the server's local `.env`. **Ask AI** appears on open emails when either AI key is configured. On submit, the server sends the question, selected subject, and up to 12,000 characters of plain text to Gemini and uses `GROQ_API_KEY` as fallback. [Google AI Studio API keys](https://aistudio.google.com/apikey)

Set `GHL_TEMPERATURE_FIELD_ID` to the HighLevel **Contact** custom field ID for Temperature. Reuse `GHL_CONTACTS_PIT_TOKEN` with `contacts.readonly` and `GHL_CONTACTS_LOCATION_ID` (or a single configured `GHL_LOCATION_IDS` value). On refresh, the Cold, Warm, Hot, and VIP folders filter recent Inbox mail by the sender's matching primary email in that location, without moving messages in IONOS. The field values are matched case-insensitively. [HighLevel Search Contacts](https://marketplace.gohighlevel.com/docs/ghl/contacts/search-contacts-advanced/index.html)

### Enable live IONOS on Netlify

On the standalone sign-in page, select **Remember me** to keep an IONOS session for up to seven days in that browser. Signing out clears the saved session.

Use a repository-connected Netlify deploy so both the build and Functions run. In Netlify, set the following environment variables for the **Functions** scope and redeploy:

| Key | Value |
| --- | --- |
| `A2Z_MODE` | `live` |
| `IONOS_ALLOWED_MAILBOXES` | Comma-separated list of full mailbox addresses approved for sign-in |
| `SESSION_SECRET` | A random secret, e.g. the output of `openssl rand -hex 32` |
| `IONOS_SMTP_PORT` | Optional. Defaults to `465`. Use `587` for required STARTTLS. |

Open the deployed URL and sign in with the IONOS mailbox address and mailbox password. The hosted backend verifies the login via IMAP. The browser holds a short-lived encrypted session token in memory, so reloads require signing in again. The password is entered at sign-in and does not belong in the Netlify environment or GHL URL. The hosted app talks to IONOS directly and needs no PostgreSQL or GHL API credentials.

Compose autosaves hosted drafts as you type. **Save draft** confirms the save and closes Compose. Reopen saved messages from **Drafts** after signing in again. On desktop, Compose opens across the bottom half of the inbox. Drag its title bar to move it. The hosted app saves drafts, attachments, and plain-text signatures in site-wide Netlify Blobs keyed to the signed-in mailbox. They follow the mailbox between HighLevel and the direct mobile site. A saved draft is removed after IONOS accepts the email. Use **Edit signature** in Compose or **IONOS → Email signatures** to customize it and **Attach files** to upload up to 10 files totaling 24 MB per hosted message. Files are staged in 2 MB chunks and passed to IONOS when you send. Slow connections can affect delivery time, and the recipient provider may impose a lower email size limit after encoding. Saved drafts are in A2Z Inbox and are separate from the Webmail Drafts folder. Incoming files can be previewed or downloaded from the reader.

Test with one approved mailbox. Sign in, refresh Inbox, type a known correspondent in To, then send a test message to yourself. Confirm delivery and the copy in Sent. Repeat inside the target HighLevel sub-account. Real Netlify-to-IONOS connectivity and the HighLevel iframe remain unverified.

### Large files (Backblaze B2)

Large attachments upload from the browser straight to a private Backblaze B2 bucket through its S3-compatible API, then go out as time-limited download links. Set these for the **Functions** scope and redeploy:

| Key | Value |
| --- | --- |
| `B2_KEY_ID` | Application key ID (keyID) |
| `B2_APPLICATION_KEY` | Application key secret |
| `B2_BUCKET` | Private bucket name |
| `B2_ENDPOINT` | The bucket's S3 endpoint, for example `https://s3.us-west-004.backblazeb2.com` |

Uploads use 64 MiB parts, four at a time, and resume if interrupted. One message can carry up to 10 files totaling 200 GB. The bucket CORS rules must allow browser `PUT` and expose the `ETag` response header. Cloudflare R2 variables (`R2_ACCOUNT_ID`, `ATTACHMENT_STORAGE_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`) still work only when no `B2_` variable is set.

### Optional Supabase archive Search

Set server-only `MAIL_INDEX_DATABASE_URL` and apply `db/002_mail_index.sql`, then `db/003_archive_search.sql`. Inbox Search now filters indexed rows in PostgreSQL and pages results without a 15,000-message or 20-folder archive cap. IONOS still holds/sends mail, controls sign-in, and supplies fallback when the index is incomplete, stale or unavailable. See [Supabase setup, limits and validation](docs/supabase-email.md). Ask AI/MCP keep their separate bounded intelligence cache. The legacy raw-mail worker and its `DATABASE_URL` remain separate.

### Search index fill and health

`index-sync-scheduled` queues bounded `index-sync-background` fills every five minutes. Set `URL` and `BID_DRY_RUN_TOKEN` (32+ characters). Active Team mailboxes need a saved password in Admin console > Team, `GHL_IONOS_MAILBOX_PASSWORDS`, or the matching MCP mailbox settings. Archive cursors resume across runs until history is covered.

Configure `SENIOR_ADMIN_EMAILS` for degraded Search/sync alerts through IONOS SMTP. Admin console > Health probes the database and displays recorded fallback incidents. Alerts have a persistent one-hour cooldown per mailbox. Netlify Blobs remains required for incident tracking and existing app state. No live alert delivery or deployment was performed.

### Embed the sandbox in HighLevel

Deploy the repository to Netlify as a sandbox, then add its HTTPS URL under HighLevel **Settings → Custom Menu Links** and choose **Open in an Embedded Page (iFrame)**. The Netlify CSP allows `https://app.gohighlevel.com` to frame the sandbox. If your agency uses a white-label hostname, add its exact HTTPS origin to the `frame-ancestors` directive in `netlify.toml`, then redeploy. Avoid adding an additional frame-blocking header such as `X-Frame-Options: SAMEORIGIN`.

Test the menu link in the intended sub-account. Open Command Center, toggle the theme, and save and reopen a draft within the iframe. Browser policies can partition or block storage inside an embed. HighLevel menu visibility controls who sees the link in the sidebar. The Marketplace Custom Page can enable automatic sign-in using the matching HighLevel and IONOS email. Direct mobile and desktop visits keep the IONOS sign-in form. See MARKETPLACE.md for the optional configuration.

## Integration boundary

The mock contracts in `src/adapters.mjs` cover estimate/project lookup, demo attachment manifests, dispatch and ledger mail, existing CRM contact lookup, and read-only assistant views. No external route or credential is assumed. No adapter supports autonomous sending.

`db/001_init.sql` is the initial PostgreSQL migration. `worker/sync.mjs` is a separate experimental ingestion process with TLS, UID/UIDVALIDITY cursors, message key deduplication, expunge markers, paged fetches, IDLE/polling, and reconnect backoff. It exits offline by default. Live worker testing requires an isolated IMAP account, PostgreSQL with the migration applied, and process environment variables from `.env.example`. Both `A2Z_MODE=live` and `A2Z_ENABLE_LIVE=true` are required. Use a secret manager on the worker host; never expose credentials to Vite. The web API refuses live mode.

The worker has not been exercised against IMAP or PostgreSQL, and is not connected to the frontend. It stores raw messages in PostgreSQL; production role checks, signed private object storage, and the other A2Z integrations are unfinished. The loopback IONOS app is separate from the worker and includes its own mail parsing and SMTP transport. The demo paginates rendered rows and uses plain text; it does not implement production list virtualization or ingest real uploads.

Before a live pilot, prioritize end-to-end tests using an isolated mailbox, authenticated user and mailbox access, then streaming attachments into private object storage and connecting the UI to the live API. Validate real adapter contracts before connecting to existing systems.

## Command Center stats for MCP

The hosted inbox exposes a read-only JSON route at `GET /api/mcp/command-center`. Configure `MCP_COMMAND_CENTER_TOKEN` (a random secret of at least 32 characters, such as from `openssl rand -hex 32`) and `MCP_IONOS_EMAIL` in Production → Functions. That mailbox must be in `IONOS_ALLOWED_MAILBOXES`. Set `MCP_IONOS_PASSWORD` only if its IONOS credential is not already in the HighLevel mailbox mapping. Configure your existing MCP server or HTTP tool to use the header `Authorization: Bearer <MCP_COMMAND_CENTER_TOKEN>`.

Example response shape:

```json
{"stats":{"unreadIncoming":6,"bidInvitations":2,"urgentUnread":1,"awaitingReply":5,"unreadInvoiceMail":2},"asOf":"2026-11-17T20:00:00.000Z","coverage":"recent_mail"}
```

The API calculates the same metrics as the Command Center from the configured mailbox's recent messages. It excludes message contents, addresses, and sending controls. It is an HTTP JSON endpoint for an MCP tool to call, not an MCP transport server.

## Attachment and signature support

Open an incoming PDF or supported image from the attachment card for a preview, download, or new tab. Other attachment types can be downloaded. Forward includes the original attachment references and fetches the file bytes from IONOS when sending. If the source message moved, refresh the mailbox and forward from its current folder. The existing 24 MB total applies to all message attachments, including forwarded files. In **Edit signature**, upload a PNG, JPEG, GIF, or WebP image up to 256 KB. It is sent as an inline email image. Plain-text clients see the signature text.

This app remains an IONOS mail client. IONOS administrative and Webmail features such as filters, aliases, calendar, address book sync, and server-side drafts are outside the current build.

## Full mailbox access for MCP

Use a distinct random `MCP_MAIL_TOKEN` for the full feed. Set it in Netlify Production → Functions and in the MCP HTTP tool's bearer credential. The statistics token still has access only to Command Center counts. Both integrations report on the mailbox in `MCP_IONOS_EMAIL`.

| HTTP request | Response |
| --- | --- |
| `GET /api/mcp/mail/folders` | Selectable IMAP folders, including Sent, Drafts, Archive, and any custom folders that exist. |
| `GET /api/mcp/mail/messages?folder=INBOX&limit=25` | Compact rows with a single column list, folder generation, UID checkpoint, and pagination. No bodies or file bytes. |
| `GET /api/mcp/mail/messages?folder=INBOX&limit=25&view=full` | Named envelope fields, flags, reply information, and attachment metadata. |
| `GET /api/mcp/mail/message?id=<URL-encoded id>` | Envelope, attachments, and plain text. Use `format=metadata` to omit the body, `format=html` if needed, and `headers=1` for original headers. |
| `POST /api/mcp/mail/export?id=<URL-encoded id>` | Creates a download ticket for the original EML, including its MIME parts. Add `part=<attachment part>` to export just one attachment. Originals are capped at 96 MB. |
| `GET /api/mcp/mail/chunk?ticket=<ticket>&file=<file>&index=0` | Binary chunk. Read indexes 0 through `chunks - 1` and concatenate the bytes in your connector, outside model context. |
| `DELETE /api/mcp/mail/export?ticket=<ticket>` | Remove the temporary download after reading it. This does not modify the mailbox. |

A compact message row's ID is `folder:uidValidity:uid`. For the initial copy, backfill using `before=<next>&uidValidity=<uidValidity>` until `hasMore` is false. Even an empty page can have `hasMore` when a UID range is sparse. Keep the initial `highWaterUid` as the starting point for new arrivals and use `after=<checkpoint>&uidValidity=<uidValidity>` to poll. When an incremental page has more, continue from its `next`. On the last page advance to its `highWaterUid`. If the API returns 409, rebuild that folder's index. New UID polling does not detect changes to flags on older messages or expunges. Reconcile metadata periodically if your index needs those changes.

Store the full envelope or raw export in your MCP connector if required. Send only the matching subjects and body excerpts to the model. The mailbox feed performs no send, move, mark-read, or delete operations on IONOS.

## Drag and drop and files up to 1 GB

Drop files anywhere on Compose or use the paperclip. Regular attachments keep the 24 MB total limit. When private Cloudflare R2 storage is configured, choosing a file above that limit automatically uses a download link. You can also choose **Add download link** for smaller files. Link uploads support up to 1 GB total and retry a failed upload part once. Recipients receive download links that expire seven days after sending. Anyone with a link can download the file until it expires, so share it only with the intended recipients.

To enable link uploads, create a **private R2 bucket** and a bucket-scoped token with object read and write access. Set `ATTACHMENT_STORAGE_BUCKET`, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, and `R2_SECRET_ACCESS_KEY` in Netlify Production → Functions. Use a bucket CORS policy like this, replacing the origin if you host Inbox on another domain:

```json
[
  {
    "AllowedOrigins": ["https://a2zemails.netlify.app"],
    "AllowedMethods": ["PUT"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["ETag"]
  }
]
```

Keep the bucket private. Enable lifecycle cleanup for incomplete multipart uploads. If you configure expiry for completed objects, allow at least seven days after sending and sufficient time for saved drafts. Link uploads go straight from the browser to R2. IONOS receives a small email with URLs, and Netlify Functions do not handle the 1 GB file bytes.

### Download links in Create New Lead

When storage is configured, the Create New Lead form lists the PDF and ZIP files in the open email. **Create download link** copies the file (up to 256 MiB) in a background function to the private bucket under `lead-files/` and puts a link in the PlanHub link field, or in Photos link when PlanHub link is in use. Several files share one link that opens a list. The link does not expire and works for anyone who has it. If the bucket has a lifecycle rule that deletes completed objects, exclude `lead-files/`. Delete an object to turn its link off.

### Opportunity details in project emails

Project emails show the pipeline stage, opportunity value and bid due date of matching Desk jobs. This needs `integrations/estimating-desk/netlify/lib/lead-duplicates.js` on the Estimating Desk. Deploy the Desk first, from a version that has `inbox-proposal-sent`. Until then the email says that some details are unavailable.

## Desk proposals move to Proposal Sent

A draft saved by **Draft Email** in the Estimating Desk remembers its opportunity. When it is sent from the Inbox, the Inbox calls `inbox-proposal-sent` on the Desk with `ESTIMATING_DESK_IMPORT_SECRET`, and that opportunity moves to Proposal Sent in the Desk and GHL. Only the GC on that email moves. A job already at or past Proposal Sent, or closed, does not change. If the Desk does not confirm, the email is still sent and the send receipt says so. The sender needs Estimating Desk access. Deploy the Desk update first. Drafts saved before the update do not move a job.

## Test the Inbox and Estimating Desk together

```bash
scripts/test-integrations.sh          # all local tests and builds, about a minute; fake data, sends nothing
scripts/test-integrations.sh --quick  # only the Inbox-to-Desk test, a few seconds
A2Z_DESK_URL=https://your-desk.example scripts/test-integrations.sh --live  # read-only checks of the deployed sites
```

Set `A2Z_DESK_DIR` if the Desk code is not in `../desk-proposal-sent-wt`. The top of the script lists the other settings. `--live` creates, moves and emails nothing, so a real send, GHL move and file link still need a test by hand.

## Bcc and HighLevel recipient lookup

To, Cc, and Bcc each accept multiple addresses. Type an address and press Enter, choose a suggestion, or paste addresses separated by commas, semicolons, or newlines. Use **Bcc** in Compose for blind recipients. Bcc is saved with drafts and appears in your Sent copy, while outgoing SMTP uses it only in the delivery envelope. Reply All never adds Bcc recipients.

To enable CRM suggestions in **To**, create a HighLevel **sub-account Private Integration Token** with only `contacts.readonly`. Set `GHL_CONTACTS_PIT_TOKEN` for Production → Functions in Netlify and redeploy. If `GHL_LOCATION_IDS` contains exactly one location, lookup uses it. Otherwise set `GHL_CONTACTS_LOCATION_ID` to the location the PIT belongs to. The app searches that one sub-account for signed-in mailbox users. For embedded HighLevel sessions, their active location must match the configured lookup location. Lookup returns names and email addresses only. If HighLevel is unavailable, mailbox suggestions and manual entry still work. [HighLevel Search Contacts](https://marketplace.gohighlevel.com/docs/ghl/contacts/search-contacts-advanced/index.html)


## MCP Command Center queues and drafts

Use `GET /api/mcp/mail/command-center` with `MCP_MAIL_TOKEN` for the counters, up to five entries per queue, and recent activity. The counts-only endpoint continues to use `MCP_COMMAND_CENTER_TOKEN`.

Set a separate `MCP_MAIL_DRAFT_TOKEN` of at least 32 characters in Production → Functions on both sites. `POST /api/mcp/mail/draft` takes a UUID `id`, a plain-text `body`, and optional `to`, `cc`, `bcc`, and `subject`. The draft is stored in the hosted Inbox app under `MCP_IONOS_EMAIL`. Open **Drafts** while signed in to that mailbox to review it. Repeating the same draft ID and content is safe. A conflicting ID returns HTTP 409.


In the compose window, select an attachment's name to preview a PDF or supported image, or to download other file types. This also works with forwarded files and uploaded attachments in saved drafts. Large files added as download links use a short-lived download URL. The separate Remove button leaves the draft open.

Sent messages and expanded conversation entries show the signature saved with that message, including supported inline signature images. Historical messages need the signature image in their original stored email.


## Trash and message actions

The Inbox uses an ordinary IMAP folder named **A2Z Trash** for newly trashed messages. It appears together with existing IONOS Trash in the app and keeps the new messages recoverable for at least 30 days unless they are deleted manually. A2Z keeps them past 30 days as well. Messages previously moved into IONOS Trash by another client still follow that client's or provider's settings.

Use **Restore message** or the Move menu to recover an email. **Delete forever** asks for confirmation and permanently removes the selected message from Trash when the IMAP server supports targeted UID expunge. Hover over a message row or focus it with the keyboard to **Mark as read** or **Mark as unread** next to Trash.

### Read-only Bid Lead Finder dry run

This deployment adds an on-demand Netlify Background Function. It reads the preceding 30 days of **INBOX** directly from IONOS using read-only mailbox locks, extracts invite evidence with Gemini then Groq, and checks HighLevel opportunities across all pipelines and statuses in the configured location. It does not download attachments or change mail or HighLevel records. Command Center lists the qualified leads. The `bid_scan_status` tool gives skip reasons. Completed dry runs remain available in Netlify Blobs. No PostgreSQL connection is needed.

Configure the inbox site's **Production → Functions** environment.

- Reuse `GHL_CONTACTS_PIT_TOKEN` and `GHL_CONTACTS_LOCATION_ID` (or a single `GHL_LOCATION_IDS` value). The PIT needs read access to opportunities, pipelines, and contacts. Add `locations/customFields.readonly` for discovery of the Opportunity Project Name field or set `GHL_PROJECT_NAME_FIELD_ID` to that field's ID.
- Reuse `GEMINI_API_KEY` and `GROQ_API_KEY`. Set `BID_GEOCODING_API_KEY` to a server-restricted Google Maps Geocoding API key to score distance. Without it, otherwise viable leads with unverified distances go to Needs Review.
- Reuse `MCP_IONOS_EMAIL` and `MCP_IONOS_PASSWORD` or the corresponding `GHL_IONOS_MAILBOX_PASSWORDS` entry. The mailbox must be allowlisted. Set `BID_DRY_RUN_TOKEN` to a separate random secret of at least 32 characters. Keep all credentials server-side.
- `DEDUPE_SCOPE` defaults to `global`. `BID_LEAD_TERMS` and `BID_LEAD_DOMAINS` are optional comma-separated candidate-filter overrides.

When authorized, send a POST to `/.netlify/functions/bid-dry-run-background` with the `BID_DRY_RUN_TOKEN` as a bearer credential. The 202 acknowledges invocation. Check the Netlify function log and the Command Center for results. Reinvoking an incomplete run resumes from its checkpoint. Reinvoking a completed run returns its stored summary. This dry-run release has no recurring schedule or Desk write path.

Hosted inbox attachment downloads use 2 MiB chunks and support up to 96 MiB of decoded attachment data. The original 24 MiB send and forward limits still apply. Temperature folders fetch fresh matches on mailbox load and refresh. They use exact sender email first, then a unique exact HighLevel contact name, preferring a matching additional email where available.

### Full mailbox search and bid imports

The initial Inbox loads 200 messages. Search queries IONOS across all readable mail folders and paginates matches by UID. It downloads readable body parts only when you open a result. Ask AI searches mailbox history using keywords from the question and supplies both AI providers with the selected message and up to six relevant excerpts. The assistant can look up old messages, and its answer reflects the excerpts retrieved for that question.

**Download CSV** checks every live Desk pipeline again and exports qualified leads only, including the header row when none qualify. The CSV uses the Desk header order, UTF-8 BOM and Pacific-date filename. To test one email, use **Add to Estimating Desk → Qualify this email → Review and add → Confirm and add**. Only the final confirmation sends a booking.

Deploy `netlify/functions/inbox-lead-booking.js` from the separate Desk update ZIP to the Estimating Desk site. Set `ESTIMATING_DESK_IMPORT_SECRET` to the same new random secret of 32 or more characters in the Production Functions environments of **both sites**. Set `ESTIMATING_DESK_URL` on the inbox site to the HTTPS Desk site origin. The inbox's HighLevel PIT remains read-only. The Desk bridge checks its own access list and invokes the existing booking workflow, including standard Desk due-date and assignment behavior. If the booking result is uncertain, the inbox blocks a second attempt. Check the Desk before reimporting.

Bid scans run on their own. With `HERMES_WORKER_TOKEN` set, a local Hermes model on the A2Z tailnet reads the bid mail; see [docs/hermes-bid-scan.md](docs/hermes-bid-scan.md). Keep `BID_DRY_RUN_TOKEN` set. Netlify Blobs store progress and results separately for each mailbox. Command Center shows **Qualified bid leads** with the time of the last scan. Jose reads the same results through `bid_scan_status` and `bid_scan_leads`.

### Select all and export mail

Open any mail folder or list, choose **Select all in this view**, then **Export email CSV**. Live exports page directly through the authenticated IONOS mailbox, including older matches. Command Center has a separate **Export Inbox CSV** action. Drafts and sandbox exports use their own stored data. The CSV includes message fields, readable text, attachment names and metadata, and an explicit body status if the mailbox read limit truncates the text. It does not include attachment files. Exporting makes no calls to Gemini or Groq. Download the file to use it with a separate analysis workflow.

Use **Open sandbox** in the mailbox menu or on the login page. The sandbox has sample messages and local-only mail actions and exports. Its Ask AI panel displays sample excerpts without provider calls.

Live Ask AI has read-only access to mailbox context and no sending tools. Gemini answers first, with Groq models available for transient failures. If no model can respond but mailbox text is available, Ask AI displays labeled excerpts. Provider keys remain server-side.

Full mailbox search checks IONOS in bounded 4,096-UID windows and processes up to three folders in parallel. It displays local matches while live results arrive and preserves matches from responsive folders when another folder times out. **Fetch more matching messages** continues through older ranges. **Retry search** resumes after a server error or a temporary rate limit. The initial Inbox remains limited to 200 recent messages.

Use the **Search filters** icon in the search bar to choose a folder, date range or field. Searches start with the current mail folder and the last 30 calendar days. Workspace views without a physical folder search all folders. **All folders · Any time** broadens the search in one click. Subject, Sender and Message body modes apply to unqualified words. Existing prefixes such as `from:` and `subject:` still apply to their own terms. Search-result CSV exports use the same filters.

## Team access for senior admins

Set `SENIOR_ADMIN_EMAILS` in Netlify **Production → Functions** to a comma-separated list of full mailbox addresses, then redeploy once. `SENIOR_ADMIN_EMAIL` (single address) also works. Senior admins can always sign in and see a **Team access** button (people icon) next to their name in the bottom left.

- **Give access**: enter the IONOS address and display name. The person can sign in right away with their own mailbox password. No redeploy.
- **Offboard**: blocks sign-in and ends every open or remembered session within 10 seconds, including HighLevel auto sign-in. This also works for addresses listed in `IONOS_ALLOWED_MAILBOXES`. Drafts and signatures stay saved. **Restore access** reverses it.
- **Sign out everywhere**: ends all current sessions for one mailbox without removing access.
- **Admins**: set `ADMIN_EMAILS` (comma-separated; `ADMIN_EMAIL` for one) the same way. Admins can always sign in. Like senior admins, they are managed by env, not offboarded in the app. An address in both lists is a senior admin.

### Mailbox switcher (admins and senior admins)

Admins and senior admins get a switch button (down arrow) next to their name in the bottom left, like Google's account switcher. Pick a mailbox to open it in that browser tab; **Back to my mailbox** returns.

- **Admin** (`ADMIN_EMAILS`): opens any active mailbox except a senior admin's.
- **Senior admin** (`SENIOR_ADMIN_EMAILS`): opens any active mailbox.
- **Everyone else**: only their own mailbox.

The server checks every request (header `X-A2Z-Mailbox`), so the rule holds even if the browser is changed. The target mailbox needs a saved password (Team access > Set HighLevel password, or `GHL_IONOS_MAILBOX_PASSWORDS`). A yellow banner shows whose mailbox is open. Reading, sending, drafts and Ask AI run as that mailbox. Team access and the Admin console stay tied to the signed-in person. Each switch is logged in Activity as "Opened another mailbox".

- **Rename**: sets the name shown in the bottom left menu. Without a name, the app uses the HighLevel user name, then the mailbox name (for example `jesse.pickar@` shows Jesse Pickar).

The directory is stored in the `team-directory` Netlify Blobs store. `IONOS_ALLOWED_MAILBOXES` still works as the base list. Offboarding does not change the IONOS mailbox itself: change its password or set forwarding in IONOS.

- **HighLevel password**: **Set HighLevel password** (or the optional password field when onboarding) turns on HighLevel auto sign-in for that mailbox. The app checks the password with IONOS before saving, encrypts it with a key derived from `SESSION_SECRET`, and never sends it back to the browser. A saved password overrides `GHL_IONOS_MAILBOX_PASSWORDS`, which is now optional. Offboarding deletes the saved password. If you rotate `SESSION_SECRET`, enter saved passwords again.

## Older mail and bid invitations

Messages skipped by the preview budget (for example invites with large plan sets) now get a 6 KB text preview, so rules and Groq classify them from the body and not only the subject. At the end of any mail list, **Load older mail from IONOS** pages 50 older messages at a time from that folder. Workspace views such as Bid Invitations page the Inbox. Loaded pages stay in the list after a refresh. Press **⌘/Ctrl+Enter** to send an open draft.

## Ask AI reasoning

Ask AI now reasons before answering: it connects replies to the original request, does date math from today's Pacific date, labels inferences, and flags estimating risks. It uses Gemini high thinking and Groq `gpt-oss-120b` with high reasoning effort, sees up to 30,000 characters of the open email and eight mailbox matches, and searches again on each follow-up. Optional: set `ASK_AI_GEMINI_MODEL` (for example a Gemini Pro model) to use a stronger model for Ask AI only. If the model rejects that setting, Ask AI falls back to the default automatically. Deeper answers take longer, so the function timeout must allow about 40 seconds.

## Email CSV export

Exports include every readable text part of each email (all plain text parts, or the HTML converted to text when there is no plain part), up to 2.5 MB of text per email. While an export runs you can **Pause export**, **Resume export**, or **Download current rows** to save what is ready so far. Excel shows at most 32,767 characters per cell; the CSV still holds the full text.

## Senior admin console

The people icon next to a senior admin's name opens the **Admin console**:

- **Team**: onboard, offboard, rename, sign out everywhere and HighLevel passwords (see Team access above).
- **Sorting keywords**: add a word or phrase and the category it sorts into, matched in the subject or in the subject and message text. Keywords apply to every mailbox, run before the built-in rules and the AI sorter, and take effect within 30 seconds. Use General to keep a phrase out of the other categories. Stored in the `admin-settings` Netlify Blobs store.
- **Activity and stats**: active users, emails sent, AI questions, CSV exports, failed sign-ins and server errors for today or the last 7, 14 or 30 days, per user and per day, plus recent events. Kept for 30 days in the `activity` store. Opens count once per 10 minutes per user. No email content is logged.
- **Health checks**: IONOS IMAP and SMTP with your mailbox, Netlify Blobs, Groq, Gemini, HighLevel sign-in and contacts, Estimating Desk, your last bid scan and missing settings. Results show status, timing and safe detail only.

Ask AI uses the same Groq reasoning model as the A2Z MCP (`openai/gpt-oss-120b`, high reasoning) with Groq browser search first, then Gemini with Google Search grounding. Optional: `ASK_AI_GROQ_MODEL` (`openai/gpt-oss-120b` or `openai/gpt-oss-20b`), and `ASK_AI_WEB_SEARCH=0` turns web search off.

## Scheduled AI sorting

`ai-sort-scheduled` runs at 9 AM and 3 PM Pacific (Netlify schedules are UTC, so it fires at 16, 17, 22 and 23 UTC and only acts at 9 or 3 Pacific, which handles daylight saving time). It starts the `ai-sort-background` function, which signs in to every active mailbox that has a saved password (Admin console > Team > Set HighLevel password, `GHL_IONOS_MAILBOX_PASSWORDS`, or `MCP_IONOS_PASSWORD`), sorts recent Inbox mail with the AI and your keywords, and saves the AI categories in the `ai-labels` Netlify Blobs store. When anyone opens the inbox, saved categories apply right away and only newer mail goes to the AI. Needs `URL`, `BID_DRY_RUN_TOKEN` and `GROQ_API_KEY`. Admin console > Health checks shows the last run and has **Run AI sorting now**.

Sent attachments: messages you just sent open their attachments from the IONOS Sent copy, and the app swaps in that copy a few seconds after sending. File parts without a file name now show as attachments.

## Email campaigns

Approved people can send paced bulk email from approved mailboxes. It is off by default. See [Email campaigns](docs/email-campaigns.md) for deployment, limits and safety rules.

One mailbox that fails or times out does not stop the AI sorter, search index sync or campaign worker for the others. Mailboxes the AI sorter could not reach in one run go first in the next.

## HighLevel email notes

At each 9 AM and 3 PM run, new emails whose sender (received) or recipient (sent) is an existing HighLevel contact get a short AI summary posted as an internal comment in that contact's conversation. Summaries keep prices, amounts and dates and leave out attachments. Contacts are matched by exact email only and are never created. Each address is looked up once and cached for 7 days (misses for 1 day), 20 addresses per search. An email is posted once per contact even if several mailboxes received it. Turn it on in **Admin console > HighLevel notes** and choose received, sent or both, and categories to skip.

| Key | Scopes | Used for |
| --- | --- | --- |
| `GHL_CONVERSATIONS_PIT_TOKEN` (new) | `conversations.readonly`, `conversations.write`, `conversations/message.write`, `conversations/message.readonly` | Find or open the contact's conversation, post the internal comment, and read the first note back to confirm it is an internal comment |
| `GHL_CONTACTS_PIT_TOKEN` (existing) | `contacts.readonly` | Exact email match to existing contacts |
| `GHL_CONTACTS_LOCATION_ID` (existing) | | The sub-account to post in |

Summaries use Groq `openai/gpt-oss-20b` with low reasoning, eight emails per call.

Safety: the request body is built from a fixed allowlist (`type: InternalComment`, contact, conversation, message) with no phone, email or channel fields. The first note of every run is read back; if HighLevel reports any type other than an internal comment, or the read-back fails, posting stops and the feature turns itself off with the reason shown in the Admin console and Health checks. Use **Test contact email** to post to one contact you own before turning it on for everyone.

## AI efficiency

- Sorting: low reasoning effort; mail already decided by admin keywords or saved 9 AM / 3 PM labels is not sent to the model.
- Ask AI: medium reasoning for quick lookups, high only for analysis questions (compare, risk, totals, timelines). Questions about the open email skip the mailbox-wide search. Related-mail excerpts are read over one IMAP connection, with quoted history removed.
- Ask AI can answer about the open email or the whole mailbox (switch at the top of the dialog).

## Cloudflare Workers AI backup

Set the same variables the A2Z MCP uses in Netlify Production → Functions: `CLOUDFLARE_ACCOUNT_ID` (32 character account ID), `CLOUDFLARE_AI_TOKEN` (Workers AI permission) and optional `CLOUDFLARE_AI_MODEL` (default `@cf/meta/llama-3.3-70b-instruct-fp8-fast`). Order: Ask AI and writing help use Groq, then Cloudflare, then Gemini; bid scans use Gemini, then Cloudflare, then Groq; sorting and HighLevel summaries use Groq, then Cloudflare. A rate limit (HTTP 429) benches that provider for 30 seconds so the next requests go straight to the backup. Health checks include a Cloudflare test.

## Starred, delivery status and send confirmation

**Starred** in the sidebar shows starred mail from every IONOS folder (search qualifier `is:starred`, also `is:unread`). After sending, a confirmation card shows the recipients IONOS accepted, any rejected address, and whether the copy was saved to Sent. Sent mail shows a status: Sent (accepted by IONOS), Delivered, Partly delivered, Delayed, Bounced or Partly bounced, from delivery reports (DSN) requested on every send and from bounces. Success reports are recorded and filed into an **A2Z Delivery Reports** folder; bounces stay in Inbox. Many receiving servers never confirm delivery, so those messages stay at Sent unless they bounce.

## Gemini in Gmail style features

- Ask AI reads PDF and image attachments of the open email (Gemini), summarizes the whole thread, and catches you up on unread mail. Answers about an open email have **Use in reply**.
- Compose has **Help me write** (draft from a prompt, including replies with the original email as context), Polish, Formal, Friendlier, Shorter, Elaborate, Proofread and Translate, with Undo.
- The reader offers **Suggest replies**: three short replies that open in Compose.

## Ask AI command center and MCP server (Cloudflare Workers AI)

Groq is removed. Ask AI, sorting, CRM summaries and writing help use Cloudflare Workers AI only (Gemini stays only for bid scans and as a backup for reading attachment text).

| Variable | Purpose |
| --- | --- |
| `CLOUDFLARE_ACCOUNT_ID` | 32 character account ID |
| `CLOUDFLARE_API_TOKEN` | Workers AI permission (Account Analytics read is optional, for provider-reported neurons). `CLOUDFLARE_AI_TOKEN` still works. |
| `CLOUDFLARE_AI_MODEL` | Optional. Default `@cf/openai/gpt-oss-120b` |
| `CLOUDFLARE_AI_FALLBACK_MODEL` | Optional. Default `@cf/openai/gpt-oss-20b` |
| `CLOUDFLARE_DAILY_NEURON_BUDGET` | Optional. Default 9000 (free allowance is 10,000 per day). Background jobs stop at 70%. |
| `MCP_API_KEY` | 32+ characters. Read access to `/mcp` and `/api/mcp/email-metrics` |
| `MCP_READ_ONLY` | Default `true`. Set `false` together with `MCP_WRITE_API_KEY` to allow `email_create_draft` |
| `MCP_WRITE_API_KEY` | Optional separate key for draft creation |
| `MCP_IONOS_EMAIL` | Mailbox the MCP server reads (password from `MCP_IONOS_PASSWORD`, `GHL_IONOS_MAILBOX_PASSWORDS` or Team access) |
| `ADMIN_EMAILS` | Optional. Comma-separated admins. Can open any mailbox except a senior admin's. |
| `SENIOR_ADMIN_EMAILS` | Comma-separated senior admins. Can open any mailbox and use the Admin console. |

JARVIS / MCP mailbox selection: `MCP_IONOS_EMAIL` is the default mailbox and the actor for role checks. Call `email_list_mailboxes` to see what it may open, then pass `"mailbox":"name@domain"` in any tool's arguments (or send header `X-A2Z-Mailbox`). If `MCP_IONOS_EMAIL` is a senior admin, JARVIS can read every mailbox; if an admin, every non-senior mailbox; otherwise only its own. Metrics take `&mailbox=` the same way. `/api/mcp/command-center` takes the `X-A2Z-Mailbox` header, echoes the mailbox it opened, and returns `mailbox_switch` when it refuses. Refusals return `mailbox_not_allowed`.

How it works: a mailbox index (Netlify Blobs, `mail-index`) is synced incrementally by IMAP UID and backfilled at the 9 AM and 3 PM runs. Searching, filtering, counting, dates and metrics run in code over that index. Ask AI routes common questions to tools in code, asks the model to plan only when needed, then streams an answer that cites emails as [1], [2]. Actions (drafts, mark read, star, archive, reminders) show a preview and run only after Confirm, once. MCP: `POST https://<site>/mcp` with `Authorization: Bearer <MCP_API_KEY>`. Metrics: `GET https://<site>/api/mcp/email-metrics?dateFrom=YYYY-MM-DD&dateTo=YYYY-MM-DD`.
