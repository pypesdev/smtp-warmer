import { describe, expect, it, vi } from 'vitest'

import { BadArgs, buildTarget, exitCodeFor, parseArgs, resolveChecks, runCli } from '../src/cli.js'
import type { ScoreReport } from '../src/types.js'

describe('parseArgs', () => {
  it('parses required + optional flags', () => {
    const args = parseArgs([
      'test',
      '--host', 'smtp.example.com',
      '--port', '587',
      '--user', 'me@example.com',
      '--pass', 'app-password',
      '--json',
      '--no-color',
    ])
    expect(args.command).toBe('test')
    expect(args.host).toBe('smtp.example.com')
    expect(args.port).toBe(587)
    expect(args.user).toBe('me@example.com')
    expect(args.pass).toBe('app-password')
    expect(args.json).toBe(true)
    expect(args.color).toBe(false)
  })

  it('rejects invalid port', () => {
    expect(() => parseArgs(['test', '--port', '99999'])).toThrow(BadArgs)
    expect(() => parseArgs(['test', '--port', 'abc'])).toThrow(BadArgs)
  })

  it('--only and --skip parse comma-separated check ids', () => {
    expect(parseArgs(['test', '--only', 'tls,reputation']).only).toEqual(['tls', 'reputation'])
    expect(parseArgs(['test', '--skip', 'auth']).skip).toEqual(['auth'])
  })

  it('rejects unknown check ids', () => {
    expect(() => parseArgs(['test', '--only', 'unknown'])).toThrow(BadArgs)
  })

  it('rejects unknown options', () => {
    expect(() => parseArgs(['test', '--bogus'])).toThrow(BadArgs)
  })
})

describe('resolveChecks', () => {
  it('returns the full set when nothing is filtered', () => {
    expect(resolveChecks(parseArgs(['test']))).toEqual(['tls', 'auth', 'reputation', 'reverseDns'])
  })

  it('--only takes precedence over --skip', () => {
    const args = parseArgs(['test', '--only', 'tls', '--skip', 'tls'])
    expect(resolveChecks(args)).toEqual(['tls'])
  })

  it('honours --skip', () => {
    expect(resolveChecks(parseArgs(['test', '--skip', 'auth,reputation']))).toEqual(['tls', 'reverseDns'])
  })
})

describe('buildTarget', () => {
  it('reads --pass from env when not on the cli', () => {
    const args = parseArgs(['test', '--host', 'smtp.example.com', '--port', '587', '--user', 'me@example.com'])
    const target = buildTarget(args, { SMTP_PASS: 'env-secret' } as NodeJS.ProcessEnv)
    expect(target.pass).toBe('env-secret')
  })

  it('throws BadArgs when host or port missing', () => {
    expect(() => buildTarget(parseArgs(['test']), {} as NodeJS.ProcessEnv)).toThrow(BadArgs)
    expect(() => buildTarget(parseArgs(['test', '--host', 'smtp.example.com']), {} as NodeJS.ProcessEnv)).toThrow(BadArgs)
  })

  it('passes insecureTls flag through', () => {
    const args = parseArgs(['test', '--host', 'h', '--port', '587', '--insecure-tls'])
    expect(buildTarget(args, {} as NodeJS.ProcessEnv).insecureTls).toBe(true)
  })
})

describe('exitCodeFor', () => {
  it('returns 0 for clean composite', () => {
    expect(
      exitCodeFor({
        composite: 9,
        checks: [
          { status: 'pass' },
          { status: 'pass' },
          { status: 'skipped' },
        ],
      }),
    ).toBe(0)
  })

  it('returns 1 on warn or low score', () => {
    expect(exitCodeFor({ composite: 9, checks: [{ status: 'warn' }] })).toBe(1)
    expect(exitCodeFor({ composite: 5, checks: [{ status: 'pass' }] })).toBe(1)
  })

  it('returns 2 on any fail', () => {
    expect(exitCodeFor({ composite: 0, checks: [{ status: 'fail' }, { status: 'pass' }] })).toBe(2)
  })
})

describe('runCli', () => {
  it('prints usage on --help with exit code 0', async () => {
    const stdout = vi.fn()
    const stderr = vi.fn()
    const code = await runCli(['--help'], {
      env: {} as NodeJS.ProcessEnv,
      stdout,
      stderr,
      runChecks: vi.fn(),
    })
    expect(code).toBe(0)
    expect(stdout).toHaveBeenCalled()
    expect(stderr).not.toHaveBeenCalled()
  })

  it('errors with exit 3 on bad args', async () => {
    const stderr = vi.fn()
    const code = await runCli(['test', '--bogus'], {
      env: {} as NodeJS.ProcessEnv,
      stdout: vi.fn(),
      stderr,
      runChecks: vi.fn(),
    })
    expect(code).toBe(3)
    expect(stderr).toHaveBeenCalled()
  })

  it('runs the checks and renders JSON when --json is passed', async () => {
    const stdout = vi.fn()
    const fakeReport: ScoreReport = {
      composite: 8,
      weights: { tls: 3, auth: 3, reputation: 2, reverseDns: 2 },
      checks: [{ id: 'tls', title: 'TLS handshake', status: 'pass', summary: 'ok' }],
    }
    const code = await runCli(
      ['test', '--host', 'smtp.example.com', '--port', '587', '--user', 'me@example.com', '--json', '--only', 'tls'],
      {
        env: {} as NodeJS.ProcessEnv,
        stdout,
        stderr: vi.fn(),
        runChecks: async () => fakeReport,
      },
    )
    expect(code).toBe(0)
    const printed = stdout.mock.calls.map((call) => call[0]).join('')
    expect(JSON.parse(printed.trim())).toEqual(fakeReport)
  })

  it('returns exit 2 when a check fails', async () => {
    const code = await runCli(
      ['test', '--host', 'smtp.example.com', '--port', '587'],
      {
        env: {} as NodeJS.ProcessEnv,
        stdout: vi.fn(),
        stderr: vi.fn(),
        runChecks: async () => ({
          composite: 5,
          weights: { tls: 3, auth: 3, reputation: 2, reverseDns: 2 },
          checks: [{ id: 'tls', title: 'TLS', status: 'fail', summary: 'no tls' }],
        }),
      },
    )
    expect(code).toBe(2)
  })
})
