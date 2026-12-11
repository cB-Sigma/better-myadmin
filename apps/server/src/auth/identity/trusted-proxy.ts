import { ipMaskTest } from '../ip-allow-deny.ts'
import type { IdentifyContext } from './types.ts'

/**
 * Header sources believe a header only from the reverse proxy that sets it. The list is mandatory
 * and holds addresses, CIDR ranges (10.0.0.0/8, fd00::/8) or phpMyAdmin's range form (10.0.0.[1-9]).
 */
export function trustedPeers(source: string, list: readonly string[]): (ctx: IdentifyContext) => boolean {
  const ranges = list.map((r) => r.trim()).filter((r) => r !== '')
  if (ranges.length === 0) {
    throw new Error(
      `${source}: trustedProxies is empty. A header says who the user is only when it can only come from the reverse proxy: list its addresses.`,
    )
  }
  return (ctx) => {
    // the address of the connection itself: `clientIp` is what forwarding headers name, a value
    // the client can choose, so a connection whose peer is not known is no trusted proxy
    const peer = (ctx.peerIp ?? '').replace(/^::ffff:/, '')
    if (peer === '') return false
    return ranges.some((range) => {
      // an address of the other family never matches (ipMaskTest would compare unlike forms)
      if (range.includes(':') !== peer.includes(':')) return false
      try {
        return ipMaskTest(range, peer)
      } catch {
        return false
      }
    })
  }
}
