import { describe, expect, it } from 'vitest';
import {
  addEntryPool,
  addPosition,
  addQuoteConfig,
  addSwap,
  appFor,
  DAY,
  ENTRY_POOL,
  felt,
  freshDb,
  get,
  NOW,
  Q128,
  STOCK,
  STRK,
  USDC,
} from './support.ts';

const ETH = '0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7';

// AAPLon as token1 against USDC at $256, as in the stocks tests.
const SQRT = Q128 * 62_500n;
const TICK = 22_085_851n;

interface QuoteRow {
  address: string;
  [k: string]: unknown;
}
const addressesOf = (body: { data?: unknown }) => (body.data as QuoteRow[]).map((q) => q.address);

async function configured() {
  const db = await freshDb();
  await addQuoteConfig(db, STRK, {
    event: 'executed',
    isStock: false,
    enabled: true,
    block: 100,
    startTick: -9_490_000n,
  });
  // A later config replaces the start tick; the enable switch alone keeps it.
  await addQuoteConfig(db, USDC, {
    event: 'executed',
    isStock: false,
    enabled: true,
    block: 100,
    startTick: 1_000n,
  });
  await addQuoteConfig(db, USDC, {
    event: 'executed',
    isStock: false,
    enabled: true,
    block: 110,
    startTick: 2_000n,
  });
  await addQuoteConfig(db, USDC, { event: 'enabled', enabled: false, block: 120 });
  await addEntryPool(db, SQRT, true);
  await addSwap(db, { token: STOCK, pool: ENTRY_POOL, ts: NOW - DAY, sqrtRatio: SQRT });
  await addPosition(db, {
    positionId: 1n,
    owner: felt(0x11),
    lower: TICK - 300_000n,
    upper: TICK + 300_000n,
    liquidity: 2n * 10n ** 15n,
  });
  return db;
}

describe('GET /v1/quotes', () => {
  it('quotes lists STRK as Native with its start tick and enabled flag', async () => {
    const { status, body } = await get(appFor(await configured()), '/v1/quotes');
    expect(status).toBe(200);
    expect(body.meta).toMatchObject({ network: 'sepolia', indexed_block: 1000 });
    const rows = body.data as QuoteRow[];
    expect(rows.map((q) => [q.symbol, q.label])).toEqual([
      ['STRK', 'Native'],
      ['USDC', 'Stable'],
      ['ETH', 'Crypto'],
      ['AAPLon', 'Stock'],
    ]);
    expect(rows[0]).toEqual({
      address: STRK,
      symbol: 'STRK',
      decimals: 18,
      kind: 'crypto',
      label: 'Native',
      enabled: true,
      start_tick: -9_490_000,
      price_usd: '0.0595',
    });
    expect(rows[1]).toMatchObject({
      address: USDC,
      decimals: 6,
      enabled: false,
      start_tick: 2_000,
      price_usd: '1',
    });
    // No QuoteRegistry config yet: nothing to launch against.
    expect(rows[2]).toMatchObject({
      address: ETH,
      enabled: false,
      start_tick: null,
      price_usd: '1469.27',
    });
    expect(rows[2]).not.toHaveProperty('ticker');
    expect(rows[3]).toMatchObject({
      address: STOCK,
      decimals: 18,
      kind: 'stock',
      enabled: true,
      start_tick: 0,
      price_usd: '256',
      ticker: 'AAPL',
      market_state: { state: 'open', calendar_covered: true },
      status: 'live',
    });
    // The same figures as /v1/stocks, from the same computation.
    const [stock] = (await get(appFor(await configured()), '/v1/stocks')).body.data as QuoteRow[];
    expect(rows[3]?.entry_depth_usd).toBe(stock?.entry_depth_usd);
  });

  it('reads enabled once: a disabled stock is not enabled and not live', async () => {
    const db = await configured();
    await addQuoteConfig(db, STOCK, { event: 'enabled', enabled: false, block: 900 });
    const app = appFor(db);
    const row = ((await get(app, '/v1/quotes')).body.data as QuoteRow[]).at(-1);
    expect(row).toMatchObject({ address: STOCK, enabled: false, status: 'warming_up' });
    expect(Number(row?.entry_depth_usd)).toBeGreaterThan(2000);
    const [stock] = (await get(app, '/v1/stocks')).body.data as QuoteRow[];
    expect(stock?.status).toBe('warming_up');
  });

  it('quotes omits stocks for a restricted region', async () => {
    const db = await configured();
    // ETH marked a stock on chain is a stock quote for good, whatever the config calls it.
    await addQuoteConfig(db, ETH, { event: 'executed', isStock: true, enabled: false, block: 130 });
    const app = appFor(db);
    expect(addressesOf((await get(app, '/v1/quotes')).body)).toEqual([STRK, USDC, ETH, STOCK]);
    for (const headers of [{ 'CF-IPCountry': 'US' }, { 'CF-IPCountry': 'DE' }, {}]) {
      const { status, headers: h, body } = await get(app, '/v1/quotes', headers);
      expect(status).toBe(200);
      expect(addressesOf(body)).toEqual([STRK, USDC]);
      expect(h.get('Vary')).toContain('CF-IPCountry');
    }
  });
});
