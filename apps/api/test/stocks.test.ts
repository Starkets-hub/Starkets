import { pointsLedger, ZERO_FELT } from '@starkets/db';
import { describe, expect, it } from 'vitest';
import {
  addEntryPool,
  addPosition,
  addSwap,
  appFor,
  DAY,
  ENTRY_POOL,
  felt,
  freshDb,
  get,
  hermes,
  NOW,
  Q128,
  STOCK,
  setIndexed,
  USDC,
} from './support.ts';

// The spec 5.8 line, its separators spelled as code points.
const PROVENANCE = `Ondo Global Markets token ${String.fromCodePoint(0xb7)} bridged 1:1 via StarkGate ${String.fromCodePoint(0xb7)} issuer-redeemable on origin chain`;

// AAPLon as token1 against USDC at $256: raw price 10^12 / 256, tick ln(3.90625e9) / ln(1.000001).
const SQRT = Q128 * 62_500n;
const TICK = 22_085_851n;
const WIDE = { lower: TICK - 300_000n, upper: TICK + 300_000n };

async function listed(liquidity: bigint, enabled: boolean) {
  const db = await freshDb();
  await addEntryPool(db, SQRT, enabled);
  await addSwap(db, { token: STOCK, pool: ENTRY_POOL, ts: NOW - DAY, sqrtRatio: SQRT });
  await addPosition(db, { positionId: 1n, owner: felt(0x11), ...WIDE, liquidity });
  return db;
}

interface StockRow {
  status: string;
  entry_depth_usd: string;
  stock_inventory: string;
  [k: string]: unknown;
}

describe('GET /v1/stocks', () => {
  it('lists each configured stock with its price, reference, depth and inventory', async () => {
    const db = await listed(2n * 10n ** 15n, true);
    const { status, body } = await get(
      appFor(db, { hermesFetch: hermes('25000000000') }),
      '/v1/stocks',
    );
    expect(status).toBe(200);
    const rows = body.data as StockRow[];
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row).toMatchObject({
      ticker: 'AAPL',
      symbol: 'AAPLon',
      address: STOCK,
      full_name: 'Apple (Ondo Tokenized)',
      provenance: PROVENANCE,
      price_usd: '256',
      reference_price_usd: '250',
      reference_published_at: NOW - 2,
      deviation_pct: '2.4',
      deviation_warn: false,
      market_state: { state: 'open', calendar_covered: true },
      status: 'live',
    });
    // Within 10%: L * 62500 * (1 - sqrt(10/11)) raw stock at $256 plus
    // L / 62500 * (1 - sqrt(9/10)) raw USDC.
    const stock = 2e15 * 62_500 * (1 - Math.sqrt(10 / 11));
    const usdc = (2e15 / 62_500) * (1 - Math.sqrt(9 / 10));
    const depth = (stock / 1e18) * 256 + usdc / 1e6;
    expect(Number(row?.entry_depth_usd) / depth).toBeCloseTo(1, 6);
    expect(Number(row?.stock_inventory) / (stock / 1e18)).toBeCloseTo(1, 6);
    expect(row?.entry_depth_usd).toMatch(/^\d+\.\d+$/);
  });

  it('stocks carry their entry pool key', async () => {
    const db = await listed(2n * 10n ** 15n, true);
    const [row] = (await get(appFor(db), '/v1/stocks')).body.data as StockRow[];
    expect(row?.entry_pool).toEqual({
      token0: USDC,
      token1: STOCK,
      fee: '0',
      tick_spacing: '1000',
      extension: ZERO_FELT,
    });
    // From the network config: there before the indexer has seen the pool.
    const fresh = await freshDb();
    const [early] = (await get(appFor(fresh), '/v1/stocks')).body.data as StockRow[];
    expect(early?.entry_pool).toEqual(row?.entry_pool);
  });

  it('withholds a reference older than 15 minutes while the market is open', async () => {
    const db = await listed(2n * 10n ** 15n, true);
    const at = (publishTime: number) =>
      get(appFor(db, { hermesFetch: hermes('25000000000', publishTime) }), '/v1/stocks');
    const edge = ((await at(NOW - 900)).body.data as StockRow[])[0];
    expect(edge).toMatchObject({ reference_price_usd: '250', deviation_pct: '2.4' });
    const old = ((await at(NOW - 901)).body.data as StockRow[])[0];
    expect(old).toMatchObject({
      market_state: { state: 'open' },
      reference_price_usd: null,
      reference_published_at: NOW - 901,
      deviation_pct: null,
      deviation_warn: false,
    });
  });

  it('keeps the last close as the reference while the market is shut, with its age', async () => {
    const db = await listed(2n * 10n ** 15n, true);
    // Saturday 2026-01-17 12:00 UTC; Pyth last published at Friday's 16:00 New York close.
    const saturday = Date.UTC(2026, 0, 17, 12) / 1000;
    const fridayClose = Date.UTC(2026, 0, 16, 21) / 1000;
    await setIndexed(db, { cursorBlock: 1000, headBlock: 1000, updatedAt: saturday });
    const app = appFor(db, {
      hermesFetch: hermes('25000000000', fridayClose),
      now: () => saturday * 1000,
    });
    const row = ((await get(app, '/v1/stocks')).body.data as StockRow[])[0];
    expect(row).toMatchObject({
      market_state: { state: 'closed', reason: 'weekend' },
      reference_price_usd: '250',
      reference_published_at: fridayClose,
      deviation_pct: '2.4',
    });
  });

  it('is warming up below $2,000 of depth, or while the QuoteRegistry has it disabled', async () => {
    const thin = await listed(10n ** 15n, true);
    expect(((await get(appFor(thin), '/v1/stocks')).body.data as StockRow[])[0]).toMatchObject({
      status: 'warming_up',
    });
    const disabled = await listed(2n * 10n ** 15n, false);
    const row = ((await get(appFor(disabled), '/v1/stocks')).body.data as StockRow[])[0];
    expect(Number(row?.entry_depth_usd)).toBeGreaterThan(2000);
    expect(row?.status).toBe('warming_up');
  });

  it('ignores liquidity of positions whose mint was never indexed', async () => {
    const db = await listed(2n * 10n ** 15n, true);
    await db.delete((await import('@starkets/db')).positionTransfers);
    const row = ((await get(appFor(db), '/v1/stocks')).body.data as StockRow[])[0];
    expect(row).toMatchObject({ entry_depth_usd: '0', stock_inventory: '0', status: 'warming_up' });
  });

  it('answers with no price and no depth before the entry pool exists', async () => {
    const db = await freshDb();
    const row = ((await get(appFor(db), '/v1/stocks')).body.data as StockRow[])[0];
    expect(row).toMatchObject({
      price_usd: null,
      entry_depth_usd: '0',
      stock_inventory: '0',
      deviation_pct: null,
      status: 'warming_up',
    });
  });
});

describe('GET /v1/stocks/:ticker/lp-leaderboard', () => {
  it('ranks accounts by LP Points earned in the stock entry pool', async () => {
    const db = await listed(2n * 10n ** 15n, true);
    await addPosition(db, { positionId: 2n, owner: felt(0x22), ...WIDE, liquidity: 1n });
    await db.insert(pointsLedger).values([
      {
        account: felt(0x11),
        kind: 'lp',
        epochStart: NOW - 7200,
        ref: '1',
        amountMicro: 5_000_000n,
      },
      {
        account: felt(0x22),
        kind: 'lp',
        epochStart: NOW - 7200,
        ref: '2',
        amountMicro: 7_500_000n,
      },
      // Trader Points and LP Points of a position elsewhere do not count.
      {
        account: felt(0x11),
        kind: 'trader',
        epochStart: NOW - 7200,
        ref: 'volume',
        amountMicro: 9n,
      },
      { account: felt(0x33), kind: 'lp', epochStart: NOW - 7200, ref: '99', amountMicro: 1n },
    ]);
    const { status, body } = await get(appFor(db), '/v1/stocks/aapl/lp-leaderboard');
    expect(status).toBe(200);
    expect(body.data).toEqual([
      { rank: 1, account: felt(0x22), points: '7.500000' },
      { rank: 2, account: felt(0x11), points: '5.000000' },
    ]);
  });

  it('is 404 for a ticker that is not listed', async () => {
    const app = appFor(await freshDb());
    const { status, body } = await get(app, '/v1/stocks/MSFT/lp-leaderboard');
    expect(status).toBe(404);
    expect(body).toMatchObject({ error: { code: 'stock_not_found' } });
    expect((await get(app, '/v1/stocks/A1!/lp-leaderboard')).status).toBe(400);
  });
});
