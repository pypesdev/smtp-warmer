import { connect as tlsConnect, type TLSSocket } from 'node:tls'

import type { ImapSession, ImapTarget } from './types.js'

const DEFAULT_TIMEOUT = 10_000

class ImapError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ImapError'
  }
}

/**
 * Minimal IMAP client over implicit TLS (port 993). Supports just the verbs
 * the bounceLoop check needs: LOGIN, SELECT, UID SEARCH HEADER, UID FETCH
 * BODY.PEEK[HEADER.FIELDS (...)], LOGOUT.
 *
 * Hand-rolled to keep the package zero-dep. Not a general-purpose client.
 */
export async function connectImap(target: ImapTarget): Promise<ImapSession> {
  const timeoutMs = target.timeoutMs ?? DEFAULT_TIMEOUT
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

  const reader = wrapImapSocket(socket, timeoutMs)
  await reader.untilUntagged('OK') // greeting

  let counter = 0
  const nextTag = () => `A${(++counter).toString().padStart(4, '0')}`

  async function send(line: string): Promise<{ tag: string; lines: ImapLine[] }> {
    const tag = nextTag()
    await reader.write(`${tag} ${line}\r\n`)
    const lines = await reader.untilTagged(tag)
    return { tag, lines }
  }

  // LOGIN
  const loginResult = await send(`LOGIN ${imapQuote(target.user)} ${imapQuote(target.pass)}`)
  if (!isOkTag(loginResult.tag, loginResult.lines)) {
    socket.destroy()
    throw new ImapError(`LOGIN failed: ${renderLines(loginResult.lines)}`)
  }

  return {
    async selectMailbox(mailbox: string) {
      const r = await send(`SELECT ${imapQuote(mailbox)}`)
      if (!isOkTag(r.tag, r.lines)) {
        throw new ImapError(`SELECT ${mailbox} failed: ${renderLines(r.lines)}`)
      }
    },
    async searchHeader(field: string, value: string) {
      const r = await send(`UID SEARCH HEADER ${imapQuote(field)} ${imapQuote(value)}`)
      if (!isOkTag(r.tag, r.lines)) {
        throw new ImapError(`UID SEARCH failed: ${renderLines(r.lines)}`)
      }
      const uids: number[] = []
      for (const line of r.lines) {
        if (line.kind !== 'text') continue
        const m = line.text.match(/^\* SEARCH\s*(.*)$/)
        if (!m || m[1] === undefined) continue
        for (const part of m[1].trim().split(/\s+/)) {
          const n = Number.parseInt(part, 10)
          if (Number.isInteger(n) && n > 0) uids.push(n)
        }
      }
      return uids
    },
    async fetchHeaders(uid: number, fields: readonly string[]) {
      const fieldList = fields.map((f) => f.toUpperCase()).join(' ')
      const r = await send(`UID FETCH ${uid} BODY.PEEK[HEADER.FIELDS (${fieldList})]`)
      if (!isOkTag(r.tag, r.lines)) {
        throw new ImapError(`UID FETCH failed: ${renderLines(r.lines)}`)
      }
      // Find the first literal that follows a `* N FETCH` line — that's our
      // header block.
      let inFetch = false
      for (const line of r.lines) {
        if (line.kind === 'text' && /^\* \d+ FETCH /.test(line.text)) {
          inFetch = true
          continue
        }
        if (inFetch && line.kind === 'literal') return line.payload
      }
      // Fallback: server may inline the headers as a quoted string instead of
      // a literal. We don't try to parse that here — return empty.
      return ''
    },
    async logout() {
      try {
        await send('LOGOUT')
      } catch {
        /* ignore */
      }
      try {
        socket.end()
      } catch {
        /* ignore */
      }
      socket.destroy()
    },
  }
}

function isOkTag(tag: string, lines: readonly ImapLine[]): boolean {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    if (line.kind === 'text' && line.text.startsWith(`${tag} `)) {
      return /^\S+ OK\b/i.test(line.text)
    }
  }
  return false
}

function renderLines(lines: readonly ImapLine[]): string {
  return lines.map((l) => (l.kind === 'text' ? l.text : `<${l.payload.length} bytes>`)).join(' | ')
}

function imapQuote(s: string): string {
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

type ImapLine = { kind: 'text'; text: string } | { kind: 'literal'; payload: string }

interface ImapReader {
  write(data: string): Promise<void>
  untilUntagged(token: string): Promise<ImapLine[]>
  untilTagged(tag: string): Promise<ImapLine[]>
}

/**
 * Tokenises the raw IMAP byte stream into logical lines. Handles literal
 * `{N}` blocks by reading exactly N bytes after the `\r\n` and emitting them
 * as a separate line of kind `'literal'`.
 */
function wrapImapSocket(socket: TLSSocket, timeoutMs: number): ImapReader {
  let buffer = ''
  const queue: ImapLine[] = []
  let waiter: ((err?: Error) => void) | null = null

  socket.setEncoding('utf8')
  socket.on('data', (chunk: string) => {
    buffer += chunk
    drain()
    notify()
  })
  socket.on('error', (err) => failWaiter(err))
  socket.on('timeout', () => failWaiter(new ImapError('IMAP read timed out')))

  function drain(): void {
    while (buffer.length > 0) {
      const eol = buffer.indexOf('\r\n')
      if (eol === -1) return
      const line = buffer.slice(0, eol)
      const literalMatch = line.match(/\{(\d+)\}$/)
      if (literalMatch) {
        const n = Number.parseInt(literalMatch[1]!, 10)
        const after = eol + 2
        if (buffer.length - after < n) return // wait for more bytes
        const headerLine = line.slice(0, line.length - literalMatch[0].length)
        const payload = buffer.slice(after, after + n)
        buffer = buffer.slice(after + n)
        if (headerLine.length > 0) queue.push({ kind: 'text', text: headerLine })
        queue.push({ kind: 'literal', payload })
      } else {
        buffer = buffer.slice(eol + 2)
        queue.push({ kind: 'text', text: line })
      }
    }
  }

  function notify(): void {
    if (waiter) {
      const w = waiter
      waiter = null
      w()
    }
  }

  function failWaiter(err: Error): void {
    if (waiter) {
      const w = waiter
      waiter = null
      w(err)
    }
  }

  function waitForData(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new ImapError('IMAP read timed out')), timeoutMs)
      waiter = (err) => {
        clearTimeout(timer)
        if (err) reject(err)
        else resolve()
      }
    })
  }

  return {
    write(data) {
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new ImapError('IMAP write timed out')), timeoutMs)
        socket.write(data, (err) => {
          clearTimeout(timer)
          if (err) reject(err)
          else resolve()
        })
      })
    },
    async untilUntagged(token) {
      const collected: ImapLine[] = []
      while (true) {
        if (queue.length > 0) {
          const line = queue.shift()!
          collected.push(line)
          if (line.kind === 'text' && line.text.startsWith(`* ${token}`)) return collected
        } else {
          await waitForData()
        }
      }
    },
    async untilTagged(tag) {
      const collected: ImapLine[] = []
      while (true) {
        if (queue.length > 0) {
          const line = queue.shift()!
          collected.push(line)
          if (line.kind === 'text' && line.text.startsWith(`${tag} `)) return collected
        } else {
          await waitForData()
        }
      }
    },
  }
}

export { ImapError }
