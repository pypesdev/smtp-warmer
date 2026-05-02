import * as os from 'node:os'
import { randomBytes } from 'node:crypto'

import { validateRecipient } from './bounceLoop.js'
import type { CheckResult, SmtpClientFactory, SmtpResponse, SmtpSession, SmtpTarget } from '../types.js'

const TITLE = 'Rate-limit / throttling'
const HARD_CAP = 20
const DEFAULT_COUNT = 5
const THROTTLED_CODES = new Set([421, 450, 452])
const RTT_GROWTH_FACTOR = 2

export interface RateLimitOptions {
  smtpTarget: SmtpTarget
  smtpClient: SmtpClientFactory
  recipient: string
  /** Override MAIL FROM. Defaults to smtpTarget.fromAddress or smtpTarget.user. */
  from?: string
  /** Number of envelopes to send. Default 5; clamped to HARD_CAP (20). */
  count?: number
  /** Override the EHLO domain used when validating `recipient`. */
  ehloHost?: string
  /** Inject a clock for deterministic RTT measurement in tests. */
  now?: () => number
}

interface EnvelopeOutcome {
  index: number
  rttMs: number
  rcptCode: number
  bodyCode: number
  responses: string[]
}

/**
 * Pipeline a small batch of self-addressed envelopes through the same
 * authenticated session and watch for soft-rejects or RTT growth — the
 * fingerprint of provider-side throttling.
 *
 * Sends real mail. Gated behind --live + an explicit --bounce-recipient at
 * the CLI layer.
 */
export async function checkRateLimit(options: RateLimitOptions): Promise<CheckResult> {
  const sender = options.from ?? options.smtpTarget.fromAddress ?? options.smtpTarget.user
  if (!sender) {
    return skipped('No --user / --from configured — cannot send rate-limit envelopes.')
  }
  const ehloHost = options.ehloHost ?? options.smtpTarget.ehloName ?? os.hostname()
  try {
    validateRecipient(options.recipient, sender, ehloHost)
  } catch (err) {
    return { id: 'rateLimit', title: TITLE, status: 'fail', summary: (err as Error).message }
  }

  const requested = options.count ?? DEFAULT_COUNT
  if (requested < 1) {
    return { id: 'rateLimit', title: TITLE, status: 'fail', summary: `--rate-count must be ≥ 1, got ${requested}.` }
  }
  const count = Math.min(requested, HARD_CAP)
  const now = options.now ?? Date.now

  let session: SmtpSession
  try {
    session = await options.smtpClient(options.smtpTarget)
  } catch (err) {
    return { id: 'rateLimit', title: TITLE, status: 'fail', summary: `Connect failed: ${(err as Error).message}` }
  }

  const outcomes: EnvelopeOutcome[] = []
  try {
    if (options.smtpTarget.pass !== undefined && options.smtpTarget.user !== undefined) {
      try {
        await authLogin(session, options.smtpTarget.user, options.smtpTarget.pass)
      } catch (err) {
        return { id: 'rateLimit', title: TITLE, status: 'fail', summary: `AUTH failed: ${(err as Error).message}` }
      }
    }
    for (let i = 0; i < count; i++) {
      try {
        const outcome = await sendOne(session, sender, options.recipient, ehloHost, i, now)
        outcomes.push(outcome)
      } catch (err) {
        outcomes.push({
          index: i,
          rttMs: -1,
          rcptCode: 0,
          bodyCode: 0,
          responses: [`exception: ${(err as Error).message}`],
        })
        break // pipeline broken — stop here
      }
    }
  } finally {
    try {
      await session.quit()
    } catch {
      /* ignore */
    }
  }

  return analyse(outcomes, count)
}

async function sendOne(
  session: SmtpSession,
  sender: string,
  recipient: string,
  ehloHost: string,
  index: number,
  now: () => number,
): Promise<EnvelopeOutcome> {
  const responses: string[] = []
  const start = now()
  const mail = await session.command(`MAIL FROM:<${sender}>`)
  responses.push(formatResp('MAIL', mail))
  if (mail.code >= 400) {
    return { index, rttMs: now() - start, rcptCode: mail.code, bodyCode: 0, responses }
  }
  const rcpt = await session.command(`RCPT TO:<${recipient}>`)
  responses.push(formatResp('RCPT', rcpt))
  if (rcpt.code >= 400) {
    await session.command('RSET').catch(() => undefined)
    return { index, rttMs: now() - start, rcptCode: rcpt.code, bodyCode: 0, responses }
  }
  const data = await session.command('DATA')
  responses.push(formatResp('DATA', data))
  if (data.code !== 354) {
    return { index, rttMs: now() - start, rcptCode: rcpt.code, bodyCode: data.code, responses }
  }
  const messageId = `<smtp-warmer-rl-${index}-${Date.now()}-${randomBytes(4).toString('hex')}@${ehloHost}>`
  const body = buildSmallProbe({ sender, recipient, messageId, index })
  if (!session.writeRaw) throw new Error('SMTP session does not support writeRaw')
  await session.writeRaw(body)
  const dot = await session.command('.')
  responses.push(formatResp('BODY', dot))
  return { index, rttMs: now() - start, rcptCode: rcpt.code, bodyCode: dot.code, responses }
}

function buildSmallProbe(args: { sender: string; recipient: string; messageId: string; index: number }): string {
  const date = new Date().toUTCString()
  return [
    `From: smtp-warmer <${args.sender}>`,
    `To: <${args.recipient}>`,
    `Subject: smtp-warmer rate-limit probe #${args.index + 1}`,
    `Message-ID: ${args.messageId}`,
    `Date: ${date}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=us-ascii',
    'X-Auto-Response-Suppress: All',
    'Auto-Submitted: auto-generated',
    '',
    `Rate-limit probe ${args.index + 1}. Safe to delete.`,
    '',
  ].join('\r\n') + '\r\n'
}

function analyse(outcomes: EnvelopeOutcome[], requested: number): CheckResult {
  if (outcomes.length === 0) {
    return { id: 'rateLimit', title: TITLE, status: 'fail', summary: 'Sent zero envelopes.' }
  }
  const detail = outcomes.map((o) => {
    const codes = [o.rcptCode, o.bodyCode].filter((c) => c > 0).join('/')
    return `#${o.index + 1}: ${codes || 'aborted'} in ${o.rttMs}ms — ${o.responses.join(' | ')}`
  })
  const throttled = outcomes.filter(
    (o) => THROTTLED_CODES.has(o.rcptCode) || THROTTLED_CODES.has(o.bodyCode),
  )
  if (throttled.length > 0) {
    return {
      id: 'rateLimit',
      title: TITLE,
      status: 'fail',
      summary: `Throttled by server on envelope(s) ${throttled.map((o) => o.index + 1).join(', ')} (saw ${[...new Set([...throttled.map((o) => o.rcptCode), ...throttled.map((o) => o.bodyCode)])].filter((c) => THROTTLED_CODES.has(c)).join(', ')}).`,
      details: detail,
    }
  }
  if (outcomes.length < requested) {
    return {
      id: 'rateLimit',
      title: TITLE,
      status: 'fail',
      summary: `Stopped early after ${outcomes.length}/${requested} envelopes — server rejected mid-stream.`,
      details: detail,
    }
  }
  const rtts = outcomes.map((o) => o.rttMs).filter((r) => r >= 0)
  const monotonicGrowth = isMonotonic(rtts) && rtts.length >= 2 && rtts[rtts.length - 1]! > rtts[0]! * RTT_GROWTH_FACTOR
  if (monotonicGrowth) {
    return {
      id: 'rateLimit',
      title: TITLE,
      status: 'warn',
      summary: `RTT grew monotonically from ${rtts[0]}ms → ${rtts[rtts.length - 1]}ms (>${RTT_GROWTH_FACTOR}× first envelope) — server is likely soft-throttling.`,
      details: detail,
    }
  }
  return {
    id: 'rateLimit',
    title: TITLE,
    status: 'pass',
    summary: `${outcomes.length}/${requested} envelopes accepted with no throttling codes; RTT range ${Math.min(...rtts)}–${Math.max(...rtts)}ms.`,
    details: detail,
  }
}

function isMonotonic(rtts: readonly number[]): boolean {
  for (let i = 1; i < rtts.length; i++) {
    if ((rtts[i] ?? 0) < (rtts[i - 1] ?? 0)) return false
  }
  return true
}

async function authLogin(session: SmtpSession, user: string, pass: string): Promise<void> {
  const init = await session.command('AUTH LOGIN')
  if (init.code !== 334) throw new Error(`AUTH LOGIN refused: ${init.code} ${init.lines.join(' ')}`)
  const u = await session.command(Buffer.from(user, 'utf8').toString('base64'))
  if (u.code !== 334) throw new Error(`AUTH LOGIN username step refused: ${u.code} ${u.lines.join(' ')}`)
  const p = await session.command(Buffer.from(pass, 'utf8').toString('base64'))
  if (p.code !== 235) throw new Error(`AUTH LOGIN failed: ${p.code} ${p.lines.join(' ')}`)
}

function formatResp(verb: string, resp: SmtpResponse): string {
  return `${verb} ${resp.code} ${resp.lines.join(' ')}`.trim()
}

function skipped(summary: string): CheckResult {
  return { id: 'rateLimit', title: TITLE, status: 'skipped', summary }
}

export { HARD_CAP as RATE_LIMIT_HARD_CAP, DEFAULT_COUNT as RATE_LIMIT_DEFAULT_COUNT }
