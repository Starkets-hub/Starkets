import {
  fromDecimalString,
  loadNetwork,
  memePriceRay,
  mulDiv,
  NETWORK_CONFIGS,
  type PoolKey,
  type QuoteConfig,
  RAY,
  resolveNetwork,
  type UsdSourceConfig,
} from '@starkets/chain';
import { ZERO_FELT } from '@starkets/db';
import { describe, expect, it } from 'vitest';
import { poolQuotes, poolQuoteUsdRay } from '../src/pool-quote.ts';

const sepolia = NETWORK_CONFIGS.sepolia;
const STRK = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';
const USDC = '0x0512feac6339ff7889822cb5aa2a86c848e9d392bb0e3e237c008674feed8343';
const ETH = '0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7';
const Q128 = 2n ** 128n;

const withUsd = (q: QuoteConfig, usd: UsdSourceConfig): QuoteConfig => ({ ...q, usd });

const poolKey = (a: string, b: string): PoolKey => {
  const [token0, token1] = BigInt(a) < BigInt(b) ? [a, b] : [b, a];
  return { token0, token1, fee: 0n, tickSpacing: 1000n, extension: ZERO_FELT };
};

/** Sepolia with STRK priced from a STRK/USDC pool and ETH from an ETH/STRK pool. */
function pooledSepolia(ethCounter: 'STRK' | 'USDC' = 'USDC') {
  return resolveNetwork(
    {
      ...sepolia,
      quotes: sepolia.quotes.map((q) => {
        if (q.symbol === 'STRK')
          return withUsd(q, { source: 'pool', poolKey: poolKey(STRK, USDC) });
        if (q.symbol === 'ETH' && ethCounter === 'STRK') {
          return withUsd(q, { source: 'pool', poolKey: poolKey(ETH, STRK) });
        }
        return q;
      }),
    },
    {},
  );
}

describe('poolQuotes', () => {
  it('lists nothing on a network without pool-priced quotes', () => {
    expect(poolQuotes(loadNetwork('sepolia', {}))).toEqual([]);
  });

  it('describes a reference pool from the priced quote side', () => {
    const [strk] = poolQuotes(pooledSepolia());
    // STRK sorts below USDC, so STRK is token0 of its USDC pool.
    expect(strk).toMatchObject({
      quote: expect.objectContaining({ symbol: 'STRK' }),
      poolKind: 'reference',
      quoteIsToken0: true,
      counter: USDC,
      counterDecimals: 6,
      counterUsdRay: RAY,
    });
  });

  it('refuses a pool whose other token has no static USD price', () => {
    expect(() => poolQuotes(pooledSepolia('STRK'))).toThrow(/ETH.*STRK/);
  });
});

describe('poolQuoteUsdRay', () => {
  it('prices the quote exactly when it is token0 (raw price 1: a trillion USDC per STRK)', () => {
    const [strk] = poolQuotes(pooledSepolia());
    if (strk === undefined) throw new Error('no STRK pool');
    // Raw price 1 = 10^-6 whole USDC per 10^-18 whole STRK.
    expect(poolQuoteUsdRay(strk, Q128)).toBe(10n ** 12n * RAY);
  });

  it('prices the quote exactly when it is token1 (a trillionth of a dollar)', () => {
    // A synthetic 18-decimal quote that sorts above USDC, so it is token1 of its pool.
    const HIGH = `0x07${'11'.repeat(31)}`;
    const network = resolveNetwork(
      {
        ...sepolia,
        quotes: [
          ...sepolia.quotes,
          withUsd(
            {
              address: HIGH,
              symbol: 'HIGH',
              decimals: 18,
              kind: 'crypto',
              usd: { source: 'usdc' },
            },
            { source: 'pool', poolKey: poolKey(HIGH, USDC) },
          ),
        ],
      },
      {},
    );
    const [high] = poolQuotes(network);
    if (high === undefined) throw new Error('no HIGH pool');
    expect(high.quoteIsToken0).toBe(false);
    // Raw price 10^24 raw HIGH per raw USDC: one whole HIGH is worth 10^-12 USDC.
    expect(poolQuoteUsdRay(high, Q128 * 10n ** 12n)).toBe(RAY / 10n ** 12n);
  });

  it("is the swap handler conversion times the other token's USD price", () => {
    const [strk] = poolQuotes(pooledSepolia());
    if (strk === undefined) throw new Error('no STRK pool');
    const sqrt = 3n * 10n ** 21n + 12345n;
    expect(poolQuoteUsdRay(strk, sqrt)).toBe(memePriceRay(sqrt, true, 18, 6));
    const fixedCounter = { ...strk, counterUsdRay: fromDecimalString('0.5', RAY) };
    expect(poolQuoteUsdRay(fixedCounter, sqrt)).toBe(
      mulDiv(memePriceRay(sqrt, true, 18, 6), RAY / 2n, RAY),
    );
  });
});
