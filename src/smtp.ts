import { Socket } from 'node:net'
import { connect as tlsConnect, type TLSSocket, type PeerCertificate } from 'node:tls'
import * as os from 'node:os'

import type { SmtpResponse, SmtpSession, SmtpTarget, TlsInfo } from './types.js'

const DEFAULT_TIMEOUT = 10_000

class SmtpError extends Error {
  constructor(message: string, readonly code?: number) {
    super(message)
    this.name = 'SmtpError'
  }
}

interface RawConnection {
  socket: Socket | TLSSocket
  read(): Promise<SmtpResponse>
}

/**
 * Connect to the SMTP server, run EHLO + (optional) STARTTLS, and return a
 * session handle ready for further commands. Pure plumbing — no policy.
 */
export async function connectSmtp(target: SmtpTarget): Promise<SmtpSession> {
  const timeoutMs = target.timeoutMs ?? DEFAULT_TIMEOUT
  const ehloName = target.ehloName ?? os.hostname()
  const useImplicitTls = target.implicitTls ?? target.port === 465

  let conn: RawConnection
  let tls: TlsInfo | undefined

  if (useImplicitTls) {
    const tlsResult = await openTls(target, timeoutMs)
    conn = tlsResult.conn
    tls = tlsResult.info
  } else {
    conn = await openPlain(target, timeoutMs)
  }

  const banner = await conn.read()
  if (banner.code !== 220) {
    await endSocket(conn.socket)
    throw new SmtpError(`Unexpected greeting: ${banner.code} ${banner.lines.join(' ')}`)
  }

  let ehlo = await sendCommand(conn, `EHLO ${ehloName}`, timeoutMs)
  if (ehlo.code >= 400) {
    // Fall back to HELO so we still get a session for older servers.
    const helo = await sendCommand(conn, `HELO ${ehloName}`, timeoutMs)
    if (helo.code >= 400) {
      await endSocket(conn.socket)
      throw new SmtpError(`EHLO/HELO rejected: ${helo.code} ${helo.lines.join(' ')}`)
    }
    ehlo = helo
  }

  if (!useImplicitTls && supportsStartTls(ehlo.lines)) {
    const starttls = await sendCommand(conn, 'STARTTLS', timeoutMs)
    if (starttls.code === 220) {
      const upgraded = await upgradeToTls(conn.socket as Socket, target, timeoutMs)
      conn = upgraded.conn
      tls = upgraded.info
      const ehloAfter = await sendCommand(conn, `EHLO ${ehloName}`, timeoutMs)
      if (ehloAfter.code >= 400) {
        await endSocket(conn.socket)
        throw new SmtpError(`EHLO after STARTTLS rejected: ${ehloAfter.code}`)
      }
      ehlo = ehloAfter
    }
  }

  return {
    banner: banner.lines.join('\n'),
    ehloLines: ehlo.lines,
    tls,
    async command(line: string) {
      return sendCommand(conn, line, timeoutMs)
    },
    async writeRaw(data: string) {
      await writeLine(conn.socket, data, timeoutMs)
    },
    async quit() {
      try {
        await sendCommand(conn, 'QUIT', timeoutMs)
      } catch {
        /* ignore */
      }
      await endSocket(conn.socket)
    },
  }
}

function supportsStartTls(ehloLines: readonly string[]): boolean {
  return ehloLines.some((l) => /\bSTARTTLS\b/i.test(l))
}

async function openPlain(target: SmtpTarget, timeoutMs: number): Promise<RawConnection> {
  const socket = new Socket()
  socket.setTimeout(timeoutMs)
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      socket.removeListener('connect', onConnect)
      reject(err)
    }
    const onConnect = () => {
      socket.removeListener('error', onError)
      resolve()
    }
    socket.once('error', onError)
    socket.once('connect', onConnect)
    socket.connect(target.port, target.host)
  })
  return wrapSocket(socket)
}

interface TlsOpened {
  conn: RawConnection
  info: TlsInfo
}

async function openTls(target: SmtpTarget, timeoutMs: number): Promise<TlsOpened> {
  const socket = tlsConnect({
    host: target.host,
    port: target.port,
    servername: target.host,
    rejectUnauthorized: !target.insecureTls,
  })
  socket.setTimeout(timeoutMs)
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      socket.removeListener('secureConnect', onSecure)
      reject(err)
    }
    const onSecure = () => {
      socket.removeListener('error', onError)
      resolve()
    }
    socket.once('error', onError)
    socket.once('secureConnect', onSecure)
  })
  return { conn: wrapSocket(socket), info: extractTlsInfo(socket) }
}

async function upgradeToTls(
  plain: Socket,
  target: SmtpTarget,
  timeoutMs: number,
): Promise<TlsOpened> {
  const socket = tlsConnect({
    socket: plain,
    host: target.host,
    servername: target.host,
    rejectUnauthorized: !target.insecureTls,
  })
  socket.setTimeout(timeoutMs)
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      socket.removeListener('secureConnect', onSecure)
      reject(err)
    }
    const onSecure = () => {
      socket.removeListener('error', onError)
      resolve()
    }
    socket.once('error', onError)
    socket.once('secureConnect', onSecure)
  })
  return { conn: wrapSocket(socket), info: extractTlsInfo(socket) }
}

function extractTlsInfo(socket: TLSSocket): TlsInfo {
  const cipher = socket.getCipher()
  const cert = socket.getPeerCertificate()
  const authError = (socket as TLSSocket & { authorizationError?: Error | string }).authorizationError
  const info: TlsInfo = {
    protocol: socket.getProtocol(),
    cipher: cipher?.name ?? 'unknown',
    authorized: socket.authorized,
  }
  if (authError) {
    info.authorizationError = typeof authError === 'string' ? authError : authError.message
  }
  if (cert && Object.keys(cert).length > 0) {
    populateCertInfo(info, cert)
  }
  return info
}

function populateCertInfo(info: TlsInfo, cert: PeerCertificate): void {
  if (cert.subject) info.certSubject = formatDn(cert.subject)
  if (cert.issuer) info.certIssuer = formatDn(cert.issuer)
  if (cert.valid_to) {
    info.certValidTo = cert.valid_to
    const expiry = Date.parse(cert.valid_to)
    if (!Number.isNaN(expiry)) {
      info.daysUntilExpiry = Math.floor((expiry - Date.now()) / (24 * 60 * 60 * 1000))
    }
  }
  if (cert.valid_from) info.certValidFrom = cert.valid_from
}

function formatDn(dn: object): string {
  return Object.entries(dn)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}=${Array.isArray(v) ? v.join(',') : String(v)}`)
    .join(', ')
}

function wrapSocket(socket: Socket | TLSSocket): RawConnection {
  let buffer = ''
  const queue: Array<(chunk: string) => void> = []
  socket.setEncoding('utf8')
  socket.on('data', (chunk: string) => {
    buffer += chunk
    while (queue.length > 0) {
      const next = queue[0]!
      const consumed = consumeResponse(buffer)
      if (consumed === null) break
      buffer = buffer.slice(consumed.consumed)
      queue.shift()
      next(consumed.raw)
    }
  })
  return {
    socket,
    read() {
      return new Promise<SmtpResponse>((resolve, reject) => {
        const onError = (err: Error) => reject(err)
        const onTimeout = () => reject(new SmtpError('SMTP read timed out'))
        socket.once('error', onError)
        socket.once('timeout', onTimeout)
        const settle = (raw: string) => {
          socket.removeListener('error', onError)
          socket.removeListener('timeout', onTimeout)
          resolve(parseResponse(raw))
        }
        const consumed = consumeResponse(buffer)
        if (consumed) {
          buffer = buffer.slice(consumed.consumed)
          settle(consumed.raw)
          return
        }
        queue.push(settle)
      })
    },
  }
}

interface Consumed {
  raw: string
  consumed: number
}

function consumeResponse(buffer: string): Consumed | null {
  let end = 0
  for (;;) {
    const lineEnd = buffer.indexOf('\r\n', end)
    if (lineEnd === -1) return null
    const line = buffer.slice(end, lineEnd)
    end = lineEnd + 2
    if (line.length < 4) continue
    const sep = line.charAt(3)
    if (sep === ' ') {
      return { raw: buffer.slice(0, end), consumed: end }
    }
    if (sep !== '-') {
      return { raw: buffer.slice(0, end), consumed: end }
    }
  }
}

function parseResponse(raw: string): SmtpResponse {
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
  if (lines.length === 0) return { code: 0, lines: [] }
  const last = lines[lines.length - 1]!
  const code = Number.parseInt(last.slice(0, 3), 10)
  return {
    code: Number.isFinite(code) ? code : 0,
    lines: lines.map((l) => l.slice(4)),
  }
}

async function sendCommand(conn: RawConnection, line: string, timeoutMs: number): Promise<SmtpResponse> {
  await writeLine(conn.socket, `${line}\r\n`, timeoutMs)
  return conn.read()
}

function writeLine(socket: Socket | TLSSocket, data: string, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new SmtpError('SMTP write timed out')), timeoutMs)
    socket.write(data, (err) => {
      clearTimeout(timer)
      if (err) reject(err)
      else resolve()
    })
  })
}

function endSocket(socket: Socket | TLSSocket): Promise<void> {
  return new Promise<void>((resolve) => {
    if (socket.destroyed) return resolve()
    socket.once('close', () => resolve())
    try {
      socket.end()
    } catch {
      socket.destroy()
      resolve()
      return
    }
    setTimeout(() => {
      if (!socket.destroyed) socket.destroy()
      resolve()
    }, 500)
  })
}

export { SmtpError }
