# Jose + Desk update (local only, nothing deployed)

Both folders hold only the changed files, same paths as the repos.

## Desk (a2zestimatingdesk, Netlify)
- Price from chat: `generate_proposal` accepts `total` (dollars). One scope line takes it as total_price and scope_total1. More than one scope line is refused. A change order with no saved proposal is built from its request text plus the price. Preview shows `priceSet` and `previousTotal`.
- Draft Email replaces Send Proposal on proposals (change orders keep Send Change Order). A small "Mark as Sent" stays so the stage can still move to Proposal Sent after you send the email yourself.
- Draft Email is open to every signed-in user (was senior admins only). Uses `/proposal-pdf`, saves the draft and PDF in Inbox Drafts, never moves a stage.
- The proposal email box (To, Subject, Message) is editable on the job. Edits are saved with the job draft (`emailEdit` in proposal-draft) and carry into the email draft. "Reset to template" clears them. Changing the template keeps only the To edit.
- Tests: `npm test` exit 0 (Node 24). New: tests/email-draft.cjs, two price tests in tests/jose-desk-steps.cjs.

- Draft Email goes to the signed-in user's own Inbox mailbox (their session email). Senior admins get a "Save in" picker beside Draft Email to save it in a teammate's mailbox instead. Others are refused (403) if they try. If the Inbox is not updated, the Desk reports a mismatch instead of claiming success.

## Inbox (a2zemails, separate deploy, branch local/inbox-draft-mailbox)
- Why: the Inbox saved every proposal draft to the one mailbox in MCP_IONOS_EMAIL. Now `proposal-draft` honors header `X-A2Z-Draft-Mailbox`. The mailbox must have access in the team directory: senior admins, IONOS_ALLOWED_MAILBOXES and mailboxes onboarded in Admin console > Team, minus offboarded ones. No password or env change is needed per user, since a draft is only stored. Otherwise 403. The response echoes `mailbox`.
- Tests: full suite 120 pass (Node 24).

## Jose (a2zmcpv1, VM)
- Slack DM replies go in a thread.
- Fixes: "for me" read as a job, "#1" read as part of an address, "Write it as ..." fell to the model and invented a client and price.
- Held draft takes new wording; "yes/yeah/do it/go ahead/looks good" confirm it.
- Price: "generate it at 3k" sends `total` to the Desk. A price said while the draft is held is remembered for the generate step.
- Tests: full suite 309 pass on Node 24 (Node 22.23 cancels 10 old tests in test/jose-lead-co.test.mjs, same on the untouched zip).

## Deploy order (when you say go)
0. Inbox first (it must ignore nothing it does not know yet: the new header is optional, so deploying it early is safe).
1. Desk next. Jose sends `total`, and an old Desk answers 400 to it.
2. Netlify env: MCP_MAIL_DRAFT_TOKEN (32+ chars, same token the Inbox accepts) must exist in production or Draft Email answers 503.
3. Jose second (merge to main reaches the VM, shared with LCP). TTS branch left out.
Rollback: redeploy the previous Netlify deploy; revert the Jose merge commit.


## 2026-12-11 — Forwarding, user promotion and duplicate lookup

Baseline: `/Users/imac/Downloads/a2zemails-main (1).zip`, archive revision `58b3be64d7f236e14d1d2a78822ee301ffb643c3`, archive timestamp 2026-12-10 09:13 (ZIP timezone unspecified).

- Forwarding preserves original HTML, head styles, body attributes, links and available embedded images. Compose shows a protected original-message preview. The server reads the source from the authenticated mailbox; saved drafts keep its reference. Plain-text originals keep the text fallback. Already flattened emails cannot recover missing layout or images.
- Senior admins can choose **Team access → Make admin** for an active regular user. Admin promotions persist in the team directory with actor and timestamp. Promoted admins can open non-senior mailboxes but cannot manage team access or access senior mailboxes. Senior admins are configured only through SENIOR_ADMIN_EMAILS / SENIOR_ADMIN_EMAIL; no in-app senior promotion is available. No data migration is required.
- Create New Lead checks the original query plus up to three normalized/street/project variants through the existing authorized Desk endpoint. Results merge and rank up to 20 matches. Broad building matches remain distinct from exact address/company matches. Partial failures are shown, stale responses are ignored, and changed search fields clear previous confirmation.

Deploy: apply the changed-file ZIP at the repository root, install with the existing lockfile, then run the existing build/deploy process. No production deployment was performed. Verify one rich forward, a user-to-admin promotion, and the Desk duplicate check after deployment. The Desk service remains responsible for its underlying matching and final booking validation.

Local validation: 156 tests, 147 passed, 9 skipped (optional jsdom unavailable), 0 failed. TypeScript and Vite production build passed. Forwarding tests cover actual MIME, sender HTML and CID image bytes, trailing whitespace, image-only mail, missing/changed sources and plain-text fallback. Role tests cover route permissions, persistence and mailbox protection. Duplicate tests cover query variants, merged reasons, failure and denial handling. Live services and browser layout were not tested.
