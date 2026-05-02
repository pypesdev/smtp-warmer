import { defaultDnsResolver } from './dns.js'
import { connectSmtp } from './smtp.js'
import { evaluateTls } from './checks/tls.js'
import { checkAuth } from './checks/auth.js'
import { checkReputation } from './checks/reputation.js'
import { checkReverseDns } from './checks/reverseDns.js'
import { scoreChecks } from './score.js'
import type {
  CheckId,
  CheckResult,
  RunOptions,
  ScoreReport,
  SmtpClientFactory,
  SmtpSession,
} from './types.js'

const ALL_CHECKS: CheckId[] = ['tls', 'auth', 'reputation', 'reverseDns']

export async function runChecks(options: RunOptions): Promise<ScoreReport> {
  const target = options.target
  const wanted = new Set(options.checks ?? ALL_CHECKS)
  const dns = options.dnsResolver ?? defaultDnsResolver
  const factory: SmtpClientFactory = options.smtpClient ?? connectSmtp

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

  if (session) {
    try {
      await session.quit()
    } catch {
      /* swallow */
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

export { ALL_CHECKS }
