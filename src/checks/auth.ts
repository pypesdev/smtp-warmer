import type { CheckResult, SmtpResponse, SmtpSession, SmtpTarget } from '../types.js'

/**
 * Verifies SMTP credentials and that the server will accept a RCPT TO for the
 * configured user — without actually sending mail. The session is rolled back
 * with RSET before any DATA command is issued.
 *
 * The user-supplied address doubles as the recipient (own-address sandbox), so
 * even if a server quietly accepts our DATA, no third party would receive it.
 */
export async function checkAuth(session: SmtpSession, target: SmtpTarget): Promise<CheckResult> {
  if (!target.user) {
    return {
      id: 'auth',
      title: 'SMTP AUTH + RCPT sandbox',
      status: 'skipped',
      summary: 'No --user provided — skipped auth check.',
    }
  }

  const supportsAuth = session.ehloLines.some((line) => /^AUTH\b/i.test(line))
  if (!supportsAuth) {
    return {
      id: 'auth',
      title: 'SMTP AUTH + RCPT sandbox',
      status: 'fail',
      summary: 'Server EHLO did not advertise AUTH — credentials cannot be used here.',
      details: session.ehloLines,
    }
  }

  if (target.pass !== undefined) {
    const authResult = await tryAuthLogin(session, target.user, target.pass)
    if (authResult.status !== 'pass') return authResult
  }

  const sender = target.fromAddress ?? target.user
  const recipient = target.rcptAddress ?? target.user

  const mailFrom = await session.command(`MAIL FROM:<${sender}>`)
  if (mailFrom.code >= 400) {
    return {
      id: 'auth',
      title: 'SMTP AUTH + RCPT sandbox',
      status: 'fail',
      summary: `Server rejected MAIL FROM:<${sender}>: ${formatResponse(mailFrom)}`,
    }
  }
  const rcpt = await session.command(`RCPT TO:<${recipient}>`)
  await session.command('RSET')

  if (rcpt.code >= 500) {
    return {
      id: 'auth',
      title: 'SMTP AUTH + RCPT sandbox',
      status: 'fail',
      summary: `Server permanently rejected RCPT TO:<${recipient}>: ${formatResponse(rcpt)}`,
      details: ['Authenticated sessions should be allowed to RCPT to their own address. Check the SMTP user permissions.'],
    }
  }
  if (rcpt.code >= 400) {
    return {
      id: 'auth',
      title: 'SMTP AUTH + RCPT sandbox',
      status: 'warn',
      summary: `Server temporarily rejected RCPT TO:<${recipient}>: ${formatResponse(rcpt)}`,
    }
  }

  return {
    id: 'auth',
    title: 'SMTP AUTH + RCPT sandbox',
    status: 'pass',
    summary: target.pass !== undefined
      ? `Auth + RCPT TO:<${recipient}> accepted. Session rolled back; no mail sent.`
      : `RCPT TO:<${recipient}> accepted (no password supplied — skipped AUTH LOGIN).`,
  }
}

async function tryAuthLogin(session: SmtpSession, user: string, pass: string): Promise<CheckResult> {
  const initial = await session.command('AUTH LOGIN')
  if (initial.code !== 334) {
    return {
      id: 'auth',
      title: 'SMTP AUTH + RCPT sandbox',
      status: 'fail',
      summary: `Server refused AUTH LOGIN: ${formatResponse(initial)}`,
    }
  }
  const userResp = await session.command(Buffer.from(user, 'utf8').toString('base64'))
  if (userResp.code !== 334) {
    return {
      id: 'auth',
      title: 'SMTP AUTH + RCPT sandbox',
      status: 'fail',
      summary: `Server refused username step: ${formatResponse(userResp)}`,
    }
  }
  const passResp = await session.command(Buffer.from(pass, 'utf8').toString('base64'))
  if (passResp.code === 235) {
    return {
      id: 'auth',
      title: 'SMTP AUTH + RCPT sandbox',
      status: 'pass',
      summary: 'AUTH LOGIN succeeded.',
    }
  }
  return {
    id: 'auth',
    title: 'SMTP AUTH + RCPT sandbox',
    status: 'fail',
    summary: `AUTH LOGIN failed: ${formatResponse(passResp)}`,
    details: ['Re-check the SMTP user and app password. App passwords often differ from console passwords.'],
  }
}

function formatResponse(resp: SmtpResponse): string {
  return `${resp.code} ${resp.lines.join(' ')}`.trim()
}
