import { describe, expect, it } from 'vitest'

import { checkRateLimit, RATE_LIMIT_DEFAULT_COUNT, RATE_LIMIT_HARD_CAP } from '../src/checks/rateLimit.js'
import type { SmtpResponse, SmtpSession, SmtpTarget } from '../src/types.js'

interface ScriptedFakeOptions {
  /** Per-envelope script of {rcpt, body} response codes. */
  envelopes: Array<{ rcptCode?: number; bodyCode?: number; rcptDelay?: number; bodyDelay?: number }>
  /** Sequence of timestamps the fake clock returns; consumed in order. */
  clock?: number[]
}

type AuthPhase = 'idle' | 'awaitingUsername' | 'awaitingPassword'

function scriptedSession(opts: ScriptedFakeOptions): { session: SmtpSession; clock: () => number; sent: string[] } {
  let envIndex = -1
  const clockValues = [...(opts.clock ?? [])]
  let tickIndex = 0
  const sent: string[] = []
  let phase: AuthPhase = 'idle'

  const session: SmtpSession = {
    banner: '220 fake',
    ehloLines: ['fake ESMTP', 'AUTH LOGIN', 'PIPELINING'],
    async command(line) {
      sent.push(line)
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
      if (line.startsWith('MAIL FROM:')) {
        envIndex++
        return { code: 250, lines: ['Sender ok'] }
      }
      if (line.startsWith('RCPT TO:')) {
        const env = opts.envelopes[envIndex] ?? {}
        return { code: env.rcptCode ?? 250, lines: ['Recipient ok'] } as SmtpResponse
      }
      if (line === 'DATA') return { code: 354, lines: ['Send body'] }
      if (line === '.') {
        const env = opts.envelopes[envIndex] ?? {}
        return { code: env.bodyCode ?? 250, lines: ['Queued'] } as SmtpResponse
      }
      if (line === 'RSET') return { code: 250, lines: ['Reset ok'] }
      return { code: 250, lines: ['OK'] }
    },
    async writeRaw() {
      /* no-op */
    },
    async quit() {
      /* no-op */
    },
  }

  const clock = () => {
    if (tickIndex < clockValues.length) return clockValues[tickIndex++]!
    // Auto-tick by 50ms after the script runs out.
    return (clockValues.length === 0 ? 1_000_000 : clockValues[clockValues.length - 1]!) + (tickIndex - clockValues.length + 1) * 50
  }
  return { session, clock, sent }
}

const baseTarget: SmtpTarget = {
  host: 'smtp.example.com',
  port: 587,
  user: 'me@example.com',
  pass: 'app-pass',
}

describe('checkRateLimit', () => {
  it('passes when N envelopes are accepted with stable RTT', async () => {
    const { session, clock } = scriptedSession({
      envelopes: Array.from({ length: 5 }, () => ({})),
      // 5 envelopes, each with start/end pair of clock values.
      clock: [0, 100, 100, 200, 200, 290, 290, 380, 380, 470],
    })
    const result = await checkRateLimit({
      smtpTarget: baseTarget,
      smtpClient: async () => session,
      recipient: 'me@example.com',
      count: 5,
      now: clock,
    })
    expect(result.status).toBe('pass')
    expect(result.summary).toMatch(/5\/5 envelopes accepted/)
  })

  it('fails on a 421 throttle code', async () => {
    const { session, clock } = scriptedSession({
      envelopes: [{}, {}, { rcptCode: 421 }],
      clock: [0, 50, 50, 100, 100, 150],
    })
    const result = await checkRateLimit({
      smtpTarget: baseTarget,
      smtpClient: async () => session,
      recipient: 'me@example.com',
      count: 3,
      now: clock,
    })
    expect(result.status).toBe('fail')
    expect(result.summary).toMatch(/Throttled/)
  })

  it('fails on a 452 body-time throttle code', async () => {
    const { session, clock } = scriptedSession({
      envelopes: [{ bodyCode: 452 }],
      clock: [0, 100],
    })
    const result = await checkRateLimit({
      smtpTarget: baseTarget,
      smtpClient: async () => session,
      recipient: 'me@example.com',
      count: 1,
      now: clock,
    })
    expect(result.status).toBe('fail')
  })

  it('warns when RTT grows monotonically by more than 2× first envelope', async () => {
    const { session, clock } = scriptedSession({
      envelopes: Array.from({ length: 4 }, () => ({})),
      // RTTs: 100, 200, 400, 600 — strictly increasing and last > 2 × first.
      clock: [0, 100, 100, 300, 300, 700, 700, 1300],
    })
    const result = await checkRateLimit({
      smtpTarget: baseTarget,
      smtpClient: async () => session,
      recipient: 'me@example.com',
      count: 4,
      now: clock,
    })
    expect(result.status).toBe('warn')
    expect(result.summary).toMatch(/RTT grew/)
  })

  it('refuses an off-domain recipient', async () => {
    const result = await checkRateLimit({
      smtpTarget: { ...baseTarget, ehloName: 'mail.example.com' },
      smtpClient: async () => scriptedSession({ envelopes: [] }).session,
      recipient: 'someone@unrelated.test',
      count: 3,
    })
    expect(result.status).toBe('fail')
    expect(result.summary).toMatch(/own inbox/)
  })

  it('clamps count to the hard cap', async () => {
    const { session, clock } = scriptedSession({
      envelopes: Array.from({ length: RATE_LIMIT_HARD_CAP }, () => ({})),
      clock: Array.from({ length: RATE_LIMIT_HARD_CAP * 2 }, (_, i) => i * 10),
    })
    const result = await checkRateLimit({
      smtpTarget: baseTarget,
      smtpClient: async () => session,
      recipient: 'me@example.com',
      count: 9999,
      now: clock,
    })
    expect(result.status).toBe('pass')
    expect(result.summary).toMatch(new RegExp(`${RATE_LIMIT_HARD_CAP}\\/${RATE_LIMIT_HARD_CAP}`))
  })

  it('exposes default count + hard cap constants', () => {
    expect(RATE_LIMIT_DEFAULT_COUNT).toBe(5)
    expect(RATE_LIMIT_HARD_CAP).toBe(20)
  })
})
