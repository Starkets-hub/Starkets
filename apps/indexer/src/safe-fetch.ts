/**
 * Fetches a token's metadata JSON from its creator-supplied URI. The URI is attacker-controlled,
 * so every hop is checked before anything connects:
 *
 * - Only `https:` on the default port, or `ipfs://` rewritten onto the configured gateway.
 * - The host must be a name with at least one dot. IP literals are refused outright, public or
 *   not, in any spelling (the WHATWG parser has already turned decimal, octal and hex hosts into
 *   dotted quads, so they are recognised too): metadata has no reason to live on a bare address.
 * - The name is resolved here, with a signal that cancels the query, and every address it
 *   resolves to must be public unicast (see `ip-policy.ts`).
 * - The transport (`PinnedFetch`) is handed the validated address and must connect to it, not
 *   resolve the name again: there is no second lookup for DNS rebinding to race.
 * - Redirects are followed by hand, at most two, each hop checked like the first.
 * - Requests carry one `accept` header: no cookies, no credentials, no compression (so the size
 *   cap counts the bytes that are parsed).
 * - One timeout covers DNS, every hop and the body. The body is read as a stream and abandoned
 *   as soon as it passes the cap, whatever `Content-Length` claimed.
 */
import { isPublicAddress } from './ip-policy.ts';
import { ipLiteralHost, parseHttpsLink, parseIpfsLink } from './links.ts';

export const METADATA_LIMITS = {
  timeoutMs: 5_000,
  maxBytes: 64 * 1024,
  maxRedirects: 2,
} as const;

const DEFAULT_IPFS_GATEWAY = 'https://ipfs.io/ipfs/';
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const REQUEST_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  accept: 'application/json',
});

export type MetadataFailure =
  | 'unsupported_uri'
  | 'blocked_address'
  | 'dns'
  | 'timeout'
  | 'http_status'
  | 'too_many_redirects'
  | 'too_large'
  | 'not_json'
  | 'not_object'
  | 'network';

export class MetadataFetchError extends Error {
  readonly reason: MetadataFailure;

  constructor(reason: MetadataFailure, message: string) {
    super(message);
    this.name = 'MetadataFetchError';
    this.reason = reason;
  }

  /** True when retrying cannot help: the URI itself is unacceptable. */
  get permanent(): boolean {
    return this.reason === 'unsupported_uri';
  }
}

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

/**
 * Resolves a host name to its addresses. Must stop, and release whatever it holds, when
 * `signal` aborts: the fetch's deadline is passed in so an abandoned query costs nothing.
 */
export type ResolveHost = (
  hostname: string,
  signal: AbortSignal,
) => Promise<readonly ResolvedAddress[]>;

export interface PinnedRequest {
  /** The validated address the connection must go to. */
  address: ResolvedAddress;
  headers: Readonly<Record<string, string>>;
  signal: AbortSignal;
}

/**
 * Sends one GET to `url` over a connection to `request.address`, with TLS verified against the
 * URL's host. Must not follow redirects, send cookies or decompress.
 */
export type PinnedFetch = (url: URL, request: PinnedRequest) => Promise<Response>;

export interface SafeFetchOptions {
  fetchPinned: PinnedFetch;
  resolveHost: ResolveHost;
  /** From `parseIpfsGateway`. */
  gateway: URL;
  /** Default `METADATA_LIMITS.timeoutMs`. */
  timeoutMs?: number;
  /**
   * Cancels the fetch, like its time limit does: at shutdown. A fetch it cut short rejects with
   * the signal's reason, not a `MetadataFetchError`, since the URI itself did not fail.
   */
  signal?: AbortSignal;
}

/**
 * The gateway `ipfs://` URIs are rewritten onto, from `IPFS_GATEWAY`: an `https:` URL on the
 * default port whose path ends in `/`, without credentials, query or fragment.
 */
export function parseIpfsGateway(value: string | undefined): URL {
  const raw = value ?? DEFAULT_IPFS_GATEWAY;
  const url = parseHttpsLink(raw);
  if (
    url === undefined ||
    url.port !== '' ||
    url.search !== '' ||
    url.hash !== '' ||
    !url.pathname.endsWith('/') ||
    raw.includes('?') ||
    raw.includes('#')
  ) {
    throw new Error(
      `IPFS_GATEWAY must be an https URL ending in "/", like ${DEFAULT_IPFS_GATEWAY}; got ${JSON.stringify(raw)}`,
    );
  }
  return url;
}

/** Fetches `uri` and returns its body, which must be a JSON object. */
export async function fetchMetadataJson(
  uri: string,
  options: SafeFetchOptions,
): Promise<Record<string, unknown>> {
  const limit = AbortSignal.timeout(options.timeoutMs ?? METADATA_LIMITS.timeoutMs);
  const cancel = options.signal;
  // Every wait below ends at the time limit or at the caller's cancel, whichever comes first.
  const timeout = cancel === undefined ? limit : AbortSignal.any([cancel, limit]);
  try {
    let url = metadataUrl(uri, options.gateway);
    for (let redirects = 0; ; redirects += 1) {
      const address = await untilAborted(publicAddress(url, options.resolveHost, timeout), timeout);
      const response = await untilAborted(
        options.fetchPinned(url, { address, headers: REQUEST_HEADERS, signal: timeout }),
        timeout,
      );
      if (REDIRECT_STATUSES.has(response.status)) {
        discard(response);
        if (redirects === METADATA_LIMITS.maxRedirects) {
          throw new MetadataFetchError('too_many_redirects', `more than ${redirects} redirects`);
        }
        url = redirectTarget(response, url);
        continue;
      }
      if (response.status < 200 || response.status > 299) {
        discard(response);
        throw new MetadataFetchError('http_status', `HTTP ${response.status} from ${url.host}`);
      }
      return parseJsonObject(await readCapped(response, timeout));
    }
  } catch (err) {
    if (cancel?.aborted === true) throw cancel.reason;
    if (err instanceof MetadataFetchError) throw err;
    if (timeout.aborted) {
      throw new MetadataFetchError('timeout', `no complete answer within the time limit`);
    }
    throw new MetadataFetchError('network', err instanceof Error ? err.message : String(err));
  }
}

/** The first URL to fetch: the `https:` URI itself, or an `ipfs://` URI on the gateway. */
function metadataUrl(uri: string, gateway: URL): URL {
  const ipfs = parseIpfsLink(uri);
  return checkedHttpsUrl(ipfs === undefined ? uri : `${gateway.href}${ipfs.cid}${ipfs.path}`);
}

function redirectTarget(response: Response, from: URL): URL {
  const location = response.headers.get('location');
  if (location === null) {
    throw new MetadataFetchError('http_status', `HTTP ${response.status} without a location`);
  }
  if (!URL.canParse(location, from.href)) {
    throw new MetadataFetchError('unsupported_uri', 'redirect to an unparsable location');
  }
  return checkedHttpsUrl(new URL(location, from).href);
}

/** Checks everything about an `https:` hop that needs no DNS. */
function checkedHttpsUrl(value: string): URL {
  const url = parseHttpsLink(value);
  if (url === undefined) {
    throw new MetadataFetchError('unsupported_uri', 'only https and ipfs URIs are fetched');
  }
  if (url.port !== '') {
    throw new MetadataFetchError('unsupported_uri', 'only the default https port is fetched');
  }
  if (ipLiteralHost(url) !== undefined) {
    throw new MetadataFetchError('unsupported_uri', 'IP address hosts are not fetched');
  }
  if (!url.hostname.includes('.')) {
    throw new MetadataFetchError('unsupported_uri', 'single-label host names are not fetched');
  }
  return url;
}

/** The address to connect to for `url`; every address the host has must be public. */
async function publicAddress(
  url: URL,
  resolveHost: ResolveHost,
  signal: AbortSignal,
): Promise<ResolvedAddress> {
  let answers: readonly ResolvedAddress[];
  try {
    answers = await resolveHost(url.hostname, signal);
  } catch (err) {
    throw new MetadataFetchError('dns', err instanceof Error ? err.message : String(err));
  }
  const [first] = answers;
  if (first === undefined) throw new MetadataFetchError('dns', `${url.hostname} has no address`);
  // Only the first answer is connected to, but a name that also points inward is hostile.
  const blocked = answers.find((a) => !isPublicAddress(a.address));
  if (blocked !== undefined) {
    throw new MetadataFetchError(
      'blocked_address',
      `${url.hostname} resolves to refused address ${blocked.address}`,
    );
  }
  return first;
}

/** Reads the body up to `METADATA_LIMITS.maxBytes`, abandoning it the moment it is larger. */
async function readCapped(response: Response, signal: AbortSignal): Promise<Uint8Array> {
  const max = METADATA_LIMITS.maxBytes;
  const declared = response.headers.get('content-length')?.trim();
  if (declared !== undefined && /^\d+$/.test(declared) && Number(declared) > max) {
    discard(response);
    throw new MetadataFetchError('too_large', `declared ${declared} bytes, the limit is ${max}`);
  }
  const body = response.body;
  if (body === null) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await untilAborted(reader.read(), signal);
      if (done) break;
      total += value.byteLength;
      if (total > max) throw new MetadataFetchError('too_large', `body over ${max} bytes`);
      chunks.push(value);
    }
  } catch (err) {
    reader.cancel().catch(() => {});
    throw err;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function parseJsonObject(bytes: Uint8Array): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new MetadataFetchError('not_json', 'the body is not UTF-8 JSON');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new MetadataFetchError('not_object', 'the body is not a JSON object');
  }
  return value as Record<string, unknown>;
}

/** Releases a response whose body will not be read. */
function discard(response: Response): void {
  response.body?.cancel().catch(() => {});
}

/**
 * Settles with `promise`, or rejects with the signal's reason once it aborts: a transport or
 * resolver that ignores the signal cannot hold the fetch past its deadline.
 */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    // Abandoned: its own outcome no longer matters, and must not surface as unhandled.
    promise.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}
