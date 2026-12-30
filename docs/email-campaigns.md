# Email campaigns

Bulk email from approved A2Z mailboxes, inside the inbox. It uses the existing sign-in, saved mailbox passwords, IONOS SMTP and IMAP, PostgreSQL and scheduled functions. There is no new service.

## Deploy

Sending stays off until the last two steps.

1. Apply `db/006_email_campaigns.sql`, then `db/007_campaign_templates.sql` and `db/008_campaign_attachments.sql`, to the database in `MAIL_INDEX_DATABASE_URL`. Use the owner role. Both files are safe to run again.
2. Deploy the site. `campaign-worker-scheduled` runs every 5 minutes and starts `campaign-worker-background`.
3. Open `https://<site>/unsubscribe/health`. It must answer `ok`.
4. In IONOS and DNS, check SPF, DKIM and DMARC for the sending domain. The app only reads these records.
5. In Admin console > Email Campaigns, save the business mailing address, optionally set a sender name, and add campaign managers. A blank name uses the mailbox address in the From field. Save settings to change the name for future sends.
6. Set `CAMPAIGN_SENDING_ENABLED=true` in Netlify and redeploy.
7. Turn on one mailbox that is not a primary business mailbox. Send a test to yourself, then launch a small list.

To stop: "Pause all campaigns" or "Turn off now" on a mailbox. Both apply before the next message. To remove the feature, unset `CAMPAIGN_SENDING_ENABLED` and deploy the earlier version; the tables can stay.

## Environment variables

| Name | Use |
| --- | --- |
| `CAMPAIGN_SENDING_ENABLED` | New. Only `true` allows sending, including tests. |
| `CAMPAIGN_PUBLIC_URL` | New, optional. HTTPS address for unsubscribe links. Default: `URL`. |
| `CAMPAIGN_PROTECTED_MAILBOXES` | New, optional. Extra addresses, separated by commas, that need typed confirmation. |
| `MAIL_INDEX_DATABASE_URL`, `URL`, `BID_DRY_RUN_TOKEN`, `SESSION_SECRET`, `A2Z_MODE`, `SENIOR_ADMIN_EMAILS` | Existing and required. |
| `MCP_WRITE_API_KEY`, `MCP_READ_ONLY=false` | Existing. Needed for Jose to set reply types. |

## Who can do what

| Person | Access |
| --- | --- |
| Senior admin | Everything, including mailboxes, limits, managers, the mailing address and pause all. |
| Admin who is also a campaign manager | Campaigns on granted mailboxes, eligibility confirmation, template edits, resume after a safety pause. |
| Campaign manager | Campaigns on granted mailboxes. Cannot confirm eligibility. |
| Everyone else | No Campaigns tab. The server refuses the requests too. |

## How a message is sent

1. Claim: under a lock for the mailbox, the worker checks the pause switches, the sending window and every limit, then takes one recipient and records a send slot.
2. Last check: one statement checks the campaign, mailbox, global pause and suppression list again and marks the row `sending`.
3. SMTP, then one recorded result. The Message-ID holds the recipient ID, so replies and bounces link back.

If the worker stops before step 2, the recipient returns to the queue. If it stops after step 2, the outcome is unknown: the app looks in the Sent folder, and after 30 minutes asks a person. It never sends again by itself.

| IONOS answer | Result |
| --- | --- |
| 4xx | Try again after 5, 10, 20 and 40 minutes. Fails after 5 tries. |
| 5xx | Fails. A bad address also goes on the suppression list. |
| Sign-in or sending limit error | The mailbox waits 15 minutes or more. The third in a row pauses its campaigns. |
| No answer | Unknown outcome, as above. |

## Automatic pauses

Hard bounces at 2% of sent mail, the first known complaint (0.1% after 1,000 sent), three sign-in failures, three rate limits, a broken SPF or DMARC record, a receiver that reports an SPF, DKIM or DMARC failure, an unsubscribe page that fails twice, or an unsubscribe that could not be saved. An administrator must review the cause before resuming. The worker does not send when it cannot read the mailbox Inbox, or the Inbox that gets its replies, because it could miss an unsubscribe. If IONOS refuses the mailbox as a sender, its campaigns pause and the recipients stay in the queue.

## Limits

Defaults are 25 a day and 10 an hour, Monday to Friday, 8 AM to 4 PM Pacific. The highest settings are 400 a day and 50 an hour. IONOS publishes [50 an hour](https://www.ionos.com/help/email/general-topics/what-restrictions-apply-to-sending-bulk-emails/) for its newest mailboxes. The daily cap is this app's choice.

## Known limits

- "Accepted by IONOS" is not proof of delivery. Delivery confirmation depends on reports that many receivers do not send.
- IONOS has no complaint feed for this app. It sees only complaint reports that reach the Inbox.
- Replies and bounces are read from the Inbox. A message moved to another folder within 5 minutes is missed. So is a reply without thread headers.
- It is not verified that the IONOS DKIM signature covers the `List-Unsubscribe` headers. Check one test message in Gmail ("Show original").
- An unsubscribe reply blocks the recipient for every mailbox. Unclear wording stays "Needs human review", so read those replies.
- A colleague who sends the unsubscribe from the same domain is blocked too. A senior admin or administrator can undo that block.
- "Jobs won" is marked by hand. The Estimating Desk has no status feed for this app.
- An eligibility confirmation records what an administrator said. The app cannot check legal permission or the IONOS terms.

## Templates

`server/campaigns/template-seed.mjs` holds the 50 starter templates. After an edit, run `node scripts/build-campaign-templates.mjs` and commit the new `db/007_campaign_templates.sql`. Templates already in a database are never overwritten.

## Tests

```bash
A2Z_PGLITE_PATH=/path/to/@electric-sql/pglite node --test test/campaign-*.test.mjs
```

Set `A2Z_TEST_PG_URL` to a throwaway PostgreSQL database on this computer to test with real row locks. Its `a2z_private` schema is dropped. Run one test file at a time per database. The tests use a fake mailbox and a fake SMTP transport.

## Campaign attachments

Apply `db/008_campaign_attachments.sql` after migration 006 before using this version. Files are stored in the private database and are available only through authorized campaign access. In the Message step, add or remove up to five files totaling 3 MB. Supported extensions are PDF, DOC/DOCX, XLS/XLSX, PPT/PPTX, TXT, CSV, PNG, JPEG and ZIP. Every recipient and test email receives the same files. Attachments are locked when the campaign launches. Check the test email and your mail provider's attachment policies before launch.
