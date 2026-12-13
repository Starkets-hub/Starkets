/**
 * A per-client sliding window held in this process's memory: at most `limit` attempts in any
 * `windowMs`. It is a second line behind the rate limits at the Cloudflare edge, not a
 * replacement: each API process counts on its own, and a restart forgets.
 *
 * Memory is bounded. A client holds at most `limit` timestamps, and at most `maxKeys` clients
 * are tracked: clients are kept in order of their last admitted attempt (a refused attempt
 * records nothing and moves nothing), so expired ones are dropped from the front as time
 * passes, and past the cap the client admitted least recently is forgotten.
 */
import { isIP } from 'node:net';
import type { Context } from 'hono';

export interface SlidingWindowOptions {
  limit: number;
  windowMs: number;
  maxKeys: number;
  now: () => number;
}

export type Admission = { allowed: true } | { allowed: false; retryAfterSeconds: number };

export class SlidingWindowLimiter {
  private readonly options: SlidingWindowOptions;
  /** Attempt times per client, oldest first; the map is ordered by each newest time. */
  private readonly attempts = new Map<string, number[]>();

  constructor(options: SlidingWindowOptions) {
    this.options = options;
  }

  /** Records an attempt by `key` if it fits the window; a refused attempt is not recorded. */
  take(key: string): Admission {
    const { limit, windowMs, maxKeys } = this.options;
    const now = this.options.now();
    const since = now - windowMs;
    this.dropExpired(since);
    const times = (this.attempts.get(key) ?? []).filter((t) => t > since);
    if (times.length >= limit) {
      // Setting a key that is there keeps its place: the map stays ordered by newest attempt.
      this.attempts.set(key, times);
      const oldest = times[0] ?? now;
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((oldest + windowMs - now) / 1000)),
      };
    }
    this.attempts.delete(key);
    times.push(now);
    while (this.attempts.size >= maxKeys) {
      const first = this.attempts.keys().next();
      if (first.done === true) break;
      this.attempts.delete(first.value);
    }
    this.attempts.set(key, times);
    return { allowed: true };
  }

  /** Clients tracked now; for tests and figures. */
  get size(): number {
    return this.attempts.size;
  }

  /** Forgets clients whose last attempt left the window: they sit at the front of the map. */
  private dropExpired(since: number): void {
    for (const [key, times] of this.attempts) {
      if ((times[times.length - 1] ?? 0) > since) return;
      this.attempts.delete(key);
    }
  }
}

/**
 * Who is asking, for rate limits: `CF-Connecting-IP` when the Cloudflare headers are trusted
 * and it holds an IP address, else the socket's remote address. IPv6 clients count by their
 * /64, the block one subscriber is usually given, so walking through it gains nothing;
 * IPv4-mapped addresses count as the IPv4 address.
 */
export function clientKey(c: Context, trustCfHeader: boolean): string {
  if (trustCfHeader) {
    const header = c.req.header('CF-Connecting-IP')?.trim();
    const key = header === undefined ? undefined : addressKey(header);
    if (key !== undefined) return key;
  }
  const env = c.env as { incoming?: { socket?: { remoteAddress?: unknown } } } | undefined;
  const remote = env?.incoming?.socket?.remoteAddress;
  return (typeof remote === 'string' ? addressKey(remote) : undefined) ?? 'unknown';
}

/** The rate-limit key of an IP literal, or undefined when `raw` is none. */
export function addressKey(raw: string): string | undefined {
  const address = raw.replace(/%.*$/, '');
  switch (isIP(address)) {
    case 4:
      return address;
    case 6:
      return ipv6Key(address);
    default:
      return undefined;
  }
}

function ipv6Key(address: string): string {
  const groups = ipv6Groups(address.toLowerCase());
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    const [hi = 0, lo = 0] = groups.slice(6);
    return [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff].join('.');
  }
  return `${groups
    .slice(0, 4)
    .map((g) => g.toString(16))
    .join(':')}::/64`;
}

/** The eight 16-bit groups of a valid IPv6 address, a trailing dotted quad included. */
function ipv6Groups(address: string): number[] {
  let text = address;
  const quad = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (quad !== null) {
    const [a, b, c, d] = quad.slice(1).map(Number) as [number, number, number, number];
    text = `${text.slice(0, quad.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = '', tail] = text.split('::');
  const parse = (part: string) => (part === '' ? [] : part.split(':').map((g) => parseInt(g, 16)));
  const left = parse(head);
  const right = tail === undefined ? [] : parse(tail);
  const zeros = new Array<number>(8 - left.length - right.length).fill(0);
  return [...left, ...zeros, ...right];
}
