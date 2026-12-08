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
// Controls (Unicode Cc) once line breaks and tabs have been rewritten, and format characters
// (Cf): bidi overrides and isolates that let text display reordered, zero-width spaces and
// joiners that hide inside look-alike text, soft hyphens, BOMs and tags. The zero-width joiner
// survives because emoji sequences need it. U+2028 and U+2029 are separators (Zl, Zp), not Cf.
const STRIPPED = /[\p{Cc}\p{Cf}]/gu;
const KEPT = new Set(['\n', String.fromCodePoint(0x200d)]);
// Three or more line breaks, counting lines of only spaces as empty.
const BLANK_LINES = /\n(?: *\n){2,}/g;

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
 * Plain text for display: line breaks become `\n` (descriptions are paragraphs) and runs of
 * empty lines shrink to one, tabs become spaces, other controls and format characters are
 * removed, the ends are trimmed and the result is cut at 500 code points, never inside a
 * surrogate pair. Undefined when nothing is left.
 */
export function sanitizeDescription(value: string): string | undefined {
  const text = value
    .replace(LONE_SURROGATE, '\uFFFD')
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, ' ')
    .replace(STRIPPED, (c) => (KEPT.has(c) ? c : ''))
    .replace(BLANK_LINES, '\n\n')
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
