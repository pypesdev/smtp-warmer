# Changelog

All notable changes to `smtp-warmer` will be documented here. The format is
based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this
project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] — 2026-05-02

### Added

- **`bounceLoop` check**: sends a single envelope to an operator-supplied
  recipient, reconnects via IMAP, polls for the message, and verifies the
  delivered `Return-Path` header matches `MAIL FROM`. Detects sender
  rewriting, bounces, and DSN loops. Gated behind `--live` +
  `--bounce-recipient`.
- **`rateLimit` check**: pipelines N small envelopes (default 5, hard cap 20)
  through one authenticated session and watches for `421/450/452` throttle
  codes and monotonic RTT growth >2× the first envelope. Gated behind
  `--live` + `--bounce-recipient`.
- **CLI flags**: `--live`, `--bounce-recipient`, `--rate-count`, `--imap-host`,
  `--imap-port`, `--imap-user`, `--imap-pass`, `--imap-mailbox`,
  `--bounce-poll-ms`. `--imap-host` defaults to replacing the `smtp.` prefix
  of `--host` with `imap.`; passwords fall back to `$IMAP_PASS` then `--pass`.
- **Recipient allow-list**: bounce recipients must be the operator's own
  inbox — i.e. domain matches `--ehlo`/`--user`, or is one of a small
  hard-coded set of major mailbox providers (Gmail, Outlook, iCloud, Fastmail,
  Proton). Otherwise refused.
- **Hand-rolled minimal IMAP client** (`src/imap.ts`): implicit-TLS only,
  supports `LOGIN`, `SELECT`, `UID SEARCH HEADER`, `UID FETCH BODY.PEEK[…]`,
  `LOGOUT`. Zero new runtime deps preserved.
- **Live test harness** under `test/live/`, gated by `LIVE_SMTP_TESTS=1` plus
  `LIVE_SMTP_HOST` / `LIVE_SMTP_USER` / `LIVE_SMTP_PASS` / `LIVE_SMTP_RCPT`.
  Skipped cleanly otherwise; documented in `test/live/README.md`.
- **Score weights** for `bounceLoop` and `rateLimit` (default `2` each).

### Changed

- `runChecks` now accepts `live: boolean` and `liveOptions` (recipient,
  rateCount, imap, pollMs). Defaults remain offline-only — programmatic
  callers don't accidentally send mail by upgrading.
- `SmtpSession` now exposes an optional `writeRaw(data)` for streaming a
  DATA payload. Existing checks unchanged.
- `ALL_CHECKS` extended to 6 ids; introduced `OFFLINE_CHECKS` and
  `LIVE_CHECKS` exports for callers that want to filter explicitly.
- `--rate-count` parsing rejects values above the hard cap (20) at the CLI.

### Notes

- Outlook / Office 365 IMAP wrinkles are out of scope for v0.2.
- DSN-body parsing of bounce-back messages is deferred to v0.3 — we only
  verify `Return-Path` for now.
- Both new checks send real mail. They never run unless the operator
  explicitly passes both `--live` and `--bounce-recipient`.

## [0.1.0] — 2026-05-02

### Added

- Initial release: 4 transport-layer checks (`tls`, `auth`, `reputation`,
  `reverseDns`), composite scoring 0–10, JSON output, ANSI report renderer,
  46 vitest specs, hand-rolled SMTP client, DNSBL lookup, FCrDNS verification.
