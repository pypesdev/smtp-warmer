export type CheckId =
  | 'tls'
  | 'auth'
  | 'reputation'
  | 'reverseDns'
  | 'bounceLoop'
  | 'rateLimit'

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

export interface ImapTarget {
  host: string
  port: number
  user: string
  pass: string
  /** Disable TLS server-cert verification (dev only). */
  insecureTls?: boolean
  /** Per-command timeout, ms. */
  timeoutMs?: number
  /** Mailbox to SELECT. Defaults to "INBOX". */
  mailbox?: string
}

export interface LiveOptions {
  /** Recipient for bounceLoop + rateLimit envelopes. Must be the operator's own inbox. */
  bounceRecipient?: string
  /** Number of envelopes for the rate-limit test. Default 5, hard cap 20. */
  rateCount?: number
  /** IMAP target used by the bounceLoop check to verify the delivered Return-Path. */
  imap?: ImapTarget
  /** How long to poll IMAP for the bounce envelope before giving up, ms. */
  bouncePollMs?: number
}

export interface RunOptions {
  target: SmtpTarget
  /** Subset of checks to run. Defaults to OFFLINE_CHECKS, or ALL_CHECKS when `live` is true. */
  checks?: CheckId[]
  /** Opt in to mail-sending checks (bounceLoop, rateLimit). */
  live?: boolean
  liveOptions?: LiveOptions
  dnsResolver?: DnsResolver
  smtpClient?: SmtpClientFactory
  imapClient?: ImapClientFactory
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
  /** Write raw bytes (no CRLF appended). Used for streaming a DATA payload. */
  writeRaw?(data: string): Promise<void>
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

export interface ImapSession {
  /** Select a mailbox (default INBOX). */
  selectMailbox(mailbox: string): Promise<void>
  /** UID SEARCH HEADER <field> <value>. Returns matching UIDs. */
  searchHeader(field: string, value: string): Promise<number[]>
  /** UID FETCH <uid> BODY.PEEK[HEADER.FIELDS (...)]. Returns the raw header block. */
  fetchHeaders(uid: number, fields: readonly string[]): Promise<string>
  logout(): Promise<void>
}

export type ImapClientFactory = (target: ImapTarget) => Promise<ImapSession>
