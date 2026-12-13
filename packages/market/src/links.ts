/**
 * Parsing of the creator-supplied links in token metadata: the metadata URI itself and the links
 * inside it. Every URL goes through the WHATWG parser, so what is checked is exactly what a
 * client or the fetcher would act on. The indexer reads metadata and the API pins it with these
 * same rules, so a link the API accepts is never one the indexer drops.
 */
import { isIP } from 'node:net';
import { isPublicAddress } from './ip-policy.ts';

/** Longest link accepted, both as given and once serialised. */
export const MAX_LINK_LENGTH = 2048;

/**
 * `ipfs://<cid>[/path]`. A CID is alphanumeric in every multibase the gateways serve. Path
 * segments are unreserved characters or percent escapes, so nothing in them can end the path.
 */
const IPFS_LINK = /^ipfs:\/\/([A-Za-z0-9]{1,128})((?:\/(?:[A-Za-z0-9._~-]|%[0-9A-Fa-f]{2})*)*)$/;
// The URL parser treats `%2e` as a dot, so an escaped `..` would still climb out of the CID.
const DOT_SEGMENT = /^(?:\.|%2e){1,2}$/i;
// Escaped separators and NUL: a gateway or proxy that decodes them before routing would see
// different segments (`..%2F..%2Fipns` becomes `../../ipns`) than were checked here.
const ESCAPED_SEPARATOR = /%(?:2f|5c|00)/i;

export interface IpfsLink {
  cid: string;
  /** Empty, or `/`-prefixed. */
  path: string;
}

/** An `ipfs://` link, or undefined if `value` is not one the gateway rewrite can keep confined. */
export function parseIpfsLink(value: string): IpfsLink | undefined {
  if (value.length > MAX_LINK_LENGTH) return undefined;
  const m = IPFS_LINK.exec(value);
  if (m === null) return undefined;
  const [, cid = '', path = ''] = m;
  if (ESCAPED_SEPARATOR.test(path)) return undefined;
  if (path.split('/').some((segment) => DOT_SEGMENT.test(segment))) return undefined;
  return { cid, path };
}

/**
 * An absolute `https:` URL without credentials, at most `MAX_LINK_LENGTH` long before and after
 * serialisation, or undefined.
 */
export function parseHttpsLink(value: string): URL | undefined {
  if (value.length > MAX_LINK_LENGTH || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return undefined;
  if (url.href.length > MAX_LINK_LENGTH) return undefined;
  return url;
}

/** The host as a bare IP address if it is an IP literal (`[::1]` becomes `::1`). */
export function ipLiteralHost(url: URL): string | undefined {
  const host = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
  return isIP(host) === 0 ? undefined : host;
}

/**
 * A public `https:` URL, serialised. Browsers will follow these, not the indexer, but a link
 * into the visitor's own network (a router page, a loopback service) is never legitimate
 * metadata.
 */
export function publicWebLink(value: string): string | undefined {
  const url = parseHttpsLink(value);
  if (url === undefined) return undefined;
  const literal = ipLiteralHost(url);
  if (literal !== undefined && !isPublicAddress(literal)) return undefined;
  return url.href;
}

/** Hosts the `x` and `telegram` links must point at, with or without a `www.` or `mobile.`. */
export const SOCIAL_HOSTS = {
  x: ['x.com', 'twitter.com'],
  telegram: ['t.me', 'telegram.me'],
} as const;

export type SocialPlatform = keyof typeof SOCIAL_HOSTS;

/**
 * An `https:` link on the platform the field is named after, serialised, so the icon cannot
 * mislead.
 */
export function socialLink(value: string, platform: SocialPlatform): string | undefined {
  const url = parseHttpsLink(value);
  if (url === undefined) return undefined;
  const host = url.hostname.replace(/^(?:www|mobile)\./, '');
  return (SOCIAL_HOSTS[platform] as readonly string[]).includes(host) ? url.href : undefined;
}
