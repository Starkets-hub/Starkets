/**
 * The reference price of a stock from Pyth Hermes, for showing how far a stock token's pool
 * trades from the underlying share. Read-side only: it never feeds a stored value.
 */
import { fromDecimalString, mulDiv, RAY, type StockAsset } from '@starkets/chain';
import type { FetchFn } from './rpc.ts';

export const HERMES_LATEST_URL = 'https://hermes.pyth.network/v2/updates/price/latest';

/** How long an answer, a failure included, is served from the cache. */
export const REFERENCE_CACHE_MS = 15_000;

/** A request slower than this counts as a failure, so a hung Hermes cannot hang the caller. */
export const HERMES_TIMEOUT_MS = 5_000;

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

/**
 * Answers per feed and multiplier, each kept `REFERENCE_CACHE_MS` from when it was asked for.
 * The pending request is what is cached, so concurrent callers share one request; failures are
 * cached too, so an unreachable Hermes is asked at most once per window.
 */
export class StockReferenceCache {
  readonly #now: () => number;
  readonly #entries = new Map<string, { at: number; answer: Promise<StockReference | null> }>();

  /** `now` is in milliseconds. */
  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  get(feed: Feed, load: () => Promise<StockReference | null>): Promise<StockReference | null> {
    const key = `${feed.pythFeedId}:${feed.referenceMultiplier}`;
    const now = this.#now();
    const hit = this.#entries.get(key);
    if (hit !== undefined && now - hit.at < REFERENCE_CACHE_MS) return hit.answer;
    const answer = load();
    this.#entries.set(key, { at: now, answer });
    return answer;
  }
}

const sharedCache = new StockReferenceCache();

/**
 * The latest Hermes price of the stock's feed times its `referenceMultiplier`, as exact RAY
 * fixed point: `price × 10^expo × multiplier`, with one floor. Null on any failure (network,
 * non-200 status, malformed body, another feed's answer, a non-positive price); never throws.
 */
export function stockReference(
  stock: Feed,
  fetchFn: FetchFn,
  cache: StockReferenceCache = sharedCache,
): Promise<StockReference | null> {
  return cache.get(stock, async () => {
    try {
      const res = await fetchFn(`${HERMES_LATEST_URL}?ids[]=${stock.pythFeedId}&parsed=true`, {
        method: 'GET',
        signal: AbortSignal.timeout(HERMES_TIMEOUT_MS),
      });
      if (res.status !== 200) return null;
      return parseLatest(await res.json(), stock);
    } catch {
      return null;
    }
  });
}

/** The reference from a `/v2/updates/price/latest?parsed=true` body, or null if malformed. */
function parseLatest(body: unknown, stock: Feed): StockReference | null {
  const parsed = field(body, 'parsed');
  if (!Array.isArray(parsed)) return null;
  const entry: unknown = parsed.find((p) => field(p, 'id') === stock.pythFeedId);
  const price = field(entry, 'price');
  const mantissa = field(price, 'price');
  const expo = field(price, 'expo');
  const publishTime = field(price, 'publish_time');
  if (typeof mantissa !== 'string' || !INT64_DIGITS.test(mantissa)) return null;
  if (!Number.isInteger(expo) || Math.abs(expo as number) > MAX_EXPONENT) return null;
  if (!Number.isSafeInteger(publishTime) || (publishTime as number) < 0) return null;
  const value = BigInt(mantissa);
  if (value <= 0n) return null;
  let multiplierRay: bigint;
  try {
    multiplierRay = fromDecimalString(stock.referenceMultiplier, RAY);
  } catch {
    return null;
  }
  const e = expo as number;
  const priceRay =
    e >= 0
      ? value * 10n ** BigInt(e) * multiplierRay
      : mulDiv(value, multiplierRay, 10n ** BigInt(-e));
  return { priceRay, publishTime: publishTime as number };
}

function field(v: unknown, key: string): unknown {
  return typeof v === 'object' && v !== null ? (v as Record<string, unknown>)[key] : undefined;
}
