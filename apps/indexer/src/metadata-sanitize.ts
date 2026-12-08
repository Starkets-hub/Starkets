/**
 * Turns a creator's metadata JSON into the stored `TokenMetadata`. Only the five known fields
 * survive; each is validated on its own, and one that fails is dropped without costing the
 * others. Nothing is interpreted: HTML stays text, and links are only parsed and re-serialised.
 */
import type { TokenMetadata } from '@starkets/db';
import { isPublicAddress } from './ip-policy.ts';
import { ipLiteralHost, parseHttpsLink, parseIpfsLink } from './links.ts';

export const MAX_DESCRIPTION_CODE_POINTS = 500;

/** Hosts the `x` and `telegram` links must point at, with or without a `www.` or `mobile.`. */
const SOCIAL_HOSTS = {
  x: ['x.com', 'twitter.com'],
  telegram: ['t.me', 'telegram.me'],
} as const;

// Unpaired UTF-16 halves, which JSON can carry as `\uD800` escapes but no text encoding can.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
// Every C0 and C1 control (Unicode Cc) once line breaks and tabs have been rewritten, plus the
// bidirectional embeddings, overrides and isolates (Cf) that let text display reordered.
const STRIPPED = /[\p{Cc}‪-‮⁦-⁩]/gu;

export function sanitizeMetadata(raw: Readonly<Record<string, unknown>>): TokenMetadata {
  const field = (key: string): string | undefined => {
    const value = Object.hasOwn(raw, key) ? raw[key] : undefined;
    return typeof value === 'string' ? value : undefined;
  };
  const out: TokenMetadata = {};
  const description = mapDefined(field('description'), sanitizeDescription);
  if (description !== undefined) out.description = description;
  const image = mapDefined(field('image'), sanitizeImage);
  if (image !== undefined) out.image = image;
  const website = mapDefined(field('website'), sanitizeWebLink);
  if (website !== undefined) out.website = website;
  const x = mapDefined(field('x'), (v) => sanitizeSocialLink(v, SOCIAL_HOSTS.x));
  if (x !== undefined) out.x = x;
  const telegram = mapDefined(field('telegram'), (v) =>
    sanitizeSocialLink(v, SOCIAL_HOSTS.telegram),
  );
  if (telegram !== undefined) out.telegram = telegram;
  return out;
}

/**
 * Plain text for display: line breaks become `\n` (descriptions are paragraphs), tabs become
 * spaces, other controls and bidi overrides are removed, the ends are trimmed and the result is
 * cut at 500 code points, never inside a surrogate pair. Undefined when nothing is left.
 */
export function sanitizeDescription(value: string): string | undefined {
  const text = value
    .replace(LONE_SURROGATE, '�')
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, ' ')
    .replace(STRIPPED, (c) => (c === '\n' ? c : ''))
    .trim();
  if (text === '') return undefined;
  const codePoints = Array.from(text);
  if (codePoints.length <= MAX_DESCRIPTION_CODE_POINTS) return text;
  return codePoints.slice(0, MAX_DESCRIPTION_CODE_POINTS).join('').trimEnd();
}

/** `ipfs://<cid>[/path]` as given, or a public `https:` URL. */
function sanitizeImage(value: string): string | undefined {
  const ipfs = parseIpfsLink(value);
  if (ipfs !== undefined) return `ipfs://${ipfs.cid}${ipfs.path}`;
  return sanitizeWebLink(value);
}

/**
 * A public `https:` URL. Browsers will follow these, not the indexer, but a link into the
 * visitor's own network (a router page, a loopback service) is never legitimate metadata.
 */
function sanitizeWebLink(value: string): string | undefined {
  const url = parseHttpsLink(value);
  if (url === undefined) return undefined;
  const literal = ipLiteralHost(url);
  if (literal !== undefined && !isPublicAddress(literal)) return undefined;
  return url.href;
}

/** An `https:` link on the platform the field is named after, so the icon cannot mislead. */
function sanitizeSocialLink(value: string, hosts: readonly string[]): string | undefined {
  const url = parseHttpsLink(value);
  if (url === undefined) return undefined;
  const host = url.hostname.replace(/^(?:www|mobile)\./, '');
  return hosts.includes(host) ? url.href : undefined;
}

function mapDefined<T, U>(value: T | undefined, f: (v: T) => U | undefined): U | undefined {
  return value === undefined ? undefined : f(value);
}
