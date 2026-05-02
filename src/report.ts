import type { CheckResult, CheckStatus, ScoreReport } from './types.js'

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
}

const STATUS_LABEL: Record<CheckStatus, string> = {
  pass: 'PASS',
  warn: 'WARN',
  fail: 'FAIL',
  skipped: 'SKIP',
}

export interface RenderOptions {
  color?: boolean
  showDetails?: boolean
}

export function renderReport(report: ScoreReport, options: RenderOptions = {}): string {
  const color = options.color ?? true
  const details = options.showDetails ?? true
  const lines: string[] = []

  const titleHeader = padRight('Check', longestTitle(report.checks))
  const headerRow = `${padRight('Status', 6)}  ${titleHeader}  Summary`
  lines.push(c(color, ANSI.bold, headerRow))
  lines.push(c(color, ANSI.dim, '-'.repeat(headerRow.length)))

  for (const check of report.checks) {
    const status = padRight(STATUS_LABEL[check.status], 6)
    const title = padRight(check.title, longestTitle(report.checks))
    const colored = c(color, statusColor(check.status), status)
    lines.push(`${colored}  ${title}  ${check.summary}`)
    if (details && check.details && check.details.length > 0) {
      for (const line of check.details) {
        lines.push(`${' '.repeat(8 + longestTitle(report.checks))}${c(color, ANSI.dim, '· ' + line)}`)
      }
    }
    if (check.error) {
      lines.push(`${' '.repeat(8 + longestTitle(report.checks))}${c(color, ANSI.red, '· error: ' + check.error)}`)
    }
  }

  lines.push('')
  lines.push(
    `${c(color, ANSI.bold, 'Composite score')}: ${c(color, scoreColor(report.composite), report.composite.toFixed(1))} / 10`,
  )
  return lines.join('\n')
}

export function renderJson(report: ScoreReport): string {
  return JSON.stringify(report, null, 2)
}

function longestTitle(checks: readonly CheckResult[]): number {
  return Math.max(8, ...checks.map((c) => c.title.length))
}

function padRight(text: string, width: number): string {
  return text.length >= width ? text : text + ' '.repeat(width - text.length)
}

function c(enabled: boolean, code: string, text: string): string {
  if (!enabled) return text
  return `${code}${text}${ANSI.reset}`
}

function statusColor(status: CheckStatus): string {
  switch (status) {
    case 'pass':
      return ANSI.green
    case 'warn':
      return ANSI.yellow
    case 'fail':
      return ANSI.red
    case 'skipped':
      return ANSI.dim
  }
}

function scoreColor(score: number): string {
  if (score >= 8) return ANSI.green
  if (score >= 5) return ANSI.yellow
  return ANSI.red
}
