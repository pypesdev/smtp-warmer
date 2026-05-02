import * as os from 'node:os'
import { randomBytes } from 'node:crypto'

import type {
  CheckResult,
  ImapClientFactory,
  ImapTarget,
  SmtpClientFactory,
  SmtpTarget,
} from '../types.js'

/**
 * Mailbox providers we trust as "operator's own inbox" even when their domain
 * doesn't match the SMTP relay's EHLO hostname.
 */
export const ALLOWED_RECIPIENT_DOMAINS: readonly string[] = [
  'gmail.com',
  'googlemail.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'fastmail.com',
  'fastmail.fm',
  'icloud.com',
  'me.com',
  'pm.me',
  'protonmail.com',
]

const TITLE = 'Bounce-loop / Return-Path'

export interface BounceLoopOptions {
  smtpTarget: SmtpTarget
  imapTarget: ImapTarget
  recipient: string
  /** Override MAIL FROM (defaults to smtpTarget.fromAddress or smtpTarget.user). */
  from?: string
  smtpClient: SmtpClientFactory
  imapClient: ImapClientFactory
  /** How long to poll IMAP for the inbound copy, ms. Default 30s. */
  pollMs?: number
  /** Per-poll-attempt delay, ms. Default 2s. */
  pollIntervalMs?: number
  /** Override the EHLO domain used when validating `recipient`. */
  ehloHost?: string
  /** Inject `now()` for deterministic Message-ID generation in tests. */
  now?: () => number
  /** Inject a sleep impl for deterministic polling in tests. */
  sleep?: (ms: number) => Promise<void>
}

/**
 * Send one envelope to the operator's own inbox, reconnect via IMAP, and
 * verify the delivered message's Return-Path header matches MAIL FROM. Fails
 * if delivery never lands or Return-Path is rewritten.
 *
 * UNLIKE the v0.1 auth check, this one ACTUALLY SENDS MAIL — gated behind an
 * explicit recipient + a `--live` flag at the CLI layer.
 */
export async function checkBounceLoop(options: BounceLoopOptions): Promise<CheckResult> {
  const sender = options.from ?? options.smtpTarget.fromAddress ?? options.smtpTarget.user
  if (!sender) {
    return skipped('No --user / --from configured — cannot fingerprint Return-Path.')
  }

  const ehloHost = options.ehloHost ?? options.smtpTarget.ehloName ?? os.hostname()
  try {
    validateRecipient(options.recipient, sender, ehloHost)
  } catch (err) {
    return {
      id: 'bounceLoop',
      title: TITLE,
      status: 'fail',
      summary: (err as Error).message,
    }
  }

  const now = options.now ?? Date.now
  const messageId = `<smtp-warmer-${now()}-${randomBytes(6).toString('hex')}@${ehloHost}>`
  const subject = `smtp-warmer bounceLoop probe ${now()}`

  const sendDetails: string[] = []
  try {
    await sendProbe({
      smtpTarget: options.smtpTarget,
      smtpClient: options.smtpClient,
      sender,
      recipient: options.recipient,
      messageId,
      subject,
      ehloHost,
    })
    sendDetails.push(`Sent envelope ${messageId} → ${options.recipient}.`)
  } catch (err) {
    return {
      id: 'bounceLoop',
      title: TITLE,
      status: 'fail',
      summary: `Send failed: ${(err as Error).message}`,
    }
  }

  const pollMs = options.pollMs ?? 30_000
  const pollIntervalMs = options.pollIntervalMs ?? 2_000
  const sleep = options.sleep ?? defaultSleep

  let imap
  try {
    imap = await options.imapClient(options.imapTarget)
  } catch (err) {
    return {
      id: 'bounceLoop',
      title: TITLE,
      status: 'fail',
      summary: `IMAP connect failed: ${(err as Error).message}`,
      details: sendDetails,
    }
  }

  try {
    await imap.selectMailbox(options.imapTarget.mailbox ?? 'INBOX')
  } catch (err) {
    await safeLogout(imap)
    return {
      id: 'bounceLoop',
      title: TITLE,
      status: 'fail',
      summary: `IMAP SELECT failed: ${(err as Error).message}`,
      details: sendDetails,
    }
  }

  const deadline = now() + pollMs
  let uid: number | undefined
  let attempts = 0
  while (now() < deadline) {
    attempts++
    try {
      const uids = await imap.searchHeader('Message-ID', messageId)
      if (uids.length > 0) {
        uid = uids[uids.length - 1]
        break
      }
    } catch (err) {
      sendDetails.push(`Poll #${attempts}: SEARCH error ${(err as Error).message}`)
    }
    if (now() + pollIntervalMs >= deadline) break
    await sleep(pollIntervalMs)
  }

  if (uid === undefined) {
    await safeLogout(imap)
    return {
      id: 'bounceLoop',
      title: TITLE,
      status: 'fail',
      summary: `Probe never landed in ${options.imapTarget.mailbox ?? 'INBOX'} after ${attempts} poll(s) over ${pollMs}ms — message bounced or was filtered.`,
      details: sendDetails,
    }
  }
  sendDetails.push(`Found UID ${uid} after ${attempts} poll attempt(s).`)

  let headerBlock = ''
  try {
    headerBlock = await imap.fetchHeaders(uid, ['Return-Path', 'Message-ID', 'From'])
  } catch (err) {
    await safeLogout(imap)
    return {
      id: 'bounceLoop',
      title: TITLE,
      status: 'fail',
      summary: `IMAP FETCH failed: ${(err as Error).message}`,
      details: sendDetails,
    }
  }
  await safeLogout(imap)

  const headers = parseHeaders(headerBlock)
  const returnPath = headers['return-path']
  if (!returnPath) {
    return {
      id: 'bounceLoop',
      title: TITLE,
      status: 'warn',
      summary: 'Message landed but no Return-Path header was present.',
      details: [...sendDetails, `Headers: ${headerBlock.replace(/\r?\n/g, ' | ').slice(0, 500)}`],
    }
  }

  const expected = sender.toLowerCase()
  const got = stripBrackets(returnPath).toLowerCase()
  if (got === expected) {
    return {
      id: 'bounceLoop',
      title: TITLE,
      status: 'pass',
      summary: `Probe round-tripped; Return-Path:<${got}> matches MAIL FROM.`,
      details: sendDetails,
    }
  }
  return {
    id: 'bounceLoop',
    title: TITLE,
    status: 'fail',
    summary: `Return-Path rewritten: expected <${expected}> but inbox shows <${got}>. SRS, sender-rewriting, or bounce loop detected.`,
    details: sendDetails,
  }
}

interface SendArgs {
  smtpTarget: SmtpTarget
  smtpClient: SmtpClientFactory
  sender: string
  recipient: string
  messageId: string
  subject: string
  ehloHost: string
}

async function sendProbe(args: SendArgs): Promise<void> {
  const session = await args.smtpClient(args.smtpTarget)
  try {
    if (args.smtpTarget.pass !== undefined && args.smtpTarget.user !== undefined) {
      await authLogin(session, args.smtpTarget.user, args.smtpTarget.pass)
    }
    const mail = await session.command(`MAIL FROM:<${args.sender}>`)
    if (mail.code >= 400) throw new Error(`MAIL FROM rejected: ${mail.code} ${mail.lines.join(' ')}`)
    const rcpt = await session.command(`RCPT TO:<${args.recipient}>`)
    if (rcpt.code >= 400) throw new Error(`RCPT TO rejected: ${rcpt.code} ${rcpt.lines.join(' ')}`)
    const data = await session.command('DATA')
    if (data.code !== 354) throw new Error(`DATA refused: ${data.code} ${data.lines.join(' ')}`)
    const body = buildProbeMessage(args)
    if (!session.writeRaw) {
      throw new Error('SMTP session does not support writeRaw — cannot send DATA payload.')
    }
    await session.writeRaw(body)
    const dot = await session.command('.')
    if (dot.code >= 400) throw new Error(`Server rejected message body: ${dot.code} ${dot.lines.join(' ')}`)
  } finally {
    try {
      await session.quit()
    } catch {
      /* ignore */
    }
  }
}

async function authLogin(
  session: { command: (line: string) => Promise<{ code: number; lines: string[] }> },
  user: string,
  pass: string,
): Promise<void> {
  const init = await session.command('AUTH LOGIN')
  if (init.code !== 334) throw new Error(`AUTH LOGIN refused: ${init.code} ${init.lines.join(' ')}`)
  const u = await session.command(Buffer.from(user, 'utf8').toString('base64'))
  if (u.code !== 334) throw new Error(`AUTH LOGIN username step refused: ${u.code} ${u.lines.join(' ')}`)
  const p = await session.command(Buffer.from(pass, 'utf8').toString('base64'))
  if (p.code !== 235) throw new Error(`AUTH LOGIN failed: ${p.code} ${p.lines.join(' ')}`)
}

function buildProbeMessage(args: SendArgs): string {
  const date = new Date().toUTCString()
  return [
    `From: smtp-warmer <${args.sender}>`,
    `To: <${args.recipient}>`,
    `Subject: ${args.subject}`,
    `Message-ID: ${args.messageId}`,
    `Date: ${date}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=us-ascii',
    'X-Auto-Response-Suppress: All',
    'Auto-Submitted: auto-generated',
    '',
    'This is an automated smtp-warmer bounceLoop probe.',
    'It verifies that messages sent through this relay return without being',
    'rewritten or rejected by your own inbox. Safe to delete.',
    '',
  ].join('\r\n') + '\r\n'
}

export function validateRecipient(recipient: string, user: string, ehloHost: string): void {
  if (!recipient.includes('@')) {
    throw new Error(`bounce-recipient ${recipient} is not an email address.`)
  }
  const [, rawDomain] = recipient.split('@')
  const recDomain = (rawDomain ?? '').toLowerCase()
  if (recipient.toLowerCase() === user.toLowerCase()) return
  const ehloLower = ehloHost.toLowerCase()
  if (recDomain && (ehloLower === recDomain || ehloLower.endsWith('.' + recDomain) || recDomain.endsWith('.' + ehloLower))) {
    return
  }
  if (ALLOWED_RECIPIENT_DOMAINS.includes(recDomain)) return
  throw new Error(
    `bounce-recipient must be your own inbox: domain "${recDomain}" doesn't match EHLO "${ehloHost}" and isn't in the allow-list (${ALLOWED_RECIPIENT_DOMAINS.join(', ')}).`,
  )
}

function parseHeaders(block: string): Record<string, string> {
  const out: Record<string, string> = {}
  const lines = block.split(/\r?\n/)
  let currentKey: string | undefined
  for (const line of lines) {
    if (!line) continue
    if (/^\s/.test(line) && currentKey) {
      out[currentKey] += ' ' + line.trim()
      continue
    }
    const colon = line.indexOf(':')
    if (colon === -1) continue
    const key = line.slice(0, colon).toLowerCase().trim()
    const value = line.slice(colon + 1).trim()
    out[key] = value
    currentKey = key
  }
  return out
}

function stripBrackets(value: string): string {
  return value.replace(/^<|>$/g, '').trim()
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

async function safeLogout(imap: { logout: () => Promise<void> }): Promise<void> {
  try {
    await imap.logout()
  } catch {
    /* ignore */
  }
}

function skipped(summary: string): CheckResult {
  return {
    id: 'bounceLoop',
    title: TITLE,
    status: 'skipped',
    summary,
  }
}
