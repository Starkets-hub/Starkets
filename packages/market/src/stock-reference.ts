/**
 * The reference price of a stock from Pyth Hermes, for showing how far a stock token's pool
 * trades from the underlying share. Read-side only: it never feeds a stored value.
 */
import { fromDecimalString, mulDiv, RAY, type StockAsset } from '@starkets/chain';

/** The `fetch` signature this module calls, so tests can stub Hermes. */
export type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

export const HERMES_LATEST_URL = 'https://hermes.pyth.network/v2/updates/price/latest';

/** How long an answer, a failure included, is served before Hermes is asked again. */
export const REFERENCE_CACHE_MS = 15_000;

/**
 * A request slower than this counts as a failure. Only a caller with no earlier answer ever
 * waits on Hermes, so this bounds the slowest response a cold cache can cause.
 */
export const HERMES_TIMEOUT_MS = 1_500;

// Pyth prices are int64 and exponents small negative integers. The bounds reject anything else
// before it reaches bigint arithmetic, where a huge exponent would cost unbounded memory.
const INT64_DIGITS = /^-?\d{1,19}$/;
const MAX_EXPONENT = 32;

export interface StockReference {
  /** USD value of one stock token, RAY-scaled and floored. */
  priceRay: bigint;
  /** Unix seconds of the Pyth publication; the caller flags an old one as stale. */
  publishTime: number;
}

type Feed = Pick<StockAsset, 'pythFeedId' | 'referenceMultiplier'>;

/** A feed as Hermes names it, and the multiplier as RAY fixed point. */
interface ParsedFeed {
  id: string;
  multiplierRay: bigint;
}

const HERMES_FEED_ID = /^[0-9a-f]{64}$/;

/**
 * A feed id as Hermes lists and returns it: 64 lowercase hex digits without `0x`. Config may
 * carry either prefix or case; anything that is not 32 bytes of hex is null.
 */
function normalizeFeedId(id: string): string | null {
  const bare = id.replace(/^0x/i, '').toLowerCase();
  return HERMES_FEED_ID.test(bare) ? bare : null;
}

/** The feed id and a positive multiplier, or null when either is malformed. */
function parseFeed(stock: Feed): ParsedFeed | null {
  const id = normalizeFeedId(stock.pythFeedId);
  let multiplierRay: bigint;
  try {
    multiplierRay = fromDecimalString(stock.referenceMultiplier, RAY);
  } catch {
    return null;
  }
  return id === null || multiplierRay <= 0n ? null : { id, multiplierRay };
}

interface CacheEntry {
  /** When Hermes was last asked, in milliseconds. */
  askedAt: number;
  /** The request in flight, shared by every caller that has to wait for it. */
  pending: Promise<StockReference | null> | null;
  /** The newest answer Hermes has given; kept through later failures. */
  last: StockReference | null;
}

/**
 * Answers per feed and multiplier, stale-while-revalidate: Hermes is asked at most once per
 * `REFERENCE_CACHE_MS`, and once it has answered, callers get the last answer at once while a
 * refresh runs behind them; a failed refresh keeps that answer. Only a feed without any answer
 * makes callers wait, sharing one request; its failure is cached for the window too. How old an
 * answer may be before it is shown is the caller's call, from `publishTime`.
 */
export class StockReferenceCache {
  readonly #now: () => number;
  readonly #entries = new Map<string, CacheEntry>();

  /** `now` is in milliseconds. */
  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  get(
    feed: ParsedFeed,
    load: () => Promise<StockReference | null>,
  ): Promise<StockReference | null> {
    const key = `${feed.id}:${feed.multiplierRay}`;
    const now = this.#now();
    let entry = this.#entries.get(key);
    if (entry === undefined) {
      entry = { askedAt: Number.NEGATIVE_INFINITY, pending: null, last: null };
      this.#entries.set(key, entry);
    }
    if (entry.pending === null && now - entry.askedAt >= REFERENCE_CACHE_MS) {
      entry.askedAt = now;
      entry.pending = refresh(entry, load);
    }
    if (entry.last !== null) return Promise.resolve(entry.last);
    return entry.pending ?? Promise.resolve(null);
  }
}

async function refresh(
  entry: CacheEntry,
  load: () => Promise<StockReference | null>,
): Promise<StockReference | null> {
  try {
    const answer = await load();
    // An answer older than the one held (a lagging Hermes replica) never replaces it.
    if (answer !== null && (entry.last === null || answer.publishTime >= entry.last.publishTime)) {
      entry.last = answer;
    }
    return answer;
  } catch {
    return null;
  } finally {
    entry.pending = null;
  }
}

const sharedCache = new StockReferenceCache();

/**
 * The latest Hermes price of the stock's feed times its `referenceMultiplier`, as exact RAY
 * fixed point: `price × 10^expo × multiplier`, with one floor. Null on any failure (a feed id
 * that is not 32 bytes of hex, a multiplier that is not a positive decimal, network, non-200
 * status, malformed body, another feed's answer, a non-positive price); never throws.
 */
export function stockReference(
  stock: Feed,
  fetchFn: FetchFn,
  cache: StockReferenceCache = sharedCache,
): Promise<StockReference | null> {
  const feed = parseFeed(stock);
  if (feed === null) return Promise.resolve(null);
  return cache.get(feed, async () => {
    try {
      const res = await fetchFn(`${HERMES_LATEST_URL}?ids[]=${feed.id}&parsed=true`, {
        method: 'GET',
        signal: AbortSignal.timeout(HERMES_TIMEOUT_MS),
      });
      if (res.status !== 200) return null;
      return parseLatest(await res.json(), feed);
    } catch {
      return null;
    }
  });
}

/** The reference from a `/v2/updates/price/latest?parsed=true` body, or null if malformed. */
function parseLatest(body: unknown, feed: ParsedFeed): StockReference | null {
  const parsed = field(body, 'parsed');
  if (!Array.isArray(parsed)) return null;
  const entry: unknown = parsed.find((p) => {
    const id = field(p, 'id');
    return typeof id === 'string' && normalizeFeedId(id) === feed.id;
  });
  const price = field(entry, 'price');
  const mantissa = field(price, 'price');
  const expo = field(price, 'expo');
  const publishTime = field(price, 'publish_time');
  if (typeof mantissa !== 'string' || !INT64_DIGITS.test(mantissa)) return null;
  if (!Number.isInteger(expo) || Math.abs(expo as number) > MAX_EXPONENT) return null;
  if (!Number.isSafeInteger(publishTime) || (publishTime as number) < 0) return null;
  const value = BigInt(mantissa);
  if (value <= 0n) return null;
  const e = expo as number;
  const priceRay =
    e >= 0
      ? value * 10n ** BigInt(e) * feed.multiplierRay
      : mulDiv(value, feed.multiplierRay, 10n ** BigInt(-e));
  return { priceRay, publishTime: publishTime as number };
}

function field(v: unknown, key: string): unknown {
  return typeof v === 'object' && v !== null ? (v as Record<string, unknown>)[key] : undefined;
}
