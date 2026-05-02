#!/usr/bin/env node
import { runChecks, ALL_CHECKS, OFFLINE_CHECKS, LIVE_CHECKS } from './run.js'
import { renderJson, renderReport } from './report.js'
import { RATE_LIMIT_DEFAULT_COUNT, RATE_LIMIT_HARD_CAP } from './checks/rateLimit.js'
import type { CheckId, ImapTarget, LiveOptions, SmtpTarget } from './types.js'

const VERSION = '0.2.0'

const USAGE = `smtp-warmer v${VERSION}
Diagnose 'why aren't my emails landing' for self-hosted SMTP in 30 seconds.

Usage:
  smtp-warmer test --host smtp.example.com --port 587 --user me@example.com [options]

Required (with 'test'):
  --host <hostname>            SMTP server hostname
  --port <number>              SMTP port (25, 465, 587, 2525, …)

Optional:
  --user <email>               SMTP login (also used as RCPT sandbox recipient)
  --pass <secret>              SMTP password (or read from \$SMTP_PASS)
  --from <email>               Override MAIL FROM (default: --user)
  --rcpt <email>               Override RCPT TO sandbox (default: --user)
  --ehlo <hostname>            Override EHLO/HELO hostname (default: os.hostname())
  --skip <ids>                 Comma-separated check ids to skip (${ALL_CHECKS.join('|')})
  --only <ids>                 Run only the listed comma-separated checks
  --timeout <ms>               Per-check timeout in milliseconds (default: 10000)
  --insecure-tls               Disable server-cert verification (dev only)
  --json                       Print machine-readable JSON
  --no-color                   Disable ANSI colors
  -h, --help                   Show this help
  -v, --version                Show version

Live checks (mail IS sent — opt-in):
  --live                       Enable bounceLoop + rateLimit checks (sends mail)
  --bounce-recipient <email>   Test recipient — must be the operator's own inbox.
                               Refused unless the domain matches --ehlo or is on
                               the small allow-list (gmail.com, outlook.com, …).
  --rate-count <N>             Envelope count for rateLimit (default: ${RATE_LIMIT_DEFAULT_COUNT}, cap: ${RATE_LIMIT_HARD_CAP})
  --imap-host <hostname>       IMAP server (default: replace 'smtp' prefix in --host with 'imap')
  --imap-port <number>         IMAP port (default: 993, implicit TLS)
  --imap-user <user>           IMAP login (default: --user)
  --imap-pass <secret>         IMAP password (default: --pass / \$SMTP_PASS, or \$IMAP_PASS)
  --imap-mailbox <name>        Mailbox to poll (default: INBOX)
  --bounce-poll-ms <ms>        How long to poll IMAP for the probe (default: 30000)

Exit codes:
  0  All checks passed (composite ≥ 8.0)
  1  Warnings or composite < 8.0
  2  At least one fail
  3  Bad arguments
`

interface ParsedArgs {
  command?: string
  host?: string
  port?: number
  user?: string
  pass?: string
  from?: string
  rcpt?: string
  ehlo?: string
  skip?: CheckId[]
  only?: CheckId[]
  timeoutMs?: number
  insecureTls: boolean
  json: boolean
  color: boolean
  help: boolean
  version: boolean
  live: boolean
  bounceRecipient?: string
  rateCount?: number
  imapHost?: string
  imapPort?: number
  imapUser?: string
  imapPass?: string
  imapMailbox?: string
  bouncePollMs?: number
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const out: ParsedArgs = {
    insecureTls: false,
    json: false,
    color: true,
    help: false,
    version: false,
    live: false,
  }
  const args = [...argv]
  if (args.length > 0 && args[0] && !args[0].startsWith('-')) {
    out.command = args.shift()
  }
  while (args.length > 0) {
    const arg = args.shift()!
    switch (arg) {
      case '--host':
        out.host = takeValue(args, '--host')
        break
      case '--port':
        out.port = parsePort(takeValue(args, '--port'))
        break
      case '--user':
        out.user = takeValue(args, '--user')
        break
      case '--pass':
        out.pass = takeValue(args, '--pass')
        break
      case '--from':
        out.from = takeValue(args, '--from')
        break
      case '--rcpt':
        out.rcpt = takeValue(args, '--rcpt')
        break
      case '--ehlo':
        out.ehlo = takeValue(args, '--ehlo')
        break
      case '--skip':
        out.skip = parseCheckList(takeValue(args, '--skip'), '--skip')
        break
      case '--only':
        out.only = parseCheckList(takeValue(args, '--only'), '--only')
        break
      case '--timeout':
        out.timeoutMs = parsePositiveInt(takeValue(args, '--timeout'), '--timeout')
        break
      case '--insecure-tls':
        out.insecureTls = true
        break
      case '--json':
        out.json = true
        break
      case '--no-color':
        out.color = false
        break
      case '--live':
        out.live = true
        break
      case '--bounce-recipient':
        out.bounceRecipient = takeValue(args, '--bounce-recipient')
        break
      case '--rate-count':
        out.rateCount = parseRateCount(takeValue(args, '--rate-count'))
        break
      case '--imap-host':
        out.imapHost = takeValue(args, '--imap-host')
        break
      case '--imap-port':
        out.imapPort = parsePort(takeValue(args, '--imap-port'))
        break
      case '--imap-user':
        out.imapUser = takeValue(args, '--imap-user')
        break
      case '--imap-pass':
        out.imapPass = takeValue(args, '--imap-pass')
        break
      case '--imap-mailbox':
        out.imapMailbox = takeValue(args, '--imap-mailbox')
        break
      case '--bounce-poll-ms':
        out.bouncePollMs = parsePositiveInt(takeValue(args, '--bounce-poll-ms'), '--bounce-poll-ms')
        break
      case '-h':
      case '--help':
        out.help = true
        break
      case '-v':
      case '--version':
        out.version = true
        break
      default:
        throw new BadArgs(`Unknown option: ${arg}`)
    }
  }
  return out
}

class BadArgs extends Error {}

function takeValue(args: string[], name: string): string {
  const v = args.shift()
  if (v === undefined) throw new BadArgs(`${name} requires a value`)
  return v
}

function parsePort(value: string): number {
  const n = Number.parseInt(value, 10)
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new BadArgs(`port must be an integer 1..65535, got: ${value}`)
  }
  return n
}

function parsePositiveInt(value: string, name: string): number {
  const n = Number.parseInt(value, 10)
  if (!Number.isInteger(n) || n <= 0) throw new BadArgs(`${name} must be a positive integer, got: ${value}`)
  return n
}

function parseRateCount(value: string): number {
  const n = Number.parseInt(value, 10)
  if (!Number.isInteger(n) || n < 1) {
    throw new BadArgs(`--rate-count must be an integer ≥ 1, got: ${value}`)
  }
  if (n > RATE_LIMIT_HARD_CAP) {
    throw new BadArgs(`--rate-count exceeds hard cap of ${RATE_LIMIT_HARD_CAP}, got: ${value}`)
  }
  return n
}

function parseCheckList(value: string, name: string): CheckId[] {
  const ids = value.split(',').map((s) => s.trim()).filter(Boolean)
  for (const id of ids) {
    if (!ALL_CHECKS.includes(id as CheckId)) {
      throw new BadArgs(`${name}: unknown check id "${id}". Valid: ${ALL_CHECKS.join(', ')}`)
    }
  }
  return ids as CheckId[]
}

export function resolveChecks(parsed: ParsedArgs): CheckId[] {
  if (parsed.only) return parsed.only
  const skip = new Set<CheckId>(parsed.skip ?? [])
  const baseSet = parsed.live ? ALL_CHECKS : OFFLINE_CHECKS
  return baseSet.filter((id) => !skip.has(id))
}

export function buildTarget(parsed: ParsedArgs, env: NodeJS.ProcessEnv): SmtpTarget {
  if (!parsed.host) throw new BadArgs('--host is required')
  if (!parsed.port) throw new BadArgs('--port is required')
  const target: SmtpTarget = {
    host: parsed.host,
    port: parsed.port,
    insecureTls: parsed.insecureTls,
  }
  if (parsed.user) target.user = parsed.user
  if (parsed.pass !== undefined) target.pass = parsed.pass
  else if (env.SMTP_PASS !== undefined) target.pass = env.SMTP_PASS
  if (parsed.from) target.fromAddress = parsed.from
  if (parsed.rcpt) target.rcptAddress = parsed.rcpt
  if (parsed.ehlo) target.ehloName = parsed.ehlo
  if (parsed.timeoutMs) target.timeoutMs = parsed.timeoutMs
  return target
}

export function buildLiveOptions(
  parsed: ParsedArgs,
  smtpTarget: SmtpTarget,
  env: NodeJS.ProcessEnv,
): LiveOptions | undefined {
  if (!parsed.live && !parsed.bounceRecipient) return undefined
  if (parsed.live && !parsed.bounceRecipient) {
    throw new BadArgs('--live requires --bounce-recipient (the operator\'s own inbox).')
  }
  if (!parsed.bounceRecipient) return undefined

  const out: LiveOptions = { bounceRecipient: parsed.bounceRecipient }
  if (parsed.rateCount !== undefined) out.rateCount = parsed.rateCount
  if (parsed.bouncePollMs !== undefined) out.bouncePollMs = parsed.bouncePollMs

  const imapHost = parsed.imapHost ?? deriveImapHost(smtpTarget.host)
  const imapUser = parsed.imapUser ?? smtpTarget.user
  const imapPass = parsed.imapPass ?? env.IMAP_PASS ?? smtpTarget.pass

  if (imapHost && imapUser && imapPass) {
    const imap: ImapTarget = {
      host: imapHost,
      port: parsed.imapPort ?? 993,
      user: imapUser,
      pass: imapPass,
      insecureTls: smtpTarget.insecureTls,
    }
    if (parsed.imapMailbox) imap.mailbox = parsed.imapMailbox
    if (smtpTarget.timeoutMs) imap.timeoutMs = smtpTarget.timeoutMs
    out.imap = imap
  }
  return out
}

function deriveImapHost(smtpHost: string): string {
  if (/^smtp\./i.test(smtpHost)) return 'imap.' + smtpHost.slice('smtp.'.length)
  return smtpHost
}

export function exitCodeFor(report: { composite: number; checks: { status: string }[] }): number {
  if (report.checks.some((c) => c.status === 'fail')) return 2
  if (report.composite < 8 || report.checks.some((c) => c.status === 'warn')) return 1
  return 0
}

interface CliDeps {
  env: NodeJS.ProcessEnv
  stdout: (s: string) => void
  stderr: (s: string) => void
  runChecks: typeof runChecks
}

export async function runCli(argv: readonly string[], deps: CliDeps): Promise<number> {
  let parsed: ParsedArgs
  try {
    parsed = parseArgs(argv)
  } catch (err) {
    if (err instanceof BadArgs) {
      deps.stderr(`smtp-warmer: ${err.message}\n`)
      deps.stderr(USAGE)
      return 3
    }
    throw err
  }

  if (parsed.help) {
    deps.stdout(USAGE)
    return 0
  }
  if (parsed.version) {
    deps.stdout(`${VERSION}\n`)
    return 0
  }
  if (!parsed.command) {
    deps.stderr(USAGE)
    return 3
  }
  if (parsed.command !== 'test') {
    deps.stderr(`smtp-warmer: unknown command "${parsed.command}". Try \`smtp-warmer test --help\`.\n`)
    return 3
  }

  let target: SmtpTarget
  let liveOptions: LiveOptions | undefined
  try {
    target = buildTarget(parsed, deps.env)
    liveOptions = buildLiveOptions(parsed, target, deps.env)
  } catch (err) {
    if (err instanceof BadArgs) {
      deps.stderr(`smtp-warmer: ${err.message}\n`)
      deps.stderr(USAGE)
      return 3
    }
    throw err
  }

  const report = await deps.runChecks({
    target,
    checks: resolveChecks(parsed),
    live: parsed.live,
    liveOptions,
  })
  deps.stdout(parsed.json ? renderJson(report) + '\n' : renderReport(report, { color: parsed.color }) + '\n')
  return exitCodeFor(report)
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runCli(process.argv.slice(2), {
    env: process.env,
    stdout: (s) => process.stdout.write(s),
    stderr: (s) => process.stderr.write(s),
    runChecks,
  }).then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`smtp-warmer: unexpected error: ${(err as Error).message}\n`)
      process.exit(2)
    },
  )
}

export { USAGE, VERSION, BadArgs, LIVE_CHECKS, OFFLINE_CHECKS }
