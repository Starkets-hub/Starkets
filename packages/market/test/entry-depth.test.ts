/**
 * Entry pool depth and stock inventory within 10% of the stock's price, for both orders of the
 * stock in its pool.
 */
import {
  amountsInRange,
  NETWORK_CONFIGS,
  type PoolKey,
  RAY,
  resolveNetwork,
  tickToSqrtRatio,
} from '@starkets/chain';
import { ZERO_FELT } from '@starkets/db';
import { describe, expect, it } from 'vitest';
import { DEPTH_BAND_PCT, entryDepth } from '../src/entry-depth.ts';
import { type PoolQuote, poolQuotes } from '../src/pool-quote.ts';

const USDC = '0x0512feac6339ff7889822cb5aa2a86c848e9d392bb0e3e237c008674feed8343';
const LOW_STOCK = `0x00${'11'.repeat(31)}`;
const HIGH_STOCK = `0x06${'cd'.repeat(31)}`;
const Q128 = 2n ** 128n;
// ln(10^10) / ln(1.000001): the tick of a raw price of 10^10.
const TICK_1E10 = 23_025_862n;

function entryPool(stock: string): PoolQuote {
  const [token0, token1] = BigInt(stock) < BigInt(USDC) ? [stock, USDC] : [USDC, stock];
  const key: PoolKey = { token0, token1, fee: 0n, tickSpacing: 1000n, extension: ZERO_FELT };
  const [template] = NETWORK_CONFIGS.mainnet.stocks;
  if (template === undefined) throw new Error('mainnet lists no stock');
  const network = resolveNetwork(
    { ...NETWORK_CONFIGS.sepolia, stocks: [{ ...template, address: stock, entryPool: key }] },
    {},
  );
  const pq = poolQuotes(network).find((p) => p.poolKind === 'entry');
  if (pq === undefined) throw new Error('no entry pool');
  return pq;
}

/** $100 per stock: 10^10 raw stock per raw USDC, or its inverse with the stock as token0. */
const stockToken1 = entryPool(HIGH_STOCK);
const SQRT_T1 = 100_000n * Q128;
const stockToken0 = entryPool(LOW_STOCK);
const SQRT_T0 = Q128 / 100_000n;

const usd = (ray: bigint) => Number(ray) / Number(RAY);

describe('entryDepth', () => {
  it('values both sides of the band and counts the stock a buyer can take up to +10%', () => {
    expect(DEPTH_BAND_PCT).toBe(10n);
    const range = {
      lowerTick: TICK_1E10 - 200_000n,
      upperTick: TICK_1E10 + 200_000n,
      liquidity: 3n * 10n ** 15n,
    };
    const depth = entryDepth(stockToken1, SQRT_T1, [range]);
    // Stock token1: L * 10^5 * (1 - sqrt(10/11)) raw stock below the price, worth $100 each,
    // and L / 10^5 * (1 - sqrt(9/10)) raw USDC above it.
    const stock = 3e15 * 1e5 * (1 - Math.sqrt(10 / 11));
    const usdc = (3e15 / 1e5) * (1 - Math.sqrt(9 / 10));
    expect(Number(depth.stockInventory) / stock).toBeCloseTo(1, 9);
    expect(usd(depth.depthUsdRay) / ((stock / 1e18) * 100 + usdc / 1e6)).toBeCloseTo(1, 9);
    expect(usd(depth.depthUsdRay)).toBeGreaterThan(2000);
  });

  it('gives the same depth with the stock as token0', () => {
    const t1 = entryDepth(stockToken1, SQRT_T1, [
      { lowerTick: TICK_1E10 - 200_000n, upperTick: TICK_1E10 + 200_000n, liquidity: 10n ** 15n },
    ]);
    const t0 = entryDepth(stockToken0, SQRT_T0, [
      { lowerTick: -TICK_1E10 - 200_000n, upperTick: -TICK_1E10 + 200_000n, liquidity: 10n ** 15n },
    ]);
    expect(usd(t0.depthUsdRay) / usd(t1.depthUsdRay)).toBeCloseTo(1, 6);
    expect(Number(t0.stockInventory) / Number(t1.stockInventory)).toBeCloseTo(1, 6);
  });

  it('ignores liquidity outside the band and clips a range that crosses it', () => {
    const far = { lowerTick: TICK_1E10 + 500_000n, upperTick: TICK_1E10 + 600_000n, liquidity: 1n };
    expect(entryDepth(stockToken1, SQRT_T1, [{ ...far, liquidity: 10n ** 20n }])).toEqual({
      depthUsdRay: 0n,
      stockInventory: 0n,
    });
    // Only the part of [current - 300000, current] that lies in the band holds stock.
    const below = { lowerTick: TICK_1E10 - 300_000n, upperTick: TICK_1E10, liquidity: 10n ** 15n };
    const clipped = entryDepth(stockToken1, SQRT_T1, [below]);
    const whole = amountsInRange(
      below.liquidity,
      tickToSqrtRatio(below.lowerTick),
      tickToSqrtRatio(below.upperTick),
      SQRT_T1,
    );
    expect(clipped.stockInventory).toBeLessThan(whole.amount1);
    expect(Number(clipped.stockInventory) / (1e20 * (1 - Math.sqrt(10 / 11)))).toBeCloseTo(1, 4);
  });

  it('is zero without liquidity', () => {
    expect(entryDepth(stockToken1, SQRT_T1, [])).toEqual({ depthUsdRay: 0n, stockInventory: 0n });
  });
});
