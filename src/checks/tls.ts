import type { CheckResult, SmtpSession, TlsInfo } from '../types.js'

const MIN_PROTOCOL_RANK: Record<string, number> = {
  'TLSv1': 1,
  'TLSv1.1': 1,
  'TLSv1.2': 2,
  'TLSv1.3': 3,
}

const WEAK_CIPHER_PATTERNS = [/RC4/i, /3DES/i, /\bDES\b/i, /MD5/i, /NULL/i, /EXPORT/i]

const EXPIRY_WARN_DAYS = 14

export function evaluateTls(tls: TlsInfo | undefined): CheckResult {
  if (!tls) {
    return {
      id: 'tls',
      title: 'TLS handshake',
      status: 'fail',
      summary: 'No TLS — server did not advertise STARTTLS and port is not implicit-TLS.',
      details: ['Modern relays require encrypted transport. Mailbox providers will silently downgrade reputation.'],
    }
  }

  const details: string[] = []
  const warnings: string[] = []
  const failures: string[] = []

  details.push(`Protocol: ${tls.protocol ?? 'unknown'}`)
  details.push(`Cipher: ${tls.cipher}`)
  if (tls.certSubject) details.push(`Cert subject: ${tls.certSubject}`)
  if (tls.certIssuer) details.push(`Cert issuer: ${tls.certIssuer}`)
  if (tls.certValidTo) details.push(`Cert valid to: ${tls.certValidTo}`)

  if (!tls.authorized) {
    failures.push(
      tls.authorizationError
        ? `Server certificate did not validate: ${tls.authorizationError}`
        : 'Server certificate did not validate against the system trust store.',
    )
  }

  const protocolRank = tls.protocol ? MIN_PROTOCOL_RANK[tls.protocol] : undefined
  if (protocolRank === undefined) {
    warnings.push(`Unknown TLS protocol: ${tls.protocol ?? 'null'}`)
  } else if (protocolRank < 2) {
    failures.push(`TLS ${tls.protocol} is deprecated — upgrade to TLS 1.2 or 1.3.`)
  } else if (protocolRank < 3) {
    warnings.push('TLS 1.2 still works but mailbox providers prefer 1.3.')
  }

  if (WEAK_CIPHER_PATTERNS.some((pat) => pat.test(tls.cipher))) {
    failures.push(`Weak cipher in use: ${tls.cipher}`)
  }

  if (tls.daysUntilExpiry !== undefined) {
    if (tls.daysUntilExpiry < 0) {
      failures.push(`Certificate expired ${Math.abs(tls.daysUntilExpiry)} days ago.`)
    } else if (tls.daysUntilExpiry <= EXPIRY_WARN_DAYS) {
      warnings.push(`Certificate expires in ${tls.daysUntilExpiry} days — renew soon.`)
    }
  }

  if (failures.length > 0) {
    return {
      id: 'tls',
      title: 'TLS handshake',
      status: 'fail',
      summary: failures[0]!,
      details: [...failures.slice(1), ...warnings, ...details],
    }
  }
  if (warnings.length > 0) {
    return {
      id: 'tls',
      title: 'TLS handshake',
      status: 'warn',
      summary: warnings[0]!,
      details: [...warnings.slice(1), ...details],
    }
  }
  return {
    id: 'tls',
    title: 'TLS handshake',
    status: 'pass',
    summary: `Negotiated ${tls.protocol ?? 'TLS'} with ${tls.cipher}.`,
    details,
  }
}

export async function checkTls(session: SmtpSession): Promise<CheckResult> {
  return evaluateTls(session.tls)
}
