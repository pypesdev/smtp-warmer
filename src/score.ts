import type { CheckId, CheckResult, CheckStatus, ScoreReport } from './types.js'

export const DEFAULT_WEIGHTS: Record<CheckId, number> = {
  tls: 3,
  auth: 3,
  reputation: 2,
  reverseDns: 2,
  bounceLoop: 2,
  rateLimit: 2,
}

const STATUS_FRACTION: Record<CheckStatus, number | null> = {
  pass: 1,
  warn: 0.5,
  fail: 0,
  skipped: null,
}

/**
 * Composite score 0–10. Skipped checks are removed from both numerator and
 * denominator so partial runs aren't unfairly penalised. If every check is
 * skipped the score is 0.
 */
export function scoreChecks(
  checks: readonly CheckResult[],
  weights: Record<CheckId, number> = DEFAULT_WEIGHTS,
): ScoreReport {
  let num = 0
  let denom = 0
  for (const check of checks) {
    const fraction = STATUS_FRACTION[check.status]
    if (fraction === null) continue
    const weight = weights[check.id] ?? 1
    num += fraction * weight
    denom += weight
  }
  const composite = denom === 0 ? 0 : Math.round((num / denom) * 10 * 10) / 10
  return { composite, weights, checks: [...checks] }
}
