/**
 * Depth of a stock's official entry pool: what its liquidity is worth within 10% of the stock's
 * current price, and how much stock a buyer can take before the price rises 10%. The listing
 * rule (spec 5.5) reads the first, the stocks page shows both.
 *
 * Display-grade: range bounds go through the floating-point `tickToSqrtRatio`, which the Global
 * Constraints allow for depth. The band edges and token amounts are exact bigint arithmetic.
 */
import {
  amountsInRange,
  MAX_SQRT_RATIO,
  MIN_SQRT_RATIO,
  mulDiv,
  tickToSqrtRatio,
} from '@starkets/chain';
import { type PoolQuote, poolQuoteUsdRay } from './pool-quote.ts';

/** The band around the stock's price that counts as depth, in percent either way. */
export const DEPTH_BAND_PCT = 10n;

export interface LiquidityRange {
  lowerTick: bigint;
  upperTick: bigint;
  liquidity: bigint;
}

export interface EntryDepth {
  /** USD value of both tokens held within the band, RAY-scaled and floored. */
  depthUsdRay: bigint;
  /** Raw stock units held between the current price and the band's upper stock price. */
  stockInventory: bigint;
}

/** `floor(sqrt(n))` for a non-negative bigint, by Newton's method from above. */
function isqrt(n: bigint): bigint {
  if (n < 2n) return n;
  let x = 1n << BigInt(Math.ceil(n.toString(2).length / 2));
  for (;;) {
    const y = (x + n / x) >> 1n;
    if (y >= x) return x;
    x = y;
  }
}

/** `sqrtRatio * sqrt(num / den)`, floored and kept inside Ekubo's bounds. */
function scaleSqrt(sqrtRatio: bigint, num: bigint, den: bigint): bigint {
  const scaled = isqrt((sqrtRatio * sqrtRatio * num) / den);
  if (scaled < MIN_SQRT_RATIO) return MIN_SQRT_RATIO;
  if (scaled > MAX_SQRT_RATIO) return MAX_SQRT_RATIO;
  return scaled;
}

/**
 * The pool sqrt ratios at which the stock is worth `100 - DEPTH_BAND_PCT`% and
 * `100 + DEPTH_BAND_PCT`% of its price now, lowest first. Pool price is token1 per token0, so
 * the stock's price moves with it as token0 and against it as token1.
 */
function band(pq: PoolQuote, sqrtRatio: bigint): [bigint, bigint] {
  const down = 100n - DEPTH_BAND_PCT;
  const up = 100n + DEPTH_BAND_PCT;
  return pq.quoteIsToken0
    ? [scaleSqrt(sqrtRatio, down, 100n), scaleSqrt(sqrtRatio, up, 100n)]
    : [scaleSqrt(sqrtRatio, 100n, up), scaleSqrt(sqrtRatio, 100n, down)];
}

/**
 * Depth and inventory of entry pool `pq` at `sqrtRatio`, from the liquidity `ranges` hold.
 * Each range is clipped to the band; its token amounts at the current price split around it,
 * so the stock side of a clipped range is exactly the stock a buyer meets on the way up.
 */
export function entryDepth(
  pq: PoolQuote,
  sqrtRatio: bigint,
  ranges: readonly LiquidityRange[],
): EntryDepth {
  const [bandLow, bandHigh] = band(pq, sqrtRatio);
  let stock = 0n;
  let counter = 0n;
  for (const r of ranges) {
    if (r.liquidity <= 0n || r.lowerTick >= r.upperTick) continue;
    const lower = tickToSqrtRatio(r.lowerTick);
    const upper = tickToSqrtRatio(r.upperTick);
    // The range clipped to the band (bigints, so no Math.max).
    let from = lower;
    let to = upper;
    if (from < bandLow) from = bandLow;
    if (to > bandHigh) to = bandHigh;
    if (from >= to) continue;
    const { amount0, amount1 } = amountsInRange(r.liquidity, from, to, sqrtRatio);
    stock += pq.quoteIsToken0 ? amount0 : amount1;
    counter += pq.quoteIsToken0 ? amount1 : amount0;
  }
  const stockScale = 10n ** BigInt(pq.quote.decimals);
  const counterScale = 10n ** BigInt(pq.counterDecimals);
  const stockUsdRay = poolQuoteUsdRay(pq, sqrtRatio);
  // Two floors, so at most two RAY units (10^-27 USD) low.
  const depthUsdRay =
    mulDiv(stock, stockUsdRay, stockScale) + mulDiv(counter, pq.counterUsdRay, counterScale);
  return { depthUsdRay, stockInventory: stock };
}
