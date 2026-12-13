/**
 * Which IP addresses the indexer may connect to when it fetches creator-supplied URLs, and a
 * metadata link may name as its host: public unicast only. IPv4 is denied by range; IPv6 is
 * allowed only inside global unicast (2000::/3), which by construction excludes loopback,
 * unspecified, IPv4-mapped and -compatible, NAT64, link-local, unique-local and multicast, and
 * then denied by range inside it.
 *
 * Ranges follow the IANA IPv4 and IPv6 Special-Purpose Address Registries: every entry is
 * denied, the anycast services (AS112, AMT) included, since none of them serves metadata. The
 * IPv6 entries outside 2000::/3 (NAT64, discard-only, SRv6 SIDs and the like) are refused by the
 * global unicast check. Node's `BlockList` does the prefix matching, so this module only states
 * policy.
 */
import { BlockList, isIP } from 'node:net';

const DENIED_V4: readonly (readonly [string, number])[] = [
  ['0.0.0.0', 8], // "this network", including the unspecified address
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // shared address space (CGNAT)
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, including cloud metadata services
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // documentation (TEST-NET-1)
  ['192.31.196.0', 24], // AS112-v4 (DNS sink)
  ['192.52.193.0', 24], // AMT relay anycast
  ['192.88.99.0', 24], // 6to4 relay anycast
  ['192.168.0.0', 16], // private
  ['192.175.48.0', 24], // AS112 direct delegation (DNS sink)
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation (TEST-NET-2)
  ['203.0.113.0', 24], // documentation (TEST-NET-3)
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, including broadcast
];

const DENIED_V6_IN_GLOBAL: readonly (readonly [string, number])[] = [
  // IETF protocol assignments: Teredo, benchmarking, AMT, AS112-v6, ORCHID, drone remote ID
  ['2001::', 23],
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4, which embeds an arbitrary IPv4 address
  ['2620:4f:8000::', 48], // AS112 direct delegation (DNS sink)
  ['3fff::', 20], // documentation
];

const deniedV4 = new BlockList();
for (const [net, prefix] of DENIED_V4) deniedV4.addSubnet(net, prefix, 'ipv4');

const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

const deniedV6 = new BlockList();
for (const [net, prefix] of DENIED_V6_IN_GLOBAL) deniedV6.addSubnet(net, prefix, 'ipv6');

/** True only for an IP literal (no brackets, no zone) that is public unicast. */
export function isPublicAddress(address: string): boolean {
  // A zone index names a local interface; no public destination has one.
  if (address.includes('%')) return false;
  switch (isIP(address)) {
    case 4:
      return !deniedV4.check(address, 'ipv4');
    case 6:
      return globalV6.check(address, 'ipv6') && !deniedV6.check(address, 'ipv6');
    default:
      return false;
  }
}
