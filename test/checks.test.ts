import { describe, expect, it } from 'vitest'

import { evaluateTls } from '../src/checks/tls.js'
import { checkAuth } from '../src/checks/auth.js'
import { checkReputation } from '../src/checks/reputation.js'
import { checkReverseDns } from '../src/checks/reverseDns.js'
import { dnsblQueryName } from '../src/dns.js'
import type { DnsResolver, SmtpResponse, SmtpSession, SmtpTarget, TlsInfo } from '../src/types.js'

function fakeSession(opts: {
  ehloLines?: string[]
  tls?: TlsInfo
  responder?: (line: string) => SmtpResponse
}): SmtpSession {
  const responder = opts.responder ?? (() => ({ code: 250, lines: ['OK'] }))
  return {
    banner: '220 fake',
    ehloLines: opts.ehloLines ?? ['fake ESMTP', 'AUTH LOGIN PLAIN', 'STARTTLS'],
    tls: opts.tls,
    async command(line) {
      return responder(line)
    },
    async quit() {
      /* no-op */
    },
  }
}

function fakeDns(overrides: Partial<DnsResolver>): DnsResolver {
  return {
    async resolveTxt() {
      return []
    },
    async resolve4() {
      return []
    },
    async reverse() {
      return []
    },
    ...overrides,
  }
}

function notFound(): NodeJS.ErrnoException {
  const err = new Error('not found') as NodeJS.ErrnoException
  err.code = 'ENOTFOUND'
  return err
}

describe('evaluateTls', () => {
  it('passes on TLS 1.3 with a fresh cert', () => {
    const result = evaluateTls({
      protocol: 'TLSv1.3',
      cipher: 'TLS_AES_256_GCM_SHA384',
      authorized: true,
      daysUntilExpiry: 90,
      certSubject: 'CN=smtp.example.com',
      certIssuer: 'CN=Example CA',
    })
    expect(result.status).toBe('pass')
  })

  it('warns on TLS 1.2 (still works but lower than 1.3)', () => {
    const result = evaluateTls({
      protocol: 'TLSv1.2',
      cipher: 'ECDHE-RSA-AES256-GCM-SHA384',
      authorized: true,
      daysUntilExpiry: 90,
    })
    expect(result.status).toBe('warn')
  })

  it('fails on deprecated protocols', () => {
    const result = evaluateTls({
      protocol: 'TLSv1',
      cipher: 'AES256-SHA',
      authorized: true,
      daysUntilExpiry: 90,
    })
    expect(result.status).toBe('fail')
  })

  it('fails on weak cipher', () => {
    const result = evaluateTls({
      protocol: 'TLSv1.2',
      cipher: 'RC4-SHA',
      authorized: true,
      daysUntilExpiry: 90,
    })
    expect(result.status).toBe('fail')
  })

  it('fails on expired cert', () => {
    const result = evaluateTls({
      protocol: 'TLSv1.3',
      cipher: 'TLS_AES_256_GCM_SHA384',
      authorized: false,
      daysUntilExpiry: -3,
      authorizationError: 'CERT_HAS_EXPIRED',
    })
    expect(result.status).toBe('fail')
  })

  it('warns on near-expiry cert', () => {
    const result = evaluateTls({
      protocol: 'TLSv1.3',
      cipher: 'TLS_AES_256_GCM_SHA384',
      authorized: true,
      daysUntilExpiry: 7,
    })
    expect(result.status).toBe('warn')
  })

  it('fails when no TLS at all', () => {
    expect(evaluateTls(undefined).status).toBe('fail')
  })
})

describe('checkAuth', () => {
  const baseTarget: SmtpTarget = {
    host: 'smtp.example.com',
    port: 587,
    user: 'me@example.com',
    pass: 'app-password',
  }

  it('skips when no user is configured', async () => {
    const result = await checkAuth(fakeSession({}), { host: baseTarget.host, port: baseTarget.port })
    expect(result.status).toBe('skipped')
  })

  it('fails when EHLO does not advertise AUTH', async () => {
    const result = await checkAuth(fakeSession({ ehloLines: ['fake ESMTP', 'PIPELINING'] }), baseTarget)
    expect(result.status).toBe('fail')
    expect(result.summary).toMatch(/did not advertise AUTH/)
  })

  it('passes on AUTH LOGIN + RCPT to own address (no DATA sent)', async () => {
    const sentCommands: string[] = []
    const session = fakeSession({
      responder: (line) => {
        sentCommands.push(line)
        if (line === 'AUTH LOGIN') return { code: 334, lines: ['VXNlcm5hbWU6'] }
        if (line === Buffer.from('me@example.com').toString('base64')) return { code: 334, lines: ['UGFzc3dvcmQ6'] }
        if (line === Buffer.from('app-password').toString('base64')) return { code: 235, lines: ['Authenticated'] }
        if (line.startsWith('MAIL FROM:')) return { code: 250, lines: ['Sender ok'] }
        if (line.startsWith('RCPT TO:')) return { code: 250, lines: ['Recipient ok'] }
        if (line === 'RSET') return { code: 250, lines: ['Reset ok'] }
        return { code: 502, lines: ['Unexpected'] }
      },
    })
    const result = await checkAuth(session, baseTarget)
    expect(result.status).toBe('pass')
    expect(sentCommands).toContain('RSET')
    expect(sentCommands.every((c) => !c.startsWith('DATA'))).toBe(true)
  })

  it('fails on bad password', async () => {
    const session = fakeSession({
      responder: (line) => {
        if (line === 'AUTH LOGIN') return { code: 334, lines: ['VXNlcm5hbWU6'] }
        if (line === Buffer.from('me@example.com').toString('base64')) return { code: 334, lines: ['UGFzc3dvcmQ6'] }
        if (line === Buffer.from('app-password').toString('base64')) return { code: 535, lines: ['5.7.8 Bad credentials'] }
        return { code: 502, lines: ['Unexpected'] }
      },
    })
    const result = await checkAuth(session, baseTarget)
    expect(result.status).toBe('fail')
    expect(result.summary).toMatch(/AUTH LOGIN failed/)
  })

  it('fails on permanent RCPT rejection', async () => {
    const session = fakeSession({
      responder: (line) => {
        if (line === 'AUTH LOGIN') return { code: 334, lines: ['VXNlcm5hbWU6'] }
        if (line === Buffer.from('me@example.com').toString('base64')) return { code: 334, lines: ['UGFzc3dvcmQ6'] }
        if (line === Buffer.from('app-password').toString('base64')) return { code: 235, lines: ['Authenticated'] }
        if (line.startsWith('MAIL FROM:')) return { code: 250, lines: ['Sender ok'] }
        if (line.startsWith('RCPT TO:')) return { code: 550, lines: ['Recipient rejected'] }
        if (line === 'RSET') return { code: 250, lines: ['Reset ok'] }
        return { code: 502, lines: ['Unexpected'] }
      },
    })
    const result = await checkAuth(session, baseTarget)
    expect(result.status).toBe('fail')
    expect(result.summary).toMatch(/permanently rejected RCPT/)
  })
})

describe('dnsblQueryName', () => {
  it('reverses dotted-quad and prepends the zone', () => {
    expect(dnsblQueryName('1.2.3.4', 'zen.spamhaus.org')).toBe('4.3.2.1.zen.spamhaus.org')
  })

  it('rejects non-IPv4', () => {
    expect(() => dnsblQueryName('::1', 'zen.spamhaus.org')).toThrow()
    expect(() => dnsblQueryName('1.2.3', 'zen.spamhaus.org')).toThrow()
  })
})

describe('checkReputation', () => {
  const zones = [
    { zone: 'zen.spamhaus.org', label: 'Spamhaus ZEN' },
    { zone: 'b.barracudacentral.org', label: 'Barracuda' },
  ]

  it('passes when no DNSBL lists the IP', async () => {
    const dns = fakeDns({
      async resolve4(name) {
        if (name === 'smtp.example.com') return ['198.51.100.5']
        throw notFound()
      },
    })
    const result = await checkReputation('smtp.example.com', dns, { zones })
    expect(result.status).toBe('pass')
  })

  it('fails when at least one DNSBL lists the IP', async () => {
    const dns = fakeDns({
      async resolve4(name) {
        if (name === 'smtp.example.com') return ['198.51.100.5']
        if (name === '5.100.51.198.zen.spamhaus.org') return ['127.0.0.2']
        throw notFound()
      },
    })
    const result = await checkReputation('smtp.example.com', dns, { zones })
    expect(result.status).toBe('fail')
    expect(result.summary).toMatch(/DNSBL listing/)
  })

  it('warns on lookup error rather than declaring clean', async () => {
    const dns = fakeDns({
      async resolve4(name) {
        if (name === 'smtp.example.com') return ['198.51.100.5']
        if (name === '5.100.51.198.zen.spamhaus.org') {
          const err = new Error('SERVFAIL') as NodeJS.ErrnoException
          err.code = 'ESERVFAIL'
          throw err
        }
        throw notFound()
      },
    })
    const result = await checkReputation('smtp.example.com', dns, { zones })
    expect(result.status).toBe('warn')
  })
})

describe('checkReverseDns', () => {
  it('passes on forward-confirmed PTR', async () => {
    const dns = fakeDns({
      async resolve4(name) {
        if (name === 'smtp.example.com') return ['198.51.100.5']
        if (name === 'smtp.example.com.') return ['198.51.100.5']
        if (name === 'mail.example.com') return ['198.51.100.5']
        throw notFound()
      },
      async reverse(ip) {
        if (ip === '198.51.100.5') return ['mail.example.com']
        throw notFound()
      },
    })
    const result = await checkReverseDns('smtp.example.com', dns)
    expect(result.status).toBe('pass')
  })

  it('warns when PTR exists but does not forward-confirm', async () => {
    const dns = fakeDns({
      async resolve4(name) {
        if (name === 'smtp.example.com') return ['198.51.100.5']
        if (name === 'wrong.example.com') return ['203.0.113.99']
        throw notFound()
      },
      async reverse(ip) {
        if (ip === '198.51.100.5') return ['wrong.example.com']
        throw notFound()
      },
    })
    const result = await checkReverseDns('smtp.example.com', dns)
    expect(result.status).toBe('warn')
  })

  it('fails when no PTR is configured', async () => {
    const dns = fakeDns({
      async resolve4(name) {
        if (name === 'smtp.example.com') return ['198.51.100.5']
        throw notFound()
      },
      async reverse() {
        throw notFound()
      },
    })
    const result = await checkReverseDns('smtp.example.com', dns)
    expect(result.status).toBe('fail')
  })
})
