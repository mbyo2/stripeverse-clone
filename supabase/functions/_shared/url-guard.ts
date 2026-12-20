/**
 * Validate an outbound URL for webhook delivery (SSRF guard).
 * Blocks non-HTTPS, credentials-in-URL, loopback, private,
 * link-local, CGNAT, multicast/reserved and dangerous hostnames,
 * including integer/hex/octal IPv4 spellings (2130706433, 0x7f000001,
 * 0177.0.0.1) that URL parsers in some runtimes resolve to loopback.
 * Callers must ALSO fetch with redirect: "manual" — a public URL
 * that 30x-redirects to a private address must never be followed.
 */
export function assertSafeWebhookUrl(raw: string): URL {
  let u: URL
  try { u = new URL(raw) } catch { throw new Error('Invalid webhook URL') }
  if (u.protocol !== 'https:') throw new Error('Webhook URL must use HTTPS')
  if (u.username || u.password) throw new Error('Webhook URL host not allowed')
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === '::' ||
    host === '::1' ||
    /^fe[89ab][0-9a-f]:/i.test(host) ||   // IPv6 link-local fe80::/10
    /^f[cd][0-9a-f]{2}:/i.test(host) ||   // IPv6 unique-local fc00::/7
    /^ff[0-9a-f]{2}:/i.test(host) ||      // IPv6 multicast
    /^::ffff:(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/i.test(host)
  ) throw new Error('Webhook URL host not allowed')
  const ipv4 = parseIpv4(host)
  if (ipv4) {
    const [a, b] = ipv4
    if (
      a === 0 || a === 10 || a === 127 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||          // link-local / cloud metadata
      (a === 100 && b >= 64 && b <= 127) || // CGNAT 100.64.0.0/10
      (a === 192 && b === 0) ||            // 192.0.0.0/24 + TEST-NET-1 via 192.0.2 handled below
      (a === 198 && (b === 18 || b === 19)) || // benchmarking
      a >= 224                              // multicast + reserved
    ) throw new Error('Webhook URL host not allowed')
  }
  return u
}

/** Parse dotted-decimal, octal/hex parts, or a single integer IPv4. */
function parseIpv4(host: string): [number, number, number, number] | null {
  const part = (s: string): number | null => {
    if (/^0x[0-9a-f]+$/i.test(s)) return parseInt(s, 16)
    if (/^0[0-7]+$/.test(s)) return parseInt(s, 8)
    if (/^\d+$/.test(s)) return parseInt(s, 10)
    return null
  }
  if (!host.includes('.')) {
    const n = part(host)
    if (n === null || n > 0xffffffff) return null
    return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]
  }
  const parts = host.split('.')
  if (parts.length !== 4) return null
  const nums = parts.map(part)
  if (nums.some((n) => n === null || (n as number) > 255)) return null
  return nums as [number, number, number, number]
}
