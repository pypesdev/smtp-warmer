import { defaultDnsResolver } from './dns.js'
import { connectSmtp } from './smtp.js'
import { connectImap } from './imap.js'
import { evaluateTls } from './checks/tls.js'
import { checkAuth } from './checks/auth.js'
import { checkReputation } from './checks/reputation.js'
import { checkReverseDns } from './checks/reverseDns.js'
import { checkBounceLoop } from './checks/bounceLoop.js'
import { checkRateLimit } from './checks/rateLimit.js'
import { scoreChecks } from './score.js'
import type {
  CheckId,
  CheckResult,
  ImapClientFactory,
  RunOptions,
  ScoreReport,
  SmtpClientFactory,
  SmtpSession,
} from './types.js'

const OFFLINE_CHECKS: CheckId[] = ['tls', 'auth', 'reputation', 'reverseDns']
const LIVE_CHECKS: CheckId[] = ['bounceLoop', 'rateLimit']
const ALL_CHECKS: CheckId[] = [...OFFLINE_CHECKS, ...LIVE_CHECKS]

export async function runChecks(options: RunOptions): Promise<ScoreReport> {
  const target = options.target
  const live = options.live === true
  const wanted = new Set(options.checks ?? (live ? ALL_CHECKS : OFFLINE_CHECKS))
  const dns = options.dnsResolver ?? defaultDnsResolver
  const factory: SmtpClientFactory = options.smtpClient ?? connectSmtp
  const imapFactory: ImapClientFactory = options.imapClient ?? connectImap

  const needsSession = wanted.has('tls') || wanted.has('auth')
  let session: SmtpSession | undefined
  let connectError: Error | undefined
  if (needsSession) {
    try {
      session = await factory(target)
    } catch (err) {
      connectError = err as Error
    }
  }

  const results: CheckResult[] = []

  if (wanted.has('tls')) {
    if (session) {
      results.push(await safe(() => Promise.resolve(evaluateTls(session!.tls)), 'tls', 'TLS handshake'))
    } else {
      results.push({
        id: 'tls',
        title: 'TLS handshake',
        status: 'fail',
        summary: connectError ? `Connection failed: ${connectError.message}` : 'Connection failed.',
      })
    }
  }
  if (wanted.has('auth')) {
    if (session) {
      results.push(await safe(() => checkAuth(session!, target), 'auth', 'SMTP AUTH + RCPT sandbox'))
    } else {
      results.push({
        id: 'auth',
        title: 'SMTP AUTH + RCPT sandbox',
        status: 'fail',
        summary: connectError ? `Connection failed: ${connectError.message}` : 'Connection failed.',
      })
    }
  }
  if (wanted.has('reputation')) {
    results.push(await safe(() => checkReputation(target.host, dns), 'reputation', 'Sending IP reputation (DNSBL)'))
  }
  if (wanted.has('reverseDns')) {
    results.push(await safe(() => checkReverseDns(target.host, dns), 'reverseDns', 'Reverse DNS / PTR alignment'))
  }

  // Close the shared probe session before running live checks — they open
  // their own sessions so they can authenticate independently and time
  // envelope-level RTT cleanly.
  if (session) {
    try {
      await session.quit()
    } catch {
      /* swallow */
    }
    session = undefined
  }

  if (wanted.has('bounceLoop')) {
    const opts = options.liveOptions
    const recipient = opts?.bounceRecipient
    const imapTarget = opts?.imap
    if (!recipient || !imapTarget) {
      results.push({
        id: 'bounceLoop',
        title: 'Bounce-loop / Return-Path',
        status: 'skipped',
        summary: !recipient
          ? 'Skipped: no --bounce-recipient supplied (live check).'
          : 'Skipped: no IMAP target supplied (need --imap-host / --imap-user / --imap-pass).',
      })
    } else {
      results.push(
        await safe(
          () =>
            checkBounceLoop({
              smtpTarget: target,
              imapTarget,
              recipient,
              smtpClient: factory,
              imapClient: imapFactory,
              pollMs: opts?.bouncePollMs,
            }),
          'bounceLoop',
          'Bounce-loop / Return-Path',
        ),
      )
    }
  }
  if (wanted.has('rateLimit')) {
    const opts = options.liveOptions
    const recipient = opts?.bounceRecipient
    if (!recipient) {
      results.push({
        id: 'rateLimit',
        title: 'Rate-limit / throttling',
        status: 'skipped',
        summary: 'Skipped: no --bounce-recipient supplied (live check).',
      })
    } else {
      results.push(
        await safe(
          () =>
            checkRateLimit({
              smtpTarget: target,
              smtpClient: factory,
              recipient,
              count: opts?.rateCount,
            }),
          'rateLimit',
          'Rate-limit / throttling',
        ),
      )
    }
  }

  return scoreChecks(results)
}

async function safe(
  fn: () => Promise<CheckResult>,
  id: CheckId,
  title: string,
): Promise<CheckResult> {
  try {
    return await fn()
  } catch (err) {
    return {
      id,
      title,
      status: 'fail',
      summary: `Check threw: ${(err as Error).message}`,
      error: (err as Error).stack,
    }
  }
}

export { ALL_CHECKS, OFFLINE_CHECKS, LIVE_CHECKS }
