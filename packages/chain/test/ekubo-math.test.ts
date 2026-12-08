import { describe, expect, it } from 'vitest';
import {
  amountsInRange,
  GRAD_TICK_DELTA,
  graduationProgress,
  MAX_SQRT_RATIO,
  MAX_TICK_MAGNITUDE,
  MIN_SQRT_RATIO,
  memePriceRay,
  priceRayFromSqrtRatio,
  tickToSqrtRatio,
} from '../src/ekubo-math.ts';
import { fromDecimalString, RAY, toDecimalString } from '../src/fixed.ts';

const Q128 = 2n ** 128n;

// Sepolia smoke launch, read from the captured receipts (decode.test.ts asserts the same values).
// STRK is token0 (18 decimals), the meme is token1 (18 decimals), initial tick 9490000.
const LAUNCH_SQRT = 2563227153285827930653032413266786751n + 115n * Q128;
const DEV_BUY_SQRT_AFTER = 2050781502472930153382342658095495063n + 115n * Q128;
const LAUNCH_LIQUIDITY = 8695082634840783725258078n;

/** Relative difference `|a - b| / |b|` as a number. Test-side check only. */
function relErr(a: bigint, b: bigint): number {
  const d = a > b ? a - b : b - a;
  return Number((d * 10n ** 40n) / (b < 0n ? -b : b)) / 1e40;
}

// Independent oracle for the tick -> sqrt ratio conversion: 1.000001^(tick/2) * 2^128 computed in
// bigint at 2^256 fractional bits. ln(1 + 10^-6) by its alternating series, exp by Taylor series
// after halving the argument below 2^-10 and squaring back. Its own error is far below 1e-30.
const ORACLE_BITS = 256n;
const ORACLE_ONE = 1n << ORACLE_BITS;
const ORACLE_LN = (() => {
  let s = 0n;
  for (let n = 1n; n < 20n; n++) {
    const term = ORACLE_ONE / (n * 10n ** (6n * n));
    s += n % 2n === 1n ? term : -term;
  }
  return s;
})();
function oracleSqrtRatio(tick: bigint): bigint {
  let x = (ORACLE_LN * tick) / 2n;
  let halvings = 0;
  while ((x < 0n ? -x : x) > ORACLE_ONE >> 10n) {
    x /= 2n;
    halvings++;
  }
  let sum = ORACLE_ONE;
  let term = ORACLE_ONE;
  for (let n = 1n; n < 40n; n++) {
    term = (term * x) / ORACLE_ONE / n;
    sum += term;
  }
  for (let i = 0; i < halvings; i++) sum = (sum * sum) / ORACLE_ONE;
  return sum >> (ORACLE_BITS - 128n);
}

describe('constants', () => {
  it('match the Ekubo Core and Starkets launcher values', () => {
    expect(MIN_SQRT_RATIO).toBe(18446748437148339061n);
    expect(MAX_SQRT_RATIO).toBe(6277100250585753475930931601400621808602321654880405518632n);
    expect(MAX_TICK_MAGNITUDE).toBe(88722883n);
    expect(GRAD_TICK_DELTA).toBe(2833215n);
  });
});

describe('priceRayFromSqrtRatio', () => {
  it('gives RAY at sqrt ratio 2^128 with equal decimals', () => {
    expect(priceRayFromSqrtRatio(Q128, 18, 18)).toBe(RAY);
    expect(priceRayFromSqrtRatio(Q128, 6, 6)).toBe(RAY);
    expect(priceRayFromSqrtRatio(Q128, 0, 0)).toBe(RAY);
  });

  it('scales by 10^(dec0 - dec1)', () => {
    // One raw token1 per raw token0; one whole token0 (10^18 raw) buys 10^18 raw token1 = 10^12
    // whole token1 at 6 decimals.
    expect(priceRayFromSqrtRatio(Q128, 18, 6)).toBe(RAY * 10n ** 12n);
    expect(priceRayFromSqrtRatio(Q128, 6, 18)).toBe(RAY / 10n ** 12n);
  });

  it('squares the ratio: sqrt 1.5 gives 2.25, sqrt 0.5 gives 0.25', () => {
    expect(priceRayFromSqrtRatio(3n * 2n ** 127n, 18, 18)).toBe((225n * RAY) / 100n);
    expect(priceRayFromSqrtRatio(2n ** 127n, 18, 18)).toBe(RAY / 4n);
  });

  it('returns the exact floor', () => {
    // sqrt = 2^128 + 2^100 = 2^128 (1 + 2^-28), so price = 1 + 2^-27 + 2^-56.
    // RAY = 2^27 * 5^27, so RAY * 2^-27 = 5^27 exactly and
    // RAY * 2^-56 = 5^27 / 2^29 = 7450580596923828125 / 536870912 = 13877787807.81...,
    // which floors to 13877787807.
    expect(priceRayFromSqrtRatio(Q128 + 2n ** 100n, 18, 18)).toBe(RAY + 5n ** 27n + 13877787807n);
    // A whole-unit price of 10^-28 is below RAY resolution and floors to zero.
    expect(priceRayFromSqrtRatio(Q128, 0, 28)).toBe(0n);
  });

  it('stays exact at MAX_SQRT_RATIO with a large decimals gap', () => {
    const p = priceRayFromSqrtRatio(MAX_SQRT_RATIO, 18, 0);
    expect(p).toBe((MAX_SQRT_RATIO * MAX_SQRT_RATIO * 10n ** 18n * RAY) / 2n ** 256n);
    expect(fromDecimalString(toDecimalString(p, RAY), RAY)).toBe(p);
  });

  it('accepts the sqrt ratio bounds and rejects values outside them', () => {
    expect(priceRayFromSqrtRatio(MIN_SQRT_RATIO, 18, 18)).toBeGreaterThanOrEqual(0n);
    expect(priceRayFromSqrtRatio(MAX_SQRT_RATIO, 18, 18)).toBeGreaterThan(0n);
    expect(() => priceRayFromSqrtRatio(MIN_SQRT_RATIO - 1n, 18, 18)).toThrow(RangeError);
    expect(() => priceRayFromSqrtRatio(MAX_SQRT_RATIO + 1n, 18, 18)).toThrow(RangeError);
    expect(() => priceRayFromSqrtRatio(0n, 18, 18)).toThrow(RangeError);
  });

  it('rejects invalid decimals', () => {
    expect(() => priceRayFromSqrtRatio(Q128, -1, 18)).toThrow(RangeError);
    expect(() => priceRayFromSqrtRatio(Q128, 18, 1.5)).toThrow(RangeError);
    expect(() => priceRayFromSqrtRatio(Q128, 256, 18)).toThrow(RangeError);
  });
});

describe('memePriceRay', () => {
  it('is the token1-per-token0 price when the meme is token0', () => {
    expect(memePriceRay(Q128, true, 18, 6)).toBe(RAY * 10n ** 12n);
    expect(memePriceRay(LAUNCH_SQRT, true, 18, 18)).toBe(
      priceRayFromSqrtRatio(LAUNCH_SQRT, 18, 18),
    );
  });

  it('inverts the price when the meme is token1', () => {
    expect(memePriceRay(Q128, false, 18, 18)).toBe(RAY);
    // sqrt 2 -> price 4 raw meme per raw quote -> 0.25 quote per meme.
    expect(memePriceRay(2n * Q128, false, 18, 18)).toBe(RAY / 4n);
    // One raw meme per raw quote; one whole meme (10^18 raw) costs 10^18 raw quote = 10^12 whole
    // quote at 6 decimals.
    expect(memePriceRay(Q128, false, 18, 6)).toBe(RAY * 10n ** 12n);
  });

  it('computes the inverse exactly instead of inverting a floored price', () => {
    // sqrt = 2^128 + 2^100 = 2^100 (2^28 + 1), so 2^256 / sqrt^2 = 2^56 / (2^28 + 1)^2.
    const sqrt = Q128 + 2n ** 100n;
    const exact = (RAY * 2n ** 56n) / (2n ** 28n + 1n) ** 2n;
    expect(memePriceRay(sqrt, false, 18, 18)).toBe(exact);
    const invertedFloor = (RAY * RAY) / priceRayFromSqrtRatio(sqrt, 18, 18);
    expect(invertedFloor).not.toBe(exact);
  });

  it('matches 1 / 1.000001^9490000 for the smoke launch (meme is token1)', () => {
    // Test-side reference in double precision; ~1e-12 relative is ample for a 1e-6 bound.
    const expected = Math.exp(-9490000 * Math.log1p(1e-6));
    for (const sqrt of [tickToSqrtRatio(9490000n), LAUNCH_SQRT]) {
      const price = Number(memePriceRay(sqrt, false, 18, 18)) / Number(RAY);
      expect(Math.abs(price - expected) / expected).toBeLessThan(1e-6);
    }
  });

  it('keeps a 10^-12 price non-zero and exact through decimal strings', () => {
    // Meme token1 (18 decimals), quote token0 (6 decimals). Quote per meme is
    // 2^256 * 10^18 / (sqrt^2 * 10^6); with sqrt = 2^128 * 10^12 that is 10^12 / 10^24 = 10^-12.
    const p1 = memePriceRay(Q128 * 10n ** 12n, false, 18, 6);
    expect(p1).toBe(10n ** 15n);
    expect(toDecimalString(p1, RAY)).toBe('0.000000000001');
    expect(fromDecimalString(toDecimalString(p1, RAY), RAY)).toBe(p1);

    // Meme token0 (18 decimals), quote token1 (6 decimals): raw price 10^-24 needs
    // sqrt = 2^128 / 10^12, which floors; the price lands one RAY unit below 10^-12.
    const p0 = memePriceRay(Q128 / 10n ** 12n, true, 18, 6);
    expect(p0).toBe(10n ** 15n - 1n);
    const s = toDecimalString(p0, RAY);
    expect(s).toBe('0.000000000000999999999999999');
    expect(fromDecimalString(s, RAY)).toBe(p0);
  });
});

describe('tickToSqrtRatio', () => {
  it('is exactly 2^128 at tick 0', () => {
    expect(tickToSqrtRatio(0n)).toBe(Q128);
  });

  it('agrees with the on-chain sqrt ratio of the smoke launch within 1e-15', () => {
    expect(relErr(tickToSqrtRatio(9490000n), LAUNCH_SQRT)).toBeLessThan(1e-15);
  });

  it('reaches the Ekubo sqrt ratio bounds at the tick bounds and stays inside them', () => {
    const top = tickToSqrtRatio(MAX_TICK_MAGNITUDE);
    const bottom = tickToSqrtRatio(-MAX_TICK_MAGNITUDE);
    expect(relErr(top, MAX_SQRT_RATIO)).toBeLessThan(1e-15);
    expect(relErr(bottom, MIN_SQRT_RATIO)).toBeLessThan(1e-15);
    expect(top).toBeLessThanOrEqual(MAX_SQRT_RATIO);
    expect(bottom).toBeGreaterThanOrEqual(MIN_SQRT_RATIO);
  });

  it('stays within 1e-15 of a high-precision oracle across the tick range', () => {
    const ticks = [1n, -1n, 1000n, -1000n, 2833215n, -9490000n, 88722000n, -88722000n];
    // Deterministic pseudo-random ticks over the full range (LCG, glibc constants).
    let seed = 20261208n;
    for (let i = 0; i < 400; i++) {
      seed = (seed * 1103515245n + 12345n) % 2n ** 31n;
      ticks.push((seed % (2n * MAX_TICK_MAGNITUDE + 1n)) - MAX_TICK_MAGNITUDE);
    }
    for (const t of ticks) {
      expect(relErr(tickToSqrtRatio(t), oracleSqrtRatio(t))).toBeLessThan(1e-15);
    }
  });

  it('rejects ticks beyond MAX_TICK_MAGNITUDE', () => {
    expect(() => tickToSqrtRatio(MAX_TICK_MAGNITUDE + 1n)).toThrow(RangeError);
    expect(() => tickToSqrtRatio(-MAX_TICK_MAGNITUDE - 1n)).toThrow(RangeError);
  });
});

describe('amountsInRange', () => {
  // Hand-computed vector. Write sqrt ratios as multiples of 2^128 (price = ratio^2):
  //   L = 10^18, lower = 1 (price 1), upper = 2 (price 4).
  // Below the range (current = 0.5): only token0,
  //   amount0 = L (upper - lower) / (lower * upper) = 10^18 * 1 / 2 = 5 * 10^17.
  // Above the range (current = 4): only token1,
  //   amount1 = L (upper - lower) = 10^18 * 1 = 10^18.
  // Inside (current = 1.5):
  //   amount0 = L (upper - current) / (current * upper) = 10^18 * 0.5 / 3 = 166666666666666666.67,
  //             floored to 166666666666666666;
  //   amount1 = L (current - lower) = 10^18 * 0.5 = 5 * 10^17.
  const L = 10n ** 18n;
  const lower = Q128;
  const upper = 2n * Q128;

  it('gives only token0 below the range', () => {
    expect(amountsInRange(L, lower, upper, Q128 / 2n)).toEqual({
      amount0: 5n * 10n ** 17n,
      amount1: 0n,
    });
  });

  it('gives only token1 above the range', () => {
    expect(amountsInRange(L, lower, upper, 4n * Q128)).toEqual({ amount0: 0n, amount1: L });
  });

  it('gives both inside the range, floored', () => {
    expect(amountsInRange(L, lower, upper, 3n * 2n ** 127n)).toEqual({
      amount0: 166666666666666666n,
      amount1: 5n * 10n ** 17n,
    });
  });

  it('treats the bounds as fully one-sided', () => {
    expect(amountsInRange(L, lower, upper, lower)).toEqual({
      amount0: 5n * 10n ** 17n,
      amount1: 0n,
    });
    expect(amountsInRange(L, lower, upper, upper)).toEqual({ amount0: 0n, amount1: L });
  });

  it('gives zero for zero liquidity', () => {
    expect(amountsInRange(0n, lower, upper, 3n * 2n ** 127n)).toEqual({ amount0: 0n, amount1: 0n });
  });

  it('reproduces the smoke-launch position deposit', () => {
    // Launch position: bounds [-88722000, 9490000], minted at the initial price, i.e. at its upper
    // bound, so it holds only the meme (token1). Ekubo charged 999999999999999999999999971, its
    // rounded-up deposit; the exact floor is one unit lower. The lower sqrt ratio (~1.9e19) is so
    // small next to the upper one (~3.9e40) that the display-grade tick conversion moves the
    // result by under 1e-9 units.
    const sqrtLower = tickToSqrtRatio(-88722000n);
    expect(amountsInRange(LAUNCH_LIQUIDITY, sqrtLower, LAUNCH_SQRT, LAUNCH_SQRT)).toEqual({
      amount0: 0n,
      amount1: 999999999999999999999999970n,
    });
  });

  it('reproduces the smoke-launch dev buy swap', () => {
    // The dev buy moved the price from LAUNCH_SQRT down to DEV_BUY_SQRT_AFTER at constant
    // liquidity. The meme paid out is the token1 held over that span: exactly the on-chain
    // 13094293777256364258034. The STRK taken in is the token0 needed to cross it: the 10^18 input
    // net of the 1% pool fee, 9.9 * 10^17, which Ekubo rounds up and the floor puts one unit below.
    expect(
      amountsInRange(LAUNCH_LIQUIDITY, DEV_BUY_SQRT_AFTER, LAUNCH_SQRT, LAUNCH_SQRT).amount1,
    ).toBe(13094293777256364258034n);
    expect(
      amountsInRange(LAUNCH_LIQUIDITY, DEV_BUY_SQRT_AFTER, LAUNCH_SQRT, DEV_BUY_SQRT_AFTER).amount0,
    ).toBe(989999999999999999n);
  });

  it('rejects an empty or inverted range, negative liquidity and out-of-range ratios', () => {
    expect(() => amountsInRange(L, lower, lower, lower)).toThrow(RangeError);
    expect(() => amountsInRange(L, upper, lower, lower)).toThrow(RangeError);
    expect(() => amountsInRange(-1n, lower, upper, lower)).toThrow(RangeError);
    expect(() => amountsInRange(L, MIN_SQRT_RATIO - 1n, upper, lower)).toThrow(RangeError);
    expect(() => amountsInRange(L, lower, MAX_SQRT_RATIO + 1n, lower)).toThrow(RangeError);
    expect(() => amountsInRange(L, lower, upper, 0n)).toThrow(RangeError);
  });
});

describe('graduationProgress', () => {
  const start = 9490000n;

  it('is 0 at launch', () => {
    expect(graduationProgress(start, start, false)).toBe(0);
    expect(graduationProgress(start, start, true)).toBe(0);
  });

  it('is 1 after GRAD_TICK_DELTA ticks in the meme-raising direction', () => {
    // Meme token1: its price rises as the tick falls. Meme token0: as the tick rises.
    expect(graduationProgress(start, start - GRAD_TICK_DELTA, false)).toBe(1);
    expect(graduationProgress(start, start + GRAD_TICK_DELTA, true)).toBe(1);
  });

  it('is 0.5 halfway', () => {
    // GRAD_TICK_DELTA is odd, so the nearest integer tick is 1416607 / 2833215.
    const half = GRAD_TICK_DELTA / 2n;
    expect(graduationProgress(start, start - half, false)).toBe(1416607 / 2833215);
    expect(graduationProgress(start, start - half, false)).toBeCloseTo(0.5, 6);
    expect(graduationProgress(start, start + half, true)).toBeCloseTo(0.5, 6);
  });

  it('is 0, never negative, when the meme price falls', () => {
    expect(graduationProgress(start, start + 1000n, false)).toBe(0);
    expect(graduationProgress(start, start - 1000n, true)).toBe(0);
    expect(graduationProgress(start, start + GRAD_TICK_DELTA * 3n, false)).toBe(0);
  });

  it('clamps an overshoot to 1', () => {
    expect(graduationProgress(start, start - GRAD_TICK_DELTA - 1n, false)).toBe(1);
    expect(graduationProgress(start, start + GRAD_TICK_DELTA * 2n, true)).toBe(1);
  });
});
