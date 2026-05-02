import { promises as dns } from 'node:dns'

import type { DnsResolver } from './types.js'

export const defaultDnsResolver: DnsResolver = {
  resolveTxt: (name) => dns.resolveTxt(name),
  resolve4: (name) => dns.resolve4(name),
  reverse: (ip) => dns.reverse(ip),
}

/**
 * DNSBLs queried for the sending IP. All free, DNS-only, no API key required.
 *
 * Format: reverse the dotted-quad IP and prepend it to the zone. A successful
 * A record (typically 127.0.0.x) means the IP is listed.
 */
export const DEFAULT_DNSBLS: readonly DnsblZone[] = [
  { zone: 'zen.spamhaus.org', label: 'Spamhaus ZEN' },
  { zone: 'b.barracudacentral.org', label: 'Barracuda' },
  { zone: 'bl.spamcop.net', label: 'SpamCop' },
  { zone: 'dnsbl-1.uceprotect.net', label: 'UCEPROTECT-1' },
]

export interface DnsblZone {
  zone: string
  label: string
}

export interface DnsblHit {
  label: string
  zone: string
  /** A record returned by the zone — usually 127.0.0.x with a status meaning. */
  responses: string[]
}

/**
 * Reverse `1.2.3.4` → `4.3.2.1` and prepend it to a DNSBL zone.
 * IPv6 is intentionally unsupported in v0.1 (most DNSBLs are IPv4-only).
 */
export function dnsblQueryName(ip: string, zone: string): string {
  const parts = ip.split('.').filter((p) => p.length > 0)
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p))) {
    throw new Error(`dnsblQueryName: not a dotted-quad IPv4: ${ip}`)
  }
  return `${parts.reverse().join('.')}.${zone}`
}

export async function lookupDnsbls(
  ip: string,
  resolver: DnsResolver,
  zones: readonly DnsblZone[] = DEFAULT_DNSBLS,
): Promise<DnsblHit[]> {
  const hits: DnsblHit[] = []
  await Promise.all(
    zones.map(async ({ zone, label }) => {
      try {
        const responses = await resolver.resolve4(dnsblQueryName(ip, zone))
        if (responses.length > 0) hits.push({ label, zone, responses })
      } catch (err) {
        // ENOTFOUND / NXDOMAIN means "not listed" — treat as success.
        if (!isNotFound(err)) {
          // For other errors (timeout, server fail), surface them as a
          // synthetic hit so the report can warn about partial coverage.
          hits.push({
            label: `${label} (lookup error)`,
            zone,
            responses: [String((err as Error).message ?? err)],
          })
        }
      }
    }),
  )
  return hits
}

function isNotFound(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const code = (err as { code?: string }).code
  return code === 'ENOTFOUND' || code === 'ENODATA'
}
