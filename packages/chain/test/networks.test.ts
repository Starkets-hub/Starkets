import { describe, expect, it } from 'vitest';
import { fromDecimalString, RAY } from '../src/fixed.ts';
import {
  loadNetwork,
  NETWORK_CONFIGS,
  type NetworkConfig,
  type NetworkName,
  normalizeAddress,
  type PoolKey,
  poolId,
  type QuoteAsset,
  resolveNetwork,
} from '../src/networks.ts';

const SEPOLIA = {
  launcher: '0x065ec73e4c675bae48185ffb3bee556f249b157f24e3ec79249942e02e89dcaa',
  quoteRegistry: '0x03413b1d587ca3744a96d2323b3837a852713ab17ce7ac60a18891382b3e6b1b',
  feeRouter: '0x02c0771f33cbe1178b1decfb78d0bb21f5b4b8a3e6214364845724d4498fb86e',
  tradeRouter: '0x050a988e91482929bbbdfcc0c3137ec3731714c638941739066141e65e34af1e',
  core: '0x0444a09d96389aa7148f1aada508e30b71299ffe650d9c97fdaae38cb9a23384',
  positions: '0x06a2aee84bb0ed5dded4384ddd0e40e9c1372b818668375ab8e3ec08807417e5',
  positionsNft: '0x04afc78d6fec3b122fc1f60276f074e557749df1a77a93416451be72c435120f',
  router: '0x0045f933adf0607292468ad1c1dedaa74d5ad166392590e72676a34d01d7b763',
  strk: '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d',
  usdc: '0x0512feac6339ff7889822cb5aa2a86c848e9d392bb0e3e237c008674feed8343',
  eth: '0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7',
};

const MAINNET_USDC = '0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb';

function quote<T extends Pick<QuoteAsset, 'symbol'>>(quotes: readonly T[], symbol: string): T {
  const q = quotes.find((x) => x.symbol === symbol);
  if (q === undefined) throw new Error(`no ${symbol} quote`);
  return q;
}

describe('loadNetwork("sepolia")', () => {
  const net = loadNetwork('sepolia', {});

  it('returns the deployment addresses and block', () => {
    expect(net.name).toBe('sepolia');
    expect(net.launcher).toBe(SEPOLIA.launcher);
    expect(net.quoteRegistry).toBe(SEPOLIA.quoteRegistry);
    expect(net.feeRouter).toBe(SEPOLIA.feeRouter);
    expect(net.tradeRouter).toBe(SEPOLIA.tradeRouter);
    expect(net.deploymentBlock).toBe(19315977);
  });

  it('returns the Ekubo Sepolia addresses', () => {
    expect(net.ekubo).toEqual({
      core: SEPOLIA.core,
      positions: SEPOLIA.positions,
      positionsNft: SEPOLIA.positionsNft,
      router: SEPOLIA.router,
    });
  });

  it('uses the keyless public RPC unless STARKNET_RPC_URL is set', () => {
    expect(net.rpcUrl).toBe('https://starknet-sepolia.drpc.org');
    expect(loadNetwork('sepolia', { STARKNET_RPC_URL: 'https://rpc.example/v1' }).rpcUrl).toBe(
      'https://rpc.example/v1',
    );
  });

  it('rejects an RPC URL that is not http(s)', () => {
    for (const bad of ['starknet-sepolia.drpc.org', 'ftp://rpc.example', 'not a url']) {
      expect(() => loadNetwork('sepolia', { STARKNET_RPC_URL: bad }), bad).toThrow(
        /STARKNET_RPC_URL/,
      );
    }
  });

  it('carries the FeeRouter stage threshold of 50,000 USDC', () => {
    expect(net.stageThresholdUsdc).toBe(50_000_000_000n);
  });

  it('quotes STRK, USDC and ETH with their decimals', () => {
    expect(net.quotes.map((q) => [q.symbol, q.address, q.decimals, q.kind])).toEqual([
      ['STRK', SEPOLIA.strk, 18, 'crypto'],
      ['USDC', SEPOLIA.usdc, 6, 'crypto'],
      ['ETH', SEPOLIA.eth, 18, 'crypto'],
    ]);
  });

  it('values USDC at one dollar and STRK and ETH at fixed defaults', () => {
    expect(quote(net.quotes, 'USDC').usd).toEqual({ source: 'usdc' });
    expect(quote(net.quotes, 'STRK').usd).toEqual({
      source: 'fixed',
      priceRay: fromDecimalString('0.0595', RAY),
    });
    expect(quote(net.quotes, 'ETH').usd).toEqual({
      source: 'fixed',
      priceRay: fromDecimalString('1469.27', RAY),
    });
  });

  it('lets STARKETS_STRK_USD and STARKETS_ETH_USD override the fixed prices', () => {
    const env = { STARKETS_STRK_USD: '0.07', STARKETS_ETH_USD: '2500.5' };
    const quotes = loadNetwork('sepolia', env).quotes;
    expect(quote(quotes, 'STRK').usd).toEqual({ source: 'fixed', priceRay: 7n * 10n ** 25n });
    expect(quote(quotes, 'ETH').usd).toEqual({ source: 'fixed', priceRay: 25005n * 10n ** 26n });
  });

  it('treats an empty override as unset', () => {
    const strk = quote(loadNetwork('sepolia', { STARKETS_STRK_USD: '' }).quotes, 'STRK');
    expect(strk.usd).toEqual({ source: 'fixed', priceRay: fromDecimalString('0.0595', RAY) });
  });

  it('rejects a malformed or non-positive price override', () => {
    for (const bad of ['abc', '1e3', '-1', '0', '0.000']) {
      expect(() => loadNetwork('sepolia', { STARKETS_STRK_USD: bad }), bad).toThrow(
        /STARKETS_STRK_USD/,
      );
    }
  });

  it('has no stocks', () => {
    expect(net.stocks).toEqual([]);
  });

  it('returns a fresh object on every call', () => {
    const a = loadNetwork('sepolia', {});
    a.quotes.pop();
    expect(loadNetwork('sepolia', {}).quotes).toHaveLength(3);
  });
});

describe('loadNetwork("mainnet")', () => {
  it('refuses to load without a Starkets deployment', () => {
    expect(() => loadNetwork('mainnet', {})).toThrow('mainnet has no Starkets deployment');
  });

  it('rejects an unknown network name', () => {
    expect(() => loadNetwork('goerli' as NetworkName, {})).toThrow('unknown network: goerli');
  });
});

describe('NETWORK_CONFIGS.mainnet', () => {
  const cfg = NETWORK_CONFIGS.mainnet;

  it('has no Starkets deployment yet', () => {
    expect(cfg.deployment).toBeNull();
  });

  it('uses the Ekubo mainnet addresses', () => {
    expect(cfg.ekubo).toEqual({
      core: '0x00000005dd3D2F4429AF886cD1a3b08289DBcEa99A294197E9eB43b0e0325b4b',
      positions: '0x02e0af29598b407c8716b17f6d2795eca1b471413fa03fb145a5e33722184067',
      positionsNft: '0x07b696af58c967c1b14c9dde0ace001720635a660a8e90c565ea459345318b30',
      router: '0x0199741822c2dc722f6f605204f35e56dbc23bceed54818168c4c49e4fb8737e',
    });
  });

  it('values STRK and ETH through their USDC pools', () => {
    const usdc = quote(cfg.quotes, 'USDC');
    expect(usdc.address).toBe(MAINNET_USDC);
    expect(usdc.usd).toEqual({ source: 'usdc' });
    for (const symbol of ['STRK', 'ETH']) {
      const q = quote(cfg.quotes, symbol);
      if (q.usd.source !== 'pool') throw new Error(`${symbol} is not pool-priced`);
      expect(q.usd.poolKey).toEqual({
        token0: MAINNET_USDC,
        token1: q.address,
        fee: 170141183460469235273462165868118016n,
        tickSpacing: 1000n,
        extension: '0x0',
      });
    }
  });

  it('lists the five Ondo Global Markets stocks, not yet enrolled', () => {
    expect(
      cfg.stocks.map((s) => [s.ticker, s.symbol, s.fullName, s.pythFeedId, s.address, s.entryPool]),
    ).toEqual([
      [
        'SPY',
        'SPYon',
        'SPDR S&P 500 ETF (Ondo Tokenized)',
        '19e09bb805456ada3979a7d1cbb4b6d63babc3a0f8e8a9509f68afa5c4c11cd5',
        null,
        null,
      ],
      [
        'NVDA',
        'NVDAon',
        'NVIDIA (Ondo Tokenized)',
        'b1073854ed24cbc755dc527418f52b7d271f6cc967bbf8d8129112b18860a593',
        null,
        null,
      ],
      [
        'TSLA',
        'TSLAon',
        'Tesla (Ondo Tokenized)',
        '16dad506d7db8da01c87581c87ca897a012a153557d4d578c3b9c9e1bc0632f1',
        null,
        null,
      ],
      [
        'AAPL',
        'AAPLon',
        'Apple (Ondo Tokenized)',
        '49f6b65cb1de6b10eaf75e7c03ca029c306d0357e91b5311b175084a5ad55688',
        null,
        null,
      ],
      [
        'COIN',
        'COINon',
        'Coinbase (Ondo Tokenized)',
        'fee33f2a978bf32dd6b662b65ba8083c6773b494f8401194ec1870c640860245',
        null,
        null,
      ],
    ]);
    for (const s of cfg.stocks) {
      expect(s.kind).toBe('stock');
      expect(s.decimals).toBe(18);
      expect(s.issuerName).toBe('Ondo Global Markets');
      expect(s.referenceMultiplier).toBe('1');
    }
  });
});

describe('every configured pool key', () => {
  it('orders token0 below token1, as Ekubo requires', () => {
    for (const cfg of Object.values(NETWORK_CONFIGS)) {
      for (const q of cfg.quotes) {
        if (q.usd.source === 'pool') {
          expect(BigInt(q.usd.poolKey.token0) < BigInt(q.usd.poolKey.token1)).toBe(true);
        }
      }
    }
  });
});

describe('normalizeAddress', () => {
  it('lowercases and pads to 64 hex digits', () => {
    expect(
      normalizeAddress('0x0512feAc6339Ff7889822cb5aA2a86C848e9D392bB0E3E237C008674feeD8343'),
    ).toBe(SEPOLIA.usdc);
    expect(normalizeAddress('0x1')).toBe(`0x${'0'.repeat(63)}1`);
    expect(normalizeAddress('0x0')).toBe(`0x${'0'.repeat(64)}`);
  });

  it('rejects anything that is not a felt in hex', () => {
    for (const bad of ['', '0x', '1234', '0xg1', `0x${'f'.repeat(65)}`, `0x8${'0'.repeat(63)}`]) {
      expect(() => normalizeAddress(bad), bad).toThrow(/not a Starknet address/);
    }
  });
});

describe('poolId', () => {
  const key: PoolKey = {
    token0: SEPOLIA.usdc,
    token1: SEPOLIA.strk,
    fee: 170141183460469235273462165868118016n,
    tickSpacing: 1000n,
    extension: '0x0',
  };

  it('is a 0x-prefixed 64-digit hex string', () => {
    expect(poolId(key)).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it('is stable across calls and pinned', () => {
    expect(poolId(key)).toBe(poolId({ ...key }));
    expect(poolId(key)).toBe('0x03c1c8d715825b9e1eedfaa3bb0923f4471c1a68ee240d2d8d9f1d916ce87bd5');
  });

  it('ignores address formatting', () => {
    const loose: PoolKey = {
      ...key,
      token0: '0x512FEAC6339FF7889822CB5AA2A86C848E9D392BB0E3E237C008674FEED8343',
      extension: `0x${'0'.repeat(64)}`,
    };
    expect(poolId(loose)).toBe(poolId(key));
  });

  it('rejects a fee or tick spacing outside u128', () => {
    expect(() => poolId({ ...key, fee: 2n ** 128n })).toThrow(RangeError);
    expect(() => poolId({ ...key, fee: -1n })).toThrow(RangeError);
    expect(() => poolId({ ...key, tickSpacing: 2n ** 128n })).toThrow(RangeError);
  });

  it('changes with every field', () => {
    const id = poolId(key);
    expect(poolId({ ...key, fee: key.fee + 1n })).not.toBe(id);
    expect(poolId({ ...key, tickSpacing: 200n })).not.toBe(id);
    expect(poolId({ ...key, extension: '0x1' })).not.toBe(id);
    expect(poolId({ ...key, token0: SEPOLIA.eth })).not.toBe(id);
    expect(poolId({ ...key, token1: SEPOLIA.eth })).not.toBe(id);
    expect(poolId({ ...key, token0: key.token1, token1: key.token0 })).not.toBe(id);
  });
});

describe('resolveNetwork', () => {
  const STOCK = '0x07aB0000000000000000000000000000000000000000000000000000000000c1';
  const entryPool: PoolKey = {
    token0: SEPOLIA.usdc,
    token1: STOCK,
    fee: 170141183460469235273462165868118016n,
    tickSpacing: 1000n,
    extension: '0x0',
  };
  const listing = {
    symbol: 'NVDAon',
    decimals: 18,
    kind: 'stock',
    ticker: 'NVDA',
    issuerName: 'Ondo Global Markets',
    pythFeedId: 'b1073854ed24cbc755dc527418f52b7d271f6cc967bbf8d8129112b18860a593',
    referenceMultiplier: '1',
    fullName: 'NVIDIA (Ondo Tokenized)',
  } as const;
  const withStocks = (stocks: NetworkConfig['stocks']): NetworkConfig => ({
    ...NETWORK_CONFIGS.sepolia,
    stocks,
  });

  it('matches loadNetwork for a configured network', () => {
    expect(resolveNetwork(NETWORK_CONFIGS.sepolia, {})).toEqual(loadNetwork('sepolia', {}));
  });

  it('lists an enrolled stock in stocks and quotes, priced through its entry pool', () => {
    const net = resolveNetwork(withStocks([{ ...listing, address: STOCK, entryPool }]), {});
    const pool = {
      ...entryPool,
      token1: normalizeAddress(STOCK),
      extension: normalizeAddress('0x0'),
    };
    const expected = { ...listing, address: normalizeAddress(STOCK), entryPool: pool };
    expect(net.stocks).toEqual([{ ...expected, usd: { source: 'pool', poolKey: pool } }]);
    expect(net.quotes.map((q) => q.symbol)).toEqual(['STRK', 'USDC', 'ETH', 'NVDAon']);
  });

  it('leaves out a stock that is not enrolled yet', () => {
    const net = resolveNetwork(withStocks([{ ...listing, address: null, entryPool: null }]), {});
    expect(net.stocks).toEqual([]);
    expect(net.quotes).toHaveLength(3);
  });

  it('rejects an enrolled stock without an entry pool', () => {
    const cfg = withStocks([{ ...listing, address: STOCK, entryPool: null }]);
    expect(() => resolveNetwork(cfg, {})).toThrow('stock NVDA has an address but no entry pool');
  });

  it('rejects a malformed configured address', () => {
    const cfg = {
      ...NETWORK_CONFIGS.sepolia,
      ekubo: { ...NETWORK_CONFIGS.sepolia.ekubo, core: '0xzz' },
    };
    expect(() => resolveNetwork(cfg, {})).toThrow('not a Starknet address: "0xzz"');
  });
});
