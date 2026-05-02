import { describe, expect, it } from 'vitest'

import { ALLOWED_RECIPIENT_DOMAINS, checkBounceLoop, validateRecipient } from '../src/checks/bounceLoop.js'
import type { ImapSession, SmtpResponse, SmtpSession, SmtpTarget } from '../src/types.js'

interface FakeSmtpOptions {
  responder?: (line: string) => SmtpResponse
  capture?: (line: string) => void
  captureRaw?: (data: string) => void
}

function fakeSmtpSession(opts: FakeSmtpOptions = {}): SmtpSession {
  const responder = opts.responder ?? makeDefaultResponder()
  return {
    banner: '220 fake',
    ehloLines: ['fake ESMTP', 'AUTH LOGIN', 'PIPELINING'],
    async command(line) {
      opts.capture?.(line)
      return responder(line)
    },
    async writeRaw(data) {
      opts.captureRaw?.(data)
    },
    async quit() {
      /* no-op */
    },
  }
}

type Phase = 'idle' | 'awaitingUsername' | 'awaitingPassword'

function makeDefaultResponder(): (line: string) => SmtpResponse {
  let phase: Phase = 'idle'
  return (line: string): SmtpResponse => {
    if (line === 'AUTH LOGIN') {
      phase = 'awaitingUsername'
      return { code: 334, lines: ['VXNlcm5hbWU6'] }
    }
    if (phase === 'awaitingUsername') {
      phase = 'awaitingPassword'
      return { code: 334, lines: ['UGFzc3dvcmQ6'] }
    }
    if (phase === 'awaitingPassword') {
      phase = 'idle'
      return { code: 235, lines: ['Authenticated'] }
    }
    if (line.startsWith('MAIL FROM:')) return { code: 250, lines: ['Sender ok'] }
    if (line.startsWith('RCPT TO:')) return { code: 250, lines: ['Recipient ok'] }
    if (line === 'DATA') return { code: 354, lines: ['Send body'] }
    if (line === '.') return { code: 250, lines: ['OK queued as ABCD'] }
    if (line === 'RSET') return { code: 250, lines: ['Reset ok'] }
    return { code: 250, lines: ['OK'] }
  }
}


interface FakeImapOptions {
  uids?: number[]
  headers?: string
  /** If true, throw from selectMailbox(). */
  selectFails?: boolean
}

function fakeImapSession(opts: FakeImapOptions = {}): ImapSession {
  return {
    async selectMailbox() {
      if (opts.selectFails) throw new Error('NO mailbox does not exist')
    },
    async searchHeader() {
      return opts.uids ?? []
    },
    async fetchHeaders() {
      return opts.headers ?? ''
    },
    async logout() {
      /* no-op */
    },
  }
}

const baseSmtp: SmtpTarget = {
  host: 'smtp.example.com',
  port: 587,
  user: 'me@example.com',
  pass: 'app-pass',
}

describe('validateRecipient', () => {
  it('accepts the operator\'s own address', () => {
    expect(() => validateRecipient('me@example.com', 'me@example.com', 'mail.example.com')).not.toThrow()
  })

  it('accepts a recipient on the same EHLO domain', () => {
    expect(() => validateRecipient('test@example.com', 'me@example.com', 'mail.example.com')).not.toThrow()
  })

  it('accepts a subdomain match either way', () => {
    expect(() => validateRecipient('test@mail.example.com', 'me@x.com', 'example.com')).not.toThrow()
    expect(() => validateRecipient('test@example.com', 'me@x.com', 'mail.example.com')).not.toThrow()
  })

  it('accepts allow-listed providers', () => {
    for (const domain of ALLOWED_RECIPIENT_DOMAINS) {
      expect(() => validateRecipient(`me@${domain}`, 'op@x.com', 'self-hosted-relay')).not.toThrow()
    }
  })

  it('refuses an unrelated domain', () => {
    expect(() => validateRecipient('attacker@evil.com', 'me@example.com', 'mail.example.com')).toThrow(
      /must be your own inbox/,
    )
  })

  it('refuses a non-email value', () => {
    expect(() => validateRecipient('not-an-email', 'me@example.com', 'mail.example.com')).toThrow(/not an email/)
  })
})

describe('checkBounceLoop', () => {
  const baseOpts = {
    smtpTarget: baseSmtp,
    imapTarget: { host: 'imap.example.com', port: 993, user: 'me@example.com', pass: 'app-pass' },
    recipient: 'me@example.com',
    sleep: async () => undefined,
    now: (() => {
      let t = 1_700_000_000_000
      return () => (t += 250)
    })(),
  }

  it('passes when the probe lands and Return-Path matches MAIL FROM', async () => {
    const result = await checkBounceLoop({
      ...baseOpts,
      smtpClient: async () => fakeSmtpSession(),
      imapClient: async () =>
        fakeImapSession({
          uids: [42],
          headers: 'Return-Path: <me@example.com>\r\nMessage-ID: <whatever>\r\nFrom: smtp-warmer <me@example.com>\r\n',
        }),
    })
    expect(result.status).toBe('pass')
    expect(result.summary).toMatch(/round-tripped/i)
  })

  it('fails when Return-Path is rewritten by the relay', async () => {
    const result = await checkBounceLoop({
      ...baseOpts,
      smtpClient: async () => fakeSmtpSession(),
      imapClient: async () =>
        fakeImapSession({
          uids: [42],
          headers: 'Return-Path: <bounce-srs0=abcd@relay.example.net>\r\nMessage-ID: <whatever>\r\n',
        }),
    })
    expect(result.status).toBe('fail')
    expect(result.summary).toMatch(/Return-Path rewritten/)
  })

  it('warns when the message lands but has no Return-Path header', async () => {
    const result = await checkBounceLoop({
      ...baseOpts,
      smtpClient: async () => fakeSmtpSession(),
      imapClient: async () => fakeImapSession({ uids: [99], headers: 'From: <me@example.com>\r\n' }),
    })
    expect(result.status).toBe('warn')
  })

  it('fails when the message never appears in the inbox', async () => {
    const result = await checkBounceLoop({
      ...baseOpts,
      pollMs: 5,
      pollIntervalMs: 1,
      smtpClient: async () => fakeSmtpSession(),
      imapClient: async () => fakeImapSession({ uids: [] }),
    })
    expect(result.status).toBe('fail')
    expect(result.summary).toMatch(/never landed/i)
  })

  it('fails when the bounce-recipient is unrelated to EHLO and not allow-listed', async () => {
    const result = await checkBounceLoop({
      ...baseOpts,
      recipient: 'someone@unrelated.test',
      smtpClient: async () => fakeSmtpSession(),
      imapClient: async () => fakeImapSession({ uids: [1], headers: 'Return-Path: <me@example.com>\r\n' }),
    })
    expect(result.status).toBe('fail')
    expect(result.summary).toMatch(/own inbox/)
  })

  it('fails when the relay rejects MAIL FROM', async () => {
    const fallback = makeDefaultResponder()
    const result = await checkBounceLoop({
      ...baseOpts,
      smtpClient: async () =>
        fakeSmtpSession({
          responder: (line) => {
            if (line.startsWith('MAIL FROM:')) return { code: 550, lines: ['Sender denied'] }
            return fallback(line)
          },
        }),
      imapClient: async () => fakeImapSession({ uids: [], headers: '' }),
    })
    expect(result.status).toBe('fail')
    expect(result.summary).toMatch(/MAIL FROM rejected/)
  })

  it('actually streams a DATA payload terminated by . (no payload bypass)', async () => {
    const captured: string[] = []
    let rawPayload = ''
    await checkBounceLoop({
      ...baseOpts,
      smtpClient: async () =>
        fakeSmtpSession({
          capture: (line) => captured.push(line),
          captureRaw: (data) => {
            rawPayload = data
          },
        }),
      imapClient: async () =>
        fakeImapSession({
          uids: [1],
          headers: 'Return-Path: <me@example.com>\r\nMessage-ID: <x>\r\n',
        }),
    })
    expect(rawPayload).toMatch(/Subject: smtp-warmer bounceLoop probe/)
    expect(rawPayload.endsWith('\r\n')).toBe(true)
    expect(captured).toContain('DATA')
    expect(captured).toContain('.')
  })
})
