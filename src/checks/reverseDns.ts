import type { CheckResult, DnsResolver } from '../types.js'

/**
 * Verifies that the SMTP host's IP has a PTR record AND that the PTR resolves
 * forward back to the same IP (forward-confirmed reverse DNS, "FCrDNS").
 * This is required by every major mailbox provider.
 */
export async function checkReverseDns(host: string, resolver: DnsResolver): Promise<CheckResult> {
  let ips: string[]
  try {
    ips = await resolver.resolve4(host)
  } catch (err) {
    return {
      id: 'reverseDns',
      title: 'Reverse DNS / PTR alignment',
      status: 'fail',
      summary: `Could not resolve A records for ${host}: ${(err as Error).message}`,
    }
  }
  if (ips.length === 0) {
    return {
      id: 'reverseDns',
      title: 'Reverse DNS / PTR alignment',
      status: 'fail',
      summary: `${host} returned no A records.`,
    }
  }

  const details: string[] = []
  let failures = 0
  let warnings = 0

  for (const ip of ips) {
    let ptrs: string[]
    try {
      ptrs = await resolver.reverse(ip)
    } catch (err) {
      failures += 1
      details.push(`${ip}: no PTR record (${(err as Error).message})`)
      continue
    }
    if (ptrs.length === 0) {
      failures += 1
      details.push(`${ip}: PTR lookup returned empty.`)
      continue
    }
    let aligned = false
    const alignmentNotes: string[] = []
    for (const ptr of ptrs) {
      try {
        const forward = await resolver.resolve4(ptr)
        if (forward.includes(ip)) {
          aligned = true
          alignmentNotes.push(`${ptr} → ${ip} ✓`)
          break
        }
        alignmentNotes.push(`${ptr} → ${forward.join(',') || '(none)'} ✗`)
      } catch (err) {
        alignmentNotes.push(`${ptr} did not forward-resolve (${(err as Error).message})`)
      }
    }
    if (aligned) {
      details.push(`${ip}: ${alignmentNotes[0]}`)
    } else {
      warnings += 1
      details.push(`${ip}: PTR records present but none forward-confirm. ${alignmentNotes.join('; ')}`)
    }
  }

  if (failures > 0) {
    return {
      id: 'reverseDns',
      title: 'Reverse DNS / PTR alignment',
      status: 'fail',
      summary: `${failures} of ${ips.length} sending IP(s) have no PTR. Mailbox providers reject mail without rDNS.`,
      details,
    }
  }
  if (warnings > 0) {
    return {
      id: 'reverseDns',
      title: 'Reverse DNS / PTR alignment',
      status: 'warn',
      summary: `${warnings} of ${ips.length} sending IP(s) have PTR but it doesn't forward-confirm.`,
      details,
    }
  }
  return {
    id: 'reverseDns',
    title: 'Reverse DNS / PTR alignment',
    status: 'pass',
    summary: `Forward-confirmed reverse DNS for all ${ips.length} sending IP(s).`,
    details,
  }
}
