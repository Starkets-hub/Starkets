import {
  NETWORK_CONFIGS,
  type Network,
  normalizeAddress,
  type PoolKey,
  resolveNetwork,
} from '@starkets/chain';
import { describe, expect, it } from 'vitest';
import { buildPoolGraph, findRoute, poolKeyFromApi } from '../src/routes.ts';

const N = normalizeAddress;
const mainnet = NETWORK_CONFIGS.mainnet;
const quote = (symbol: string): string => {
  const q = mainnet.quotes.find((x) => x.symbol === symbol);
  if (q === undefined) throw new Error(symbol);
  return N(q.address);
};
const USDC = quote('USDC');
const STRK = quote('STRK');
const ETH = quote('ETH');
// Synthetic addresses for an enrolled stock and three launched tokens.
const NVDAON = N('0x05a0b1c2d3e4f5061728394a5b6c7d8e9f00112233445566778899aabbccddee');
const MEME = N('0x0777');
const MEME_STRK = N('0x0888');
const MEME_ETH = N('0x0999');

const FEE_1_PCT = (1n << 128n) / 100n;

const sorted = (a: string, b: string): [string, string] =>
  BigInt(a) < BigInt(b) ? [a, b] : [b, a];
const key = (a: string, b: string, fee = FEE_1_PCT, tickSpacing = 1000n): PoolKey => {
  const [token0, token1] = sorted(a, b);
  return { token0, token1, fee, tickSpacing, extension: N('0x0') };
};

const ENTRY = key(USDC, NVDAON, 170141183460469235273462165868118016n, 1000n);

/** Mainnet's quotes and pricing pools, with NVDAon enrolled and a stand-in deployment. */
function testNetwork(): Network {
  return resolveNetwork(
    {
      ...mainnet,
      deployment: {
        launcher: '0x1',
        quoteRegistry: '0x2',
        feeRouter: '0x3',
        tradeRouter: '0x4',
        block: 1,
      },
      stocks: mainnet.stocks.map((s) =>
        s.ticker === 'NVDA' ? { ...s, address: NVDAON, entryPool: ENTRY } : s,
      ),
    },
    {},
  );
}

const LAUNCH_NVDA = key(MEME, NVDAON);
const LAUNCH_STRK = key(MEME_STRK, STRK);
const LAUNCH_ETH = key(MEME_ETH, ETH);

describe('findRoute', () => {
  const graph = buildPoolGraph(testNetwork(), [LAUNCH_NVDA, LAUNCH_STRK, LAUNCH_ETH]);

  it('findRoute: USDC -> MEME on a NVDAon pair goes USDC->NVDAon->MEME', () => {
    const route = findRoute(graph, USDC, MEME, { allowStocks: true });
    expect(route).toEqual([
      { pool: ENTRY, tokenIn: USDC, tokenOut: NVDAON },
      { pool: LAUNCH_NVDA, tokenIn: NVDAON, tokenOut: MEME },
    ]);
  });

  it('findRoute refuses the stock hop when allowStocks is false', () => {
    expect(findRoute(graph, USDC, MEME, { allowStocks: false })).toBeNull();
    expect(findRoute(graph, MEME, NVDAON, { allowStocks: false })).toBeNull();
    expect(findRoute(graph, USDC, NVDAON, { allowStocks: false })).toBeNull();
    // Routes that touch no stock are unaffected.
    expect(findRoute(graph, USDC, MEME_STRK, { allowStocks: false })).toHaveLength(2);
  });

  it('findRoute returns null past 3 hops', () => {
    // MEME_STRK -> STRK -> USDC -> NVDAon -> MEME would be 4 hops.
    expect(findRoute(graph, MEME_STRK, MEME, { allowStocks: true })).toBeNull();
    expect(findRoute(graph, MEME_STRK, MEME_ETH, { allowStocks: true })).toBeNull();
    // Exactly 3 hops is allowed.
    const route = findRoute(graph, STRK, MEME, { allowStocks: true });
    expect(route?.map((h) => h.tokenOut)).toEqual([USDC, NVDAON, MEME]);
  });

  it('accepts addresses in any valid form and returns normalised hops', () => {
    const route = findRoute(graph, '0x777', USDC.toUpperCase().replace('0X', '0x'), {
      allowStocks: true,
    });
    expect(route?.map((h) => [h.tokenIn, h.tokenOut])).toEqual([
      [MEME, NVDAON],
      [NVDAON, USDC],
    ]);
  });

  it('returns null for the same token or a token no pool lists', () => {
    expect(findRoute(graph, USDC, USDC, { allowStocks: true })).toBeNull();
    expect(findRoute(graph, USDC, N('0x0abc'), { allowStocks: true })).toBeNull();
  });

  it('ties go to fewer hops, then to the official pool', () => {
    // A second STRK/USDC pool that is not the network's pricing pool.
    const other = key(STRK, USDC, FEE_1_PCT, 200n);
    const g = buildPoolGraph(testNetwork(), [other]);
    const pricing = testNetwork().quotes.find((q) => q.symbol === 'STRK')?.usd;
    expect(pricing?.source).toBe('pool');
    const route = findRoute(g, STRK, USDC, { allowStocks: false });
    expect(route).toHaveLength(1);
    expect(route?.[0]?.pool).toEqual(pricing?.source === 'pool' ? pricing.poolKey : null);
  });

  it('lists each pool once and rejects a pool key with unsorted tokens', () => {
    const net = testNetwork();
    const g = buildPoolGraph(net, [ENTRY, LAUNCH_NVDA, LAUNCH_NVDA]);
    expect(g.pools.filter((p) => p.official)).toHaveLength(3);
    expect(g.pools.filter((p) => !p.official)).toHaveLength(1);
    expect(g.pools.filter((p) => p.stock)).toHaveLength(2);
    const k = key(MEME, USDC);
    const swapped = { ...k, token0: k.token1, token1: k.token0 };
    expect(() => buildPoolGraph(net, [swapped])).toThrow(/token0/);
  });
});

describe('findRoute over many launch pools', () => {
  const QUOTES = [STRK, USDC, ETH, NVDAON];
  const COUNT = 4_000;
  /** Launched token i, at a synthetic address, paired with QUOTES[i % 4]. */
  const meme = (i: number): string => N(`0x${(0x100000 + i).toString(16)}`);
  const launches = Array.from({ length: COUNT }, (_, i) => key(meme(i), QUOTES[i % 4] as string));
  const graph = buildPoolGraph(testNetwork(), launches);

  it('indexes every pool under both of its tokens', () => {
    expect(graph.pools).toHaveLength(3 + COUNT);
    expect(graph.poolsByToken.get(meme(7))).toHaveLength(1);
    // STRK: its pricing pool plus every fourth launch.
    expect(graph.poolsByToken.get(STRK)).toHaveLength(1 + COUNT / 4);
    for (const [token, indexes] of graph.poolsByToken) {
      for (const i of indexes) {
        const k = graph.pools[i]?.key;
        expect(k?.token0 === token || k?.token1 === token).toBe(true);
      }
    }
  });

  it('finds the same routes as over a small graph', () => {
    const tokensOf = (from: string, to: string, allowStocks = true) =>
      findRoute(graph, from, to, { allowStocks })?.map((h) => h.tokenOut) ?? null;
    // Buy: USDC -> STRK -> meme.
    expect(tokensOf(USDC, meme(0))).toEqual([STRK, meme(0)]);
    // Meme to meme across two quotes: meme(4) -> STRK -> USDC -> meme(5).
    expect(tokensOf(meme(4), meme(5))).toEqual([STRK, USDC, meme(5)]);
    // Same quote: meme(0) -> STRK -> meme(4).
    expect(tokensOf(meme(0), meme(4))).toEqual([STRK, meme(4)]);
    // A stock-paired meme from STRK: STRK -> USDC -> NVDAon -> meme(3).
    expect(tokensOf(STRK, meme(3))).toEqual([USDC, NVDAON, meme(3)]);
    expect(tokensOf(STRK, meme(3), false)).toBeNull();
    // STRK-paired to ETH-paired needs 4 hops.
    expect(tokensOf(meme(0), meme(2))).toBeNull();
    expect(tokensOf(meme(COUNT - 1), USDC)).toEqual([NVDAON, USDC]);
  });

  it('never passes through a launched token', () => {
    // A second launch pool for MEME_STRK, paired with another launched token: OTHER would
    // reach STRK only through MEME_STRK, which is a launched token, not a quote.
    const OTHER = N('0x0aaa');
    const g = buildPoolGraph(testNetwork(), [LAUNCH_STRK, key(MEME_STRK, OTHER)]);
    expect(findRoute(g, OTHER, MEME_STRK, { allowStocks: true })).toHaveLength(1);
    expect(findRoute(g, OTHER, STRK, { allowStocks: true })).toBeNull();
    expect(findRoute(g, OTHER, USDC, { allowStocks: true })).toBeNull();
  });
});

describe('poolKeyFromApi', () => {
  const api = {
    token0: '0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d',
    token1: '0x74d3c3a5dee5d336313fdbaa055091fec5bd76374818d68187c551276d0f3d4',
    fee: '3402823669209384634633746074317682114',
    tick_spacing: '1000',
    extension: '0x0',
  };

  it('converts decimal strings to bigints and normalises addresses', () => {
    expect(poolKeyFromApi(api)).toEqual({
      token0: N(api.token0),
      token1: N(api.token1),
      fee: 3402823669209384634633746074317682114n,
      tickSpacing: 1000n,
      extension: N('0x0'),
    });
  });

  it('rejects bad input', () => {
    const bad: Partial<Record<keyof typeof api, string>>[] = [
      { fee: '' },
      { fee: '0x10' },
      { fee: '-1' },
      { fee: '1.5' },
      { fee: '01' },
      { fee: ' 1' },
      { fee: (1n << 128n).toString() },
      { tick_spacing: '0' },
      { tick_spacing: 'abc' },
      { token0: 'not an address' },
      { extension: '' },
      { token0: api.token1, token1: api.token0 },
      { token1: api.token0 },
    ];
    for (const patch of bad) {
      expect(() => poolKeyFromApi({ ...api, ...patch }), JSON.stringify(patch)).toThrow();
    }
  });
});
