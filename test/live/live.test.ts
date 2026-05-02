import { describe, expect, it } from 'vitest'

import { checkBounceLoop } from '../../src/checks/bounceLoop.js'
import { checkRateLimit } from '../../src/checks/rateLimit.js'
import { connectImap } from '../../src/imap.js'
import { connectSmtp } from '../../src/smtp.js'
import { runChecks } from '../../src/run.js'
import type { ImapTarget, SmtpTarget } from '../../src/types.js'

const ENABLED = process.env.LIVE_SMTP_TESTS === '1'
const REQUIRED = ['LIVE_SMTP_HOST', 'LIVE_SMTP_USER', 'LIVE_SMTP_PASS', 'LIVE_SMTP_RCPT'] as const
const missing = REQUIRED.filter((v) => !process.env[v])
const SHOULD_RUN = ENABLED && missing.length === 0

if (ENABLED && missing.length > 0) {
  // eslint-disable-next-line no-console
  console.warn(`[live] LIVE_SMTP_TESTS=1 but missing env: ${missing.join(', ')} — skipping live specs.`)
}

const describeLive = SHOULD_RUN ? describe : describe.skip

describeLive('live SMTP/IMAP', () => {
  const smtpTarget: SmtpTarget = {
    host: process.env.LIVE_SMTP_HOST!,
    port: Number(process.env.LIVE_SMTP_PORT ?? '587'),
    user: process.env.LIVE_SMTP_USER!,
    pass: process.env.LIVE_SMTP_PASS!,
    timeoutMs: 15_000,
  }
  const imapTarget: ImapTarget = {
    host: process.env.LIVE_IMAP_HOST ?? deriveImap(smtpTarget.host),
    port: Number(process.env.LIVE_IMAP_PORT ?? '993'),
    user: process.env.LIVE_IMAP_USER ?? smtpTarget.user!,
    pass: process.env.LIVE_IMAP_PASS ?? smtpTarget.pass!,
    timeoutMs: 15_000,
    mailbox: process.env.LIVE_IMAP_MBOX ?? 'INBOX',
  }
  const recipient = process.env.LIVE_SMTP_RCPT!
  const pollMs = Number(process.env.LIVE_BOUNCE_POLL_MS ?? '60000')

  it('bounceLoop round-trips through the live relay', async () => {
    const result = await checkBounceLoop({
      smtpTarget,
      imapTarget,
      recipient,
      smtpClient: connectSmtp,
      imapClient: connectImap,
      pollMs,
    })
    expect(['pass', 'warn']).toContain(result.status)
  }, pollMs + 30_000)

  it('rateLimit accepts a small burst without throttling', async () => {
    const result = await checkRateLimit({
      smtpTarget,
      smtpClient: connectSmtp,
      recipient,
      count: Number(process.env.LIVE_RATE_COUNT ?? '3'),
    })
    expect(['pass', 'warn']).toContain(result.status)
  }, 60_000)

  it('end-to-end runChecks --live composite', async () => {
    const report = await runChecks({
      target: smtpTarget,
      live: true,
      liveOptions: {
        bounceRecipient: recipient,
        rateCount: Number(process.env.LIVE_RATE_COUNT ?? '3'),
        imap: imapTarget,
        bouncePollMs: pollMs,
      },
    })
    expect(report.checks.map((c) => c.id)).toContain('bounceLoop')
    expect(report.checks.map((c) => c.id)).toContain('rateLimit')
    expect(report.composite).toBeGreaterThan(0)
  }, pollMs + 60_000)
})

function deriveImap(host: string): string {
  return /^smtp\./i.test(host) ? 'imap.' + host.slice('smtp.'.length) : host
}
