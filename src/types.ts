export type CheckId =
  | 'tls'
  | 'auth'
  | 'reputation'
  | 'reverseDns'

export type CheckStatus = 'pass' | 'warn' | 'fail' | 'skipped'

export interface CheckResult {
  id: CheckId
  title: string
  status: CheckStatus
  summary: string
  details?: string[]
  error?: string
}

export interface ScoreReport {
  composite: number
  weights: Record<CheckId, number>
  checks: CheckResult[]
}

export interface SmtpTarget {
  host: string
  port: number
  user?: string
  pass?: string
  /** Override the local hostname sent in EHLO/HELO. Defaults to os.hostname(). */
  ehloName?: string
  /** Use implicit TLS (port 465) instead of STARTTLS. Auto-inferred for port 465. */
  implicitTls?: boolean
  /** Optional sender override for the RCPT sandbox check. Defaults to `user`. */
  fromAddress?: string
  /** Recipient used by the auth/RCPT sandbox. Defaults to `user` (own address). */
  rcptAddress?: string
  /** Disable TLS server-cert verification (dev only). */
  insecureTls?: boolean
  /** Connection timeout per check, ms. */
  timeoutMs?: number
}

export interface RunOptions {
  target: SmtpTarget
  /** Subset of checks to run. Defaults to all v0.1 checks. */
  checks?: CheckId[]
  dnsResolver?: DnsResolver
  smtpClient?: SmtpClientFactory
}

export interface DnsResolver {
  resolveTxt(name: string): Promise<string[][]>
  resolve4(name: string): Promise<string[]>
  reverse(ip: string): Promise<string[]>
}

export interface SmtpSession {
  banner: string
  ehloLines: string[]
  /** Negotiated TLS info, if STARTTLS or implicit TLS was used. */
  tls?: TlsInfo
  /** Send a raw SMTP command and read the multi-line response. */
  command(line: string): Promise<SmtpResponse>
  quit(): Promise<void>
}

export interface SmtpResponse {
  code: number
  lines: string[]
}

export interface TlsInfo {
  protocol: string | null
  cipher: string
  authorized: boolean
  authorizationError?: string
  certSubject?: string
  certIssuer?: string
  certValidTo?: string
  certValidFrom?: string
  /** Days until cert expires (negative if expired). */
  daysUntilExpiry?: number
}

export type SmtpClientFactory = (target: SmtpTarget) => Promise<SmtpSession>
