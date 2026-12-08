/**
 * Ekubo concentrated-liquidity math: sqrt ratio and tick to price, liquidity to token amounts,
 * and graduation progress.
 *
 * Ekubo conventions: price = 1.000001^tick = token1 per token0 in raw units, and the pool stores
 * `sqrt_ratio = sqrt(price) * 2^128` as a u256. Everything that touches money is exact bigint
 * arithmetic with a single floor division at the end; `number` appears only in the display-only
 * tick conversion and the graduation progress, as the Global Constraints allow.
 */

import { RAY } from './fixed.ts';

/** Smallest sqrt ratio Ekubo Core accepts (the sqrt ratio at tick -MAX_TICK_MAGNITUDE). */
export const MIN_SQRT_RATIO = 18446748437148339061n;
/** Largest sqrt ratio Ekubo Core accepts (the sqrt ratio at tick +MAX_TICK_MAGNITUDE). */
export const MAX_SQRT_RATIO = 6277100250585753475930931601400621808602321654880405518632n;
/** Largest tick magnitude Ekubo Core accepts. */
export const MAX_TICK_MAGNITUDE = 88722883n;
/** Ticks the meme price must rise from launch for the token to graduate. */
export const GRAD_TICK_DELTA = 2833215n;

const Q128 = 1n << 128n;
const Q256 = 1n << 256n;

function checkSqrtRatio(name: string, sqrtRatio: bigint): void {
  if (sqrtRatio < MIN_SQRT_RATIO || sqrtRatio > MAX_SQRT_RATIO) {
    throw new RangeError(`${name} ${sqrtRatio} is outside [${MIN_SQRT_RATIO}, ${MAX_SQRT_RATIO}]`);
  }
}

/** ERC20 decimals are a u8. */
function decimalsScale(name: string, decimals: number): bigint {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) {
    throw new RangeError(`${name} must be an integer in [0, 255], got ${decimals}`);
  }
  return 10n ** BigInt(decimals);
}

/**
 * Price of one whole token0 in whole token1, RAY-scaled, floored:
 * `sqrt^2 * 10^dec0 * RAY / (2^256 * 10^dec1)`.
 *
 * `sqrt^2 / 2^256` is the raw price (raw token1 per raw token0); `10^dec0 / 10^dec1` converts raw
 * units to whole units. All multiplications happen before the one division, so the result is the
 * exact floor of the true value.
 */
export function priceRayFromSqrtRatio(sqrtRatio: bigint, dec0: number, dec1: number): bigint {
  checkSqrtRatio('sqrtRatio', sqrtRatio);
  const scale0 = decimalsScale('dec0', dec0);
  const scale1 = decimalsScale('dec1', dec1);
  return (sqrtRatio * sqrtRatio * scale0 * RAY) / (Q256 * scale1);
}

/**
 * Price of one whole meme token in whole quote tokens, RAY-scaled, floored.
 *
 * - Meme is token0: the quote per meme is the pool price itself, so this is
 *   `priceRayFromSqrtRatio(sqrtRatio, memeDec, quoteDec)`.
 * - Meme is token1: the quote per meme is the inverse of the pool price. It is computed directly as
 *   `2^256 * 10^memeDec * RAY / (sqrt^2 * 10^quoteDec)` (token1 = meme, token0 = quote) with one
 *   floor division, never by inverting an already floored price.
 */
export function memePriceRay(
  sqrtRatio: bigint,
  memeIsToken0: boolean,
  memeDec: number,
  quoteDec: number,
): bigint {
  if (memeIsToken0) return priceRayFromSqrtRatio(sqrtRatio, memeDec, quoteDec);
  checkSqrtRatio('sqrtRatio', sqrtRatio);
  const memeScale = decimalsScale('memeDec', memeDec);
  const quoteScale = decimalsScale('quoteDec', quoteDec);
  return (Q256 * memeScale * RAY) / (sqrtRatio * sqrtRatio * quoteScale);
}

// ln(1.000001) / 2 = 4.99999750000166666541666766666583333404e-7, split as HI + LO.
// HI = 35184354 / 2^46 has 26 significant bits, so `tick * HI` is exact in a double for any
// |tick| < 2^27 (MAX_TICK_MAGNITUDE < 2^27). LO is the remainder, rounded to the nearest double.
// The split keeps the argument error of exp() near one ulp across the whole tick range.
const HALF_LN_HI = 35184354 / 2 ** 46;
const HALF_LN_LO = 7.057930186238558e-15;

/**
 * Sqrt ratio (`sqrt(1.000001^tick) * 2^128`) at `tick`, clamped to Ekubo's sqrt ratio bounds.
 *
 * Display-only estimate: the Global Constraints allow `number` for the tick to sqrt conversion.
 * It is computed as `exp(tick * ln(1.000001) / 2)` in double precision, so its relative error is
 * about 1e-15 (a few ulps); it is not Ekubo's on-chain tick math and must not feed money paths.
 * Exact prices come from a pool's on-chain `sqrt_ratio` via `priceRayFromSqrtRatio`.
 */
export function tickToSqrtRatio(tick: bigint): bigint {
  if (tick > MAX_TICK_MAGNITUDE || tick < -MAX_TICK_MAGNITUDE) {
    throw new RangeError(`tick ${tick} is outside [-${MAX_TICK_MAGNITUDE}, ${MAX_TICK_MAGNITUDE}]`);
  }
  const t = Number(tick); // exact: |tick| < 2^27
  const ratio = Math.exp(t * HALF_LN_HI) * Math.exp(t * HALF_LN_LO);
  // ratio * 2^128 only shifts the exponent, so no precision is lost; across the tick range it lies
  // in [~1.8e19, ~6.3e57], always an integer-valued double above 2^53. The round is a safeguard.
  const sqrtRatio = BigInt(Math.round(ratio * 2 ** 128));
  if (sqrtRatio < MIN_SQRT_RATIO) return MIN_SQRT_RATIO;
  if (sqrtRatio > MAX_SQRT_RATIO) return MAX_SQRT_RATIO;
  return sqrtRatio;
}

/**
 * Token amounts held by `liquidity` over the sqrt ratio range [sqrtLower, sqrtUpper] at the
 * current sqrt ratio, each floored. With sqrt ratios A < B as X128 values:
 *
 *   amount0(A, B) = L * (B - A) * 2^128 / (A * B)
 *   amount1(A, B) = L * (B - A) / 2^128
 *
 * Below the range (current <= lower) the position is all token0 over [lower, upper]; above it
 * (current >= upper) all token1 over [lower, upper]; inside it holds token0 over
 * [current, upper] and token1 over [lower, current].
 *
 * Each amount is the exact floor of the real-valued formula. Ekubo rounds deposits up and
 * withdrawals down in multi-step arithmetic, so on-chain deltas can differ by a unit or so.
 */
export function amountsInRange(
  liquidity: bigint,
  sqrtLower: bigint,
  sqrtUpper: bigint,
  sqrtCurrent: bigint,
): { amount0: bigint; amount1: bigint } {
  if (liquidity < 0n) throw new RangeError(`liquidity must be non-negative, got ${liquidity}`);
  checkSqrtRatio('sqrtLower', sqrtLower);
  checkSqrtRatio('sqrtUpper', sqrtUpper);
  checkSqrtRatio('sqrtCurrent', sqrtCurrent);
  if (sqrtLower >= sqrtUpper) {
    throw new RangeError(`sqrtLower ${sqrtLower} must be below sqrtUpper ${sqrtUpper}`);
  }
  const amount0 = (a: bigint, b: bigint) => (liquidity * (b - a) * Q128) / (a * b);
  const amount1 = (a: bigint, b: bigint) => (liquidity * (b - a)) / Q128;
  if (sqrtCurrent <= sqrtLower) return { amount0: amount0(sqrtLower, sqrtUpper), amount1: 0n };
  if (sqrtCurrent >= sqrtUpper) return { amount0: 0n, amount1: amount1(sqrtLower, sqrtUpper) };
  return {
    amount0: amount0(sqrtCurrent, sqrtUpper),
    amount1: amount1(sqrtLower, sqrtCurrent),
  };
}

/**
 * Share of the way to graduation, in [0, 1]. The meme price rises with the tick when the meme is
 * token0 and against it when the meme is token1; graduation is `GRAD_TICK_DELTA` ticks of rise
 * from the launch tick. A price at or below launch gives 0 and an overshoot gives 1.
 *
 * Display-only: the ratio is a `number`. The tick distance is clamped first, so the conversion
 * is exact (both operands are below 2^22).
 */
export function graduationProgress(
  initialTick: bigint,
  currentTick: bigint,
  memeIsToken0: boolean,
): number {
  const risen = memeIsToken0 ? currentTick - initialTick : initialTick - currentTick;
  if (risen <= 0n) return 0;
  if (risen >= GRAD_TICK_DELTA) return 1;
  return Number(risen) / Number(GRAD_TICK_DELTA);
}
