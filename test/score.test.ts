import { describe, expect, it } from 'vitest'

import { DEFAULT_WEIGHTS, scoreChecks } from '../src/score.js'
import type { CheckId, CheckResult } from '../src/types.js'

function r(id: CheckId, status: CheckResult['status']): CheckResult {
  return { id, title: id, status, summary: '' }
}

describe('scoreChecks', () => {
  it('all pass → 10', () => {
    const result = scoreChecks([
      r('tls', 'pass'),
      r('auth', 'pass'),
      r('reputation', 'pass'),
      r('reverseDns', 'pass'),
    ])
    expect(result.composite).toBe(10)
  })

  it('all fail → 0', () => {
    const result = scoreChecks([
      r('tls', 'fail'),
      r('auth', 'fail'),
      r('reputation', 'fail'),
      r('reverseDns', 'fail'),
    ])
    expect(result.composite).toBe(0)
  })

  it('warns are worth 0.5 of weight', () => {
    const result = scoreChecks([
      r('tls', 'warn'),
      r('auth', 'warn'),
      r('reputation', 'warn'),
      r('reverseDns', 'warn'),
    ])
    expect(result.composite).toBe(5)
  })

  it('skipped checks are excluded from numerator and denominator', () => {
    const all = scoreChecks([r('tls', 'fail'), r('auth', 'pass'), r('reputation', 'skipped'), r('reverseDns', 'skipped')])
    // Only tls (weight 3 = fail) and auth (weight 3 = pass) count → 3 / 6 → 5.0
    expect(all.composite).toBe(5)
  })

  it('every check skipped → 0', () => {
    expect(scoreChecks([r('tls', 'skipped')]).composite).toBe(0)
  })

  it('weights influence the score (tls heavier than reputation by default)', () => {
    const tlsOnlyFails = scoreChecks([
      r('tls', 'fail'),
      r('auth', 'pass'),
      r('reputation', 'pass'),
      r('reverseDns', 'pass'),
    ]).composite
    const repOnlyFails = scoreChecks([
      r('tls', 'pass'),
      r('auth', 'pass'),
      r('reputation', 'fail'),
      r('reverseDns', 'pass'),
    ]).composite
    expect(tlsOnlyFails).toBeLessThan(repOnlyFails)
    // Sanity: with default weights {tls:3, auth:3, reputation:2, reverseDns:2}
    // tls fail → (3+2+2)/10 = 7.0 ; reputation fail → (3+3+2)/10 = 8.0
    expect(tlsOnlyFails).toBe(7)
    expect(repOnlyFails).toBe(8)
  })

  it('caller can override weights', () => {
    const result = scoreChecks(
      [r('tls', 'fail'), r('auth', 'pass'), r('reputation', 'pass'), r('reverseDns', 'pass')],
      { ...DEFAULT_WEIGHTS, tls: 0 }, // tls weighted out
    )
    expect(result.composite).toBe(10)
  })

  it('rounds to one decimal', () => {
    const result = scoreChecks([r('tls', 'warn'), r('auth', 'pass'), r('reputation', 'pass'), r('reverseDns', 'fail')])
    // Numerator: 0.5*3 + 1*3 + 1*2 + 0*2 = 6.5 ; denom = 10 ; → 6.5
    expect(result.composite).toBe(6.5)
  })

  it('all six checks pass → 10', () => {
    const result = scoreChecks([
      r('tls', 'pass'),
      r('auth', 'pass'),
      r('reputation', 'pass'),
      r('reverseDns', 'pass'),
      r('bounceLoop', 'pass'),
      r('rateLimit', 'pass'),
    ])
    expect(result.composite).toBe(10)
  })

  it('bounceLoop and rateLimit fail proportional to their weight', () => {
    // tls(3)+auth(3)+rep(2)+rdns(2)+bounce(2)+rate(2) = 14 total weight.
    // Pass everything except bounceLoop fail → numerator = 12, → 12/14 ≈ 8.6
    const result = scoreChecks([
      r('tls', 'pass'),
      r('auth', 'pass'),
      r('reputation', 'pass'),
      r('reverseDns', 'pass'),
      r('bounceLoop', 'fail'),
      r('rateLimit', 'pass'),
    ])
    expect(result.composite).toBe(8.6)
  })

  it('default weight for new checks is 2 each', () => {
    expect(DEFAULT_WEIGHTS.bounceLoop).toBe(2)
    expect(DEFAULT_WEIGHTS.rateLimit).toBe(2)
  })
})
