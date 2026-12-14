// A double holds 1.000001 only to about 1e-16, so `1.000001 ** n` drifts by up to n * 1e-16;
// comparisons against it allow 1e-8.
import {
  GRAD_TICK_DELTA,
  MAX_SQRT_RATIO,
  MIN_SQRT_RATIO,
  memePriceRay,
  RAY,
} from '@starkets/chain';
import { describe, expect, it } from 'vitest';
import {
  estimateDevBuy,
  exactSqrtRatioAtTick,
  feeFlowPer1000,
  graduationTargetUsd,
  launchTick,
  maxDevBuyQuote,
  openingMarketCapUsd,
  openingPrice,
} from '../src/preview.ts';
import { DEV_BUY_MAX_OUT, taxToPoolFee, WAD } from '../src/protocol.ts';
import launchFx from './fixtures/sepolia/launch.json' with { type: 'json' };

// The Sepolia smoke launch: STRK quote, 1% tax, a 1 STRK dev buy. Ekubo Core's PoolInitialized
// event reports the pool; the Launcher's TokenLaunched event reports the dev buy output.
const SMOKE_START_TICK = -9_490_000;
const events = launchFx.receipt.events;
const poolInitialized = events[1];
const tokenLaunched = events.find((e) => e.from_address.startsWith('0x65ec73e4'));
if (poolInitialized === undefined || tokenLaunched === undefined) {
  throw new Error('the launch fixture is missing its pool or launch event');
}
// PoolInitialized data: pool key (5), initial tick (mag, sign), sqrt ratio (low, high).
const [, , smokeFee, , , tickMag, tickSign, sqrtLow, sqrtHigh] = poolInitialized.data.map(BigInt);
// TokenLaunched data: quote, tax, wallet bps, guard, position id, tick (2), meme_is_token0,
// dev_buy_out (low, high), via_agent.
const smokeDevBuyOut = BigInt(tokenLaunched.data[8] as string);

const relErr = (a: number, b: number): number => Math.abs(a - b) / Math.abs(b);

describe('exactSqrtRatioAtTick', () => {
  it('matches the SMOKE pool sqrt ratio Ekubo stored on-chain', () => {
    // The meme is token1 there, so the pool tick is the negated launch tick.
    expect(tickSign).toBe(0n);
    expect(-Number(tickMag)).toBe(SMOKE_START_TICK);
    const onChain = ((sqrtHigh as bigint) << 128n) | (sqrtLow as bigint);
    const mine = exactSqrtRatioAtTick(tickMag as bigint);
    const diff = mine > onChain ? mine - onChain : onChain - mine;
    // Agreement to about 1e-36 of the value.
    expect(diff * 10n ** 36n < onChain).toBe(true);
  });

  it('meets Ekubo at the minimum tick and stays monotonic', () => {
    expect(exactSqrtRatioAtTick(-88_722_883n)).toBe(MIN_SQRT_RATIO);
    const top = exactSqrtRatioAtTick(88_722_883n);
    expect(top <= MAX_SQRT_RATIO).toBe(true);
    expect((MAX_SQRT_RATIO - top) * 10n ** 18n < MAX_SQRT_RATIO).toBe(true);
    expect(exactSqrtRatioAtTick(0n)).toBe(1n << 128n);
    expect(exactSqrtRatioAtTick(1n) > exactSqrtRatioAtTick(0n)).toBe(true);
    expect(exactSqrtRatioAtTick(-1n) < exactSqrtRatioAtTick(0n)).toBe(true);
    expect(() => exactSqrtRatioAtTick(88_722_884n)).toThrow(RangeError);
  });
});

describe('launchTick', () => {
  it('aligns toward zero to the 1000-tick spacing, as launch_geometry does', () => {
    expect(launchTick(-9_490_999)).toBe(-9_490_000n);
    expect(launchTick(9_490_999)).toBe(9_490_000n);
    expect(launchTick(0)).toBe(0n);
    expect(launchTick(-88_722_999)).toBe(-88_722_000n);
    expect(() => launchTick(-88_723_000)).toThrow(/TICK_RANGE/);
    expect(() => launchTick(1.5)).toThrow(RangeError);
  });
});

describe('opening price and market cap', () => {
  it('prices the meme at 1.000001^tick in whole quote units', () => {
    const { quotePerMeme } = openingPrice(SMOKE_START_TICK, 18);
    // The on-chain SMOKE pool price, inverted because the meme is token1 there.
    const onChain = ((sqrtHigh as bigint) << 128n) | (sqrtLow as bigint);
    const ray = memePriceRay(onChain, false, 18, 18);
    expect(relErr(quotePerMeme, Number(ray) / Number(RAY))).toBeLessThan(1e-12);
    expect(relErr(quotePerMeme, 1.000001 ** SMOKE_START_TICK)).toBeLessThan(1e-8);
    // A 6-decimal quote: the raw price times 10^(18 - 6).
    const usdc = openingPrice(-30_000_000, 6).quotePerMeme;
    expect(relErr(usdc, 1.000001 ** -30_000_000 * 1e12)).toBeLessThan(1e-8);
  });

  it('values the whole supply at the opening price', () => {
    const strkUsd = 0.0595;
    const mcap = openingMarketCapUsd(SMOKE_START_TICK, 18, strkUsd);
    const { quotePerMeme } = openingPrice(SMOKE_START_TICK, 18);
    expect(relErr(mcap, quotePerMeme * 1e9 * strkUsd)).toBeLessThan(1e-12);
    // The spec's opening FDV of about $4-5K.
    expect(mcap).toBeGreaterThan(4000);
    expect(mcap).toBeLessThan(5000);
    expect(openingMarketCapUsd(SMOKE_START_TICK, 18, 0)).toBe(0);
    expect(() => openingMarketCapUsd(SMOKE_START_TICK, 18, Number.NaN)).toThrow(RangeError);
  });

  it('graduationTargetUsd is 1.000001^2833215 (about 17x) times the opening mcap', () => {
    expect(GRAD_TICK_DELTA).toBe(2_833_215n);
    const open = openingMarketCapUsd(SMOKE_START_TICK, 18, 0.0595);
    const target = graduationTargetUsd(SMOKE_START_TICK, 18, 0.0595);
    const factor = target / open;
    expect(relErr(factor, 1.000001 ** 2_833_215)).toBeLessThan(1e-8);
    expect(factor).toBeGreaterThan(16.99);
    expect(factor).toBeLessThan(17.01);
    // Unaligned start ticks graduate from the aligned launch tick.
    const unaligned = graduationTargetUsd(SMOKE_START_TICK - 999, 18, 0.0595);
    expect(relErr(unaligned, target)).toBeLessThan(1e-12);
  });
});

describe('estimateDevBuy', () => {
  it('estimateDevBuy: a $0 buy returns 0; a tiny buy has impact below 0.01%; 5% of supply needs a finite quote amount', () => {
    const zero = estimateDevBuy({ startTick: SMOKE_START_TICK, taxBps: 100, quoteIn: 0n });
    expect(zero).toEqual({
      memeOut: 0,
      supplyPct: 0,
      impactPct: 0,
      memeOutRaw: 0n,
      devBuyMinOut: 0n,
    });

    // 1 STRK, about six cents.
    const tiny = estimateDevBuy({ startTick: SMOKE_START_TICK, taxBps: 100, quoteIn: WAD });
    expect(tiny.memeOut).toBeGreaterThan(0);
    expect(tiny.impactPct).toBeGreaterThan(0);
    expect(tiny.impactPct).toBeLessThan(0.01);

    const max = maxDevBuyQuote({ startTick: SMOKE_START_TICK, taxBps: 100 });
    expect(max > 0n && max < 1n << 128n).toBe(true);
    const atMax = estimateDevBuy({ startTick: SMOKE_START_TICK, taxBps: 100, quoteIn: max });
    expect(atMax.memeOutRaw <= DEV_BUY_MAX_OUT - WAD).toBe(true);
    expect(atMax.supplyPct).toBeGreaterThan(4.99);
    expect(atMax.supplyPct).toBeLessThanOrEqual(5);
    const over = estimateDevBuy({ startTick: SMOKE_START_TICK, taxBps: 100, quoteIn: max + 1n });
    expect(over.memeOutRaw > DEV_BUY_MAX_OUT - WAD).toBe(true);
  });

  it('predicts the SMOKE dev buy the Launcher executed on-chain', () => {
    expect(smokeFee).toBe(taxToPoolFee(100));
    const est = estimateDevBuy({ startTick: SMOKE_START_TICK, taxBps: 100, quoteIn: WAD });
    const diff = est.memeOutRaw - smokeDevBuyOut;
    const abs = diff < 0n ? -diff : diff;
    // The real output is 12,553 raw units (about 1e-18) lower: Ekubo rounds its fee up per swap
    // step. Within 1e-12 of the real output, and the real output clears the 98% floor.
    expect(abs * 10n ** 12n < smokeDevBuyOut).toBe(true);
    expect(smokeDevBuyOut >= est.devBuyMinOut).toBe(true);
    expect(relErr(est.memeOut, Number(smokeDevBuyOut) / 1e18)).toBeLessThan(1e-12);
    expect(relErr(est.supplyPct, (Number(smokeDevBuyOut) / 1e27) * 100)).toBeLessThan(1e-12);
  });

  it('floors the minimum output at 98% of the exact bigint estimate', () => {
    for (const quoteIn of [1n, 12_345n, WAD, 1000n * WAD, 3_999n * WAD]) {
      const est = estimateDevBuy({ startTick: SMOKE_START_TICK, taxBps: 250, quoteIn });
      const floored = (est.memeOutRaw * 98n) / 100n;
      const expected = est.memeOutRaw > 0n && floored === 0n ? 1n : floored;
      expect(est.devBuyMinOut).toBe(expected);
    }
  });

  it('gives less meme for a higher tax and more for a bigger buy', () => {
    const at = (taxBps: number, quoteIn: bigint) =>
      estimateDevBuy({ startTick: SMOKE_START_TICK, taxBps, quoteIn }).memeOutRaw;
    expect(at(500, 100n * WAD) < at(30, 100n * WAD)).toBe(true);
    expect(at(100, 101n * WAD) > at(100, 100n * WAD)).toBe(true);
  });

  it('refuses a tax the contract rejects and an amount outside u128', () => {
    const base = { startTick: SMOKE_START_TICK, taxBps: 100, quoteIn: WAD };
    expect(() => estimateDevBuy({ ...base, taxBps: 35 })).toThrow(RangeError);
    expect(() => estimateDevBuy({ ...base, quoteIn: -1n })).toThrow(RangeError);
    expect(() => estimateDevBuy({ ...base, quoteIn: 1n << 128n })).toThrow(RangeError);
    expect(() => maxDevBuyQuote({ startTick: SMOKE_START_TICK, taxBps: 501 })).toThrow(RangeError);
  });
});

describe('feeFlowPer1000', () => {
  it('feeFlowPer1000 at 1% and 50/50 gives Ekubo 200, wallet 200, burn 200, platform 400 cents', () => {
    expect(feeFlowPer1000({ taxBps: 100, creatorWalletBps: 5000 })).toEqual({
      ekubo: 200n,
      wallet: 200n,
      burn: 200n,
      platform: 400n,
    });
  });

  it('follows the Earn and Burn presets and the highest tax', () => {
    expect(feeFlowPer1000({ taxBps: 100, creatorWalletBps: 10000 })).toEqual({
      ekubo: 200n,
      wallet: 400n,
      burn: 0n,
      platform: 400n,
    });
    expect(feeFlowPer1000({ taxBps: 500, creatorWalletBps: 0 })).toEqual({
      ekubo: 1000n,
      wallet: 0n,
      burn: 2000n,
      platform: 2000n,
    });
  });

  it('burns the platform half of fees paid in the meme, as split_collected does', () => {
    expect(feeFlowPer1000({ taxBps: 100, creatorWalletBps: 5000, paidIn: 'meme' })).toEqual({
      ekubo: 200n,
      wallet: 200n,
      burn: 600n,
      platform: 0n,
    });
  });

  it('always adds up to the whole tax and floors the wallet share', () => {
    for (let taxBps = 30; taxBps <= 500; taxBps += 10) {
      for (const creatorWalletBps of [0, 1, 3333, 5000, 9999, 10000]) {
        for (const paidIn of ['quote', 'meme'] as const) {
          const f = feeFlowPer1000({ taxBps, creatorWalletBps, paidIn });
          expect(f.ekubo + f.wallet + f.burn + f.platform).toBe(BigInt(taxBps) * 10n);
        }
      }
    }
    // 1% tax, 1/3 to the wallet: 400 cents of creator side, 133 to the wallet.
    expect(feeFlowPer1000({ taxBps: 100, creatorWalletBps: 3333 }).wallet).toBe(133n);
  });

  it('refuses a tax or split the contract rejects', () => {
    expect(() => feeFlowPer1000({ taxBps: 35, creatorWalletBps: 5000 })).toThrow(RangeError);
    expect(() => feeFlowPer1000({ taxBps: 100, creatorWalletBps: 10001 })).toThrow(RangeError);
  });
});
