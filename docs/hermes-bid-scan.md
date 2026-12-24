# Bid scan with Hermes on the tailnet

```
Inbox (Netlify): finds likely bid emails -> job queue
Worker (tailnet computer) -> HTTPS -> takes one email -> Hermes -> posts the answer
Inbox: checks the answer against the email -> Qualified bid leads -> Jose
```

Netlify cannot reach a Tailscale address, so the worker calls out. No port is opened on the tailnet and Funnel is not used.

- With `HERMES_WORKER_TOKEN` set on the Inbox, only Hermes reads bid mail. There is no cloud backup: when Hermes is off, emails wait in line.
- Without it, the scan uses the cloud models as before, but Command Center no longer has a button to start it.
- The worker asks for a new scan of all active mailboxes with a saved password every hour, and again when the line is empty.
- The email text leaves the queue when it is answered. Answers are kept 35 days. The worker logs no mail.
- An answer that fails the checks is tried three times, then marked "AI review could not finish" and tried again after a day.

## Set up

For windows-03, Donut 0.3.7 does steps 2 and 3: save the token in its Vault (Donut repo, `docs/HERMES.md`). Donut has its own copy of `hermes/worker.mjs`: change both together.

1. **Inbox site, Netlify, Production, Functions:** set `HERMES_WORKER_TOKEN` to a new random secret of 32 or more characters. `BID_DRY_RUN_TOKEN` must be set too. Deploy.
2. **Hermes computer:** install Ollama and get a Hermes model, for example `ollama pull hermes3:8b`. If the worker runs on another computer, share Ollama inside the tailnet only: `tailscale serve --bg --https=11434 http://127.0.0.1:11434`, then use `https://<computer>.<tailnet>.ts.net:11434` as `HERMES_URL`.
3. **Worker computer (Mac):** run `bash hermes/install-mac.sh`, fill in `~/.a2z-hermes/worker.env`, run it again. It checks Hermes and the Inbox before it starts.
   Windows or Linux: `node --env-file=worker.env worker.mjs`, started by Task Scheduler or systemd.
4. **Jose:** deploy the Operations branch. `EMAIL_MCP_API_KEY` must match `MCP_API_KEY` on the Inbox. Starting a scan by voice also needs `EMAIL_MCP_WRITE_API_KEY` and `MCP_READ_ONLY=false`.

Deploy the Inbox before Jose.

## Which computer

Use one with a graphics card or Apple silicon. Do not run the model on the office iMac (Intel i5, no usable graphics card): on 2026-12-24 a 7B model did not finish one short email in 9 minutes while other apps used it. The iMac can still run the worker and call Hermes on another computer. Both must be awake; when one sleeps, mail waits.

## Undo

Remove `HERMES_WORKER_TOKEN` and redeploy. On the Mac run `bash hermes/install-mac.sh --remove`.
