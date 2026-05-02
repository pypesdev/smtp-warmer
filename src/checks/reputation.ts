import { lookupDnsbls, type DnsblZone } from '../dns.js'
import type { CheckResult, DnsResolver } from '../types.js'

export interface ReputationOptions {
  /** Pre-resolved IPs to check; defaults to resolver(host). */
  ips?: readonly string[]
  zones?: readonly DnsblZone[]
}

export async function checkReputation(
  host: string,
  resolver: DnsResolver,
  options: ReputationOptions = {},
): Promise<CheckResult> {
  let ips: string[]
  try {
    ips = options.ips
      ? [...options.ips]
      : await resolver.resolve4(host)
  } catch (err) {
    return {
      id: 'reputation',
      title: 'Sending IP reputation (DNSBL)',
      status: 'fail',
      summary: `Could not resolve ${host}: ${(err as Error).message}`,
    }
  }
  if (ips.length === 0) {
    return {
      id: 'reputation',
      title: 'Sending IP reputation (DNSBL)',
      status: 'warn',
      summary: `${host} returned no A records — cannot check IP reputation.`,
    }
  }

  const details: string[] = []
  let totalRealHits = 0
  let totalLookupErrors = 0
  for (const ip of ips) {
    try {
      const hits = await lookupDnsbls(ip, resolver, options.zones)
      const real = hits.filter((h) => !h.label.endsWith('(lookup error)'))
      const errs = hits.length - real.length
      totalRealHits += real.length
      totalLookupErrors += errs
      if (real.length === 0 && errs === 0) {
        details.push(`${ip}: clean across all checked DNSBLs.`)
      } else {
        for (const hit of real) {
          details.push(`${ip}: listed on ${hit.label} (${hit.zone}) → ${hit.responses.join(', ')}`)
        }
        for (const hit of hits.filter((h) => h.label.endsWith('(lookup error)'))) {
          details.push(`${ip}: ${hit.label.replace(' (lookup error)', '')} lookup failed: ${hit.responses[0]}`)
        }
      }
    } catch (err) {
      totalLookupErrors += 1
      details.push(`${ip}: lookup failed (${(err as Error).message})`)
    }
  }

  if (totalRealHits > 0) {
    return {
      id: 'reputation',
      title: 'Sending IP reputation (DNSBL)',
      status: 'fail',
      summary: `${totalRealHits} DNSBL listing(s) found for ${host}. Delist before sending real mail.`,
      details,
    }
  }
  if (totalLookupErrors > 0) {
    return {
      id: 'reputation',
      title: 'Sending IP reputation (DNSBL)',
      status: 'warn',
      summary: `${totalLookupErrors} DNSBL lookups failed — partial coverage.`,
      details,
    }
  }
  return {
    id: 'reputation',
    title: 'Sending IP reputation (DNSBL)',
    status: 'pass',
    summary: `${ips.length} sending IP(s) clean across ${(options.zones ?? []).length || 4} DNSBLs.`,
    details,
  }
}
