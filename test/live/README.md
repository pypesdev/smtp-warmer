# Live SMTP integration tests

These specs hit a real SMTP relay + IMAP mailbox. They are skipped unless every
required env var is present. The unit suite under `test/` always runs offline.

## Required env vars

| Var               | Purpose                                                                      |
| ----------------- | ---------------------------------------------------------------------------- |
| `LIVE_SMTP_TESTS` | Must be `1` to opt in.                                                       |
| `LIVE_SMTP_HOST`  | SMTP hostname (e.g. `smtp.gmail.com`).                                       |
| `LIVE_SMTP_PORT`  | SMTP port (default `587`).                                                   |
| `LIVE_SMTP_USER`  | SMTP login email.                                                            |
| `LIVE_SMTP_PASS`  | SMTP password (Gmail: an app password, not your console password).           |
| `LIVE_SMTP_RCPT`  | Recipient inbox you control. Must match EHLO domain or be in the allow-list. |
| `LIVE_IMAP_HOST`  | IMAP hostname (default: derived by replacing `smtp.` with `imap.`).          |
| `LIVE_IMAP_PORT`  | IMAP port (default `993`, implicit TLS).                                     |
| `LIVE_IMAP_USER`  | IMAP login (default: `LIVE_SMTP_USER`).                                      |
| `LIVE_IMAP_PASS`  | IMAP password (default: `LIVE_SMTP_PASS`).                                   |
| `LIVE_IMAP_MBOX`  | Mailbox to poll (default `INBOX`).                                           |

## Running

```bash
LIVE_SMTP_TESTS=1 \
LIVE_SMTP_HOST=smtp.gmail.com LIVE_SMTP_USER=you@gmail.com LIVE_SMTP_PASS=app-pass \
LIVE_SMTP_RCPT=you@gmail.com \
npm test
```

For Outlook / Office 365, IMAP behaviour for newly-delivered messages is
flaky — v0.2 only commits to Gmail. The bounceLoop spec will skip if it can't
find the message after `LIVE_BOUNCE_POLL_MS` (default 60s).

These specs send real mail. Each run sends 1 bounceLoop probe + N rateLimit
probes (default 3 in tests) to your own inbox. Clean them up via filters or
a periodic delete script.
