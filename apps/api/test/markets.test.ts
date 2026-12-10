import { GRAD_TICK_DELTA, memePriceRay, RAY, toDecimalString } from '@starkets/chain';
import { describe, expect, it } from 'vitest';
import {
  addCandle,
  addReferencePool,
  addSwap,
  addToken,
  appFor,
  DAY,
  felt,
  freshDb,
  get,
  HOUR,
  meme,
  moderate,
  NOW,
  Q128,
  STOCK,
  STRK,
  usd,
} from './support.ts';

const T = meme;
const H = NOW - (NOW % HOUR);

interface Item {
  token: string;
  [k: string]: unknown;
}
const tokensOf = (body: { data?: unknown }) => (body.data as Item[]).map((i) => i.token);

describe('GET /v1/markets', () => {
  it('lists new launches newest first, paginated by an opaque cursor', async () => {
    const db = await freshDb();
    for (let i = 0; i < 5; i++) await addToken(db, { address: T(i), launchedAt: NOW - 100 * i });
    // Two launches in the same second: the address breaks the tie.
    await addToken(db, { address: T(9), launchedAt: NOW - 200 });
    const app = appFor(db);

    const first = await get(app, '/v1/markets?filter=new&limit=4');
    expect(first.status).toBe(200);
    expect(tokensOf(first.body)).toEqual([T(0), T(1), T(9), T(2)]);
    const meta = first.body.meta as { next_cursor: string | null };
    expect(meta).toMatchObject({ network: 'sepolia', indexed_block: 1000, lag_seconds: 5 });
    expect(meta.next_cursor).toMatch(/^[A-Za-z0-9_-]+$/);

    const second = await get(app, `/v1/markets?filter=new&limit=4&cursor=${meta.next_cursor}`);
    expect(tokensOf(second.body)).toEqual([T(3), T(4)]);
    expect((second.body.meta as { next_cursor: unknown }).next_cursor).toBeNull();
  });

  it('defaults to 50 items and never returns more than 100', async () => {
    const db = await freshDb();
    for (let i = 0; i < 120; i++) await addToken(db, { address: T(i), launchedAt: NOW - i });
    const app = appFor(db);
    expect((await get(app, '/v1/markets?filter=new')).body.data).toHaveLength(50);
    expect((await get(app, '/v1/markets?filter=new&limit=500')).body.data).toHaveLength(100);
  });

  it('leaves hidden tokens out and lists flagged ones with their flags', async () => {
    const db = await freshDb();
    await addToken(db, { address: T(1) });
    await addToken(db, { address: T(2), flags: ['impersonation_risk'] });
    await addToken(db, { address: T(3) });
    await moderate(db, T(2), 'flagged');
    await moderate(db, T(3), 'hidden');
    const { body } = await get(appFor(db), '/v1/markets?filter=new');
    const items = body.data as Item[];
    expect(items.map((i) => i.token).sort()).toEqual([T(1), T(2)]);
    expect(items.find((i) => i.token === T(2))).toMatchObject({
      status: 'flagged',
      flags: ['impersonation_risk'],
    });
    expect(items.find((i) => i.token === T(1))).toMatchObject({ status: 'visible', flags: [] });
  });

  it('prices a token at 10^-12 USD exactly, with its market cap from the unburned supply', async () => {
    const db = await freshDb();
    // Meme as token1 against USDC: price = 2^256 * 10^18 / (sqrt^2 * 10^6) = 10^-12.
    const sqrt = Q128 * 10n ** 12n;
    await addToken(db, { address: T(1), sqrtRatio: sqrt, burned: 4n * 10n ** 26n });
    const { body } = await get(appFor(db), '/v1/markets?filter=new');
    const [item] = body.data as Item[];
    expect(memePriceRay(sqrt, false, 18, 6)).toBe(10n ** 15n);
    expect(item).toMatchObject({
      price_quote: '0.000000000001',
      price_usd: '0.000000000001',
      // (10^9 - 4 * 10^8) whole tokens at 10^-12 USD.
      market_cap_usd: '0.0006',
      quote: { symbol: 'USDC', kind: 'crypto' },
    });
    expect(JSON.stringify(body)).not.toMatch(/\d[eE][+-]?\d+"/);
  });

  it('values a STRK-quoted token through the configured STRK price', async () => {
    const db = await freshDb();
    // Meme as token1 against STRK (18 decimals): price = 2^256 / sqrt^2 = 10^-6 STRK.
    await addToken(db, { address: T(1), quote: STRK, sqrtRatio: Q128 * 1000n });
    const { body } = await get(appFor(db), '/v1/markets');
    expect((body.data as Item[])[0]).toMatchObject({
      price_quote: '0.000001',
      // 10^-6 STRK at 0.0595 USD.
      price_usd: '0.0000000595',
      market_cap_usd: '59.5',
    });
  });

  it('returns null USD fields, not an error, when the quote has no USD price', async () => {
    const db = await freshDb();
    // The stock's entry pool is not initialised, so the stock quote has no USD price.
    await addToken(db, { address: T(1), quote: STOCK, sqrtRatio: Q128 });
    const { status, body } = await get(appFor(db), '/v1/markets?filter=stock');
    expect(status).toBe(200);
    expect((body.data as Item[])[0]).toMatchObject({
      token: T(1),
      price_quote: '1',
      price_usd: null,
      market_cap_usd: null,
      quote: { address: STOCK, symbol: 'AAPLon', kind: 'stock' },
    });
  });

  it('reports 24 h volume, trades and change from closed candles plus the open hour', async () => {
    const db = await freshDb();
    await addToken(db, { address: T(1), sqrtRatio: Q128 * 10n ** 9n });
    // Before the window: the base price, $0.0000005.
    await addCandle(db, { token: T(1), bucketStart: H - 24 * HOUR, close: usd('0.0000005') });
    await addCandle(db, {
      token: T(1),
      bucketStart: H - 23 * HOUR,
      close: usd('0.0000008'),
      volume: usd('100'),
      trades: 3,
    });
    await addCandle(db, {
      token: T(1),
      bucketStart: H - HOUR,
      close: usd('0.000001'),
      volume: usd('50.5'),
      trades: 2,
    });
    // The open hour, from swaps; a swap row of a reference pool for the same token never counts.
    await addSwap(db, { token: T(1), ts: H + 10, volumeUsdRay: usd('7') });
    await addReferencePool(db, felt(0xeeee), T(1));
    await addSwap(db, { token: T(1), ts: H + 20, volumeUsdRay: usd('99'), pool: felt(0xeeee) });
    const { body } = await get(appFor(db), '/v1/markets');
    expect((body.data as Item[])[0]).toMatchObject({
      price_usd: '0.000001',
      volume_24h_usd: '157.5',
      trades_24h: 6,
      // From 0.0000005 to 0.000001.
      change_24h_pct: '100',
    });
  });

  it('ranks top by 24 h volume and trending by volume halving every hour', async () => {
    const db = await freshDb();
    for (const n of [1, 2, 3, 4]) await addToken(db, { address: T(n) });
    // T1: $100 five hours ago. T2: $40 in the open hour. T3: $60 two hours ago. T4: none.
    await addCandle(db, { token: T(1), bucketStart: H - 5 * HOUR, close: RAY, volume: usd('100') });
    await addSwap(db, { token: T(2), ts: NOW - 60, volumeUsdRay: usd('40') });
    await addCandle(db, { token: T(3), bucketStart: H - 2 * HOUR, close: RAY, volume: usd('60') });
    // T4 trades only in a reference pool, which ranks it nowhere.
    await addReferencePool(db, felt(0xeeee), T(4));
    await addSwap(db, { token: T(4), ts: NOW - 30, volumeUsdRay: usd('500'), pool: felt(0xeeee) });
    const app = appFor(db);
    expect(tokensOf((await get(app, '/v1/markets?filter=top')).body)).toEqual([T(1), T(3), T(2)]);
    expect(tokensOf((await get(app, '/v1/markets?filter=trending')).body)).toEqual([
      T(2),
      T(3),
      T(1),
    ]);
    const page = await get(app, '/v1/markets?filter=trending&limit=1');
    const cursor = (page.body.meta as { next_cursor: string }).next_cursor;
    const next = await get(app, `/v1/markets?filter=trending&limit=2&cursor=${cursor}`);
    expect(tokensOf(next.body)).toEqual([T(3), T(1)]);
  });

  it('pages trending and top from the first page snapshot while the clock moves on', async () => {
    const db = await freshDb();
    for (const n of [1, 2, 3]) await addToken(db, { address: T(n) });
    await addCandle(db, { token: T(1), bucketStart: H - 5 * HOUR, close: RAY, volume: usd('100') });
    await addSwap(db, { token: T(2), ts: NOW - 60, volumeUsdRay: usd('40') });
    await addCandle(db, { token: T(3), bucketStart: H - 2 * HOUR, close: RAY, volume: usd('60') });
    const expected = { trending: [T(2), T(3), T(1)], top: [T(1), T(3), T(2)] };
    for (const filter of ['trending', 'top'] as const) {
      const first = await get(appFor(db), `/v1/markets?filter=${filter}&limit=1`);
      const cursor = (first.body.meta as { next_cursor: string }).next_cursor;
      // A minute later every decayed score is lower; half an hour later the UTC hour has rolled
      // over and the windows have moved. Neither may repeat or skip a row of the first page.
      for (const later of [60, 1900, HOUR]) {
        const app = appFor(db, { now: () => (NOW + later) * 1000 });
        const next = await get(app, `/v1/markets?filter=${filter}&limit=5&cursor=${cursor}`);
        expect([...tokensOf(first.body), ...tokensOf(next.body)]).toEqual(expected[filter]);
      }
      const expired = await get(
        appFor(db, { now: () => (NOW + HOUR + 1) * 1000 }),
        `/v1/markets?filter=${filter}&cursor=${cursor}`,
      );
      expect(expired.status).toBe(400);
      expect(expired.body).toEqual({
        error: { code: 'cursor_expired', message: expect.stringMatching(/^[^;]+; [^;]+\.$/) },
      });
    }
  });

  it('pages a list after a later swap without letting it reorder the snapshot', async () => {
    const db = await freshDb();
    for (const n of [1, 2, 3]) await addToken(db, { address: T(n) });
    await addSwap(db, { token: T(1), ts: NOW - 300, volumeUsdRay: usd('30') });
    await addSwap(db, { token: T(2), ts: NOW - 300, volumeUsdRay: usd('20') });
    await addSwap(db, { token: T(3), ts: NOW - 300, volumeUsdRay: usd('10') });
    const first = await get(appFor(db), '/v1/markets?filter=top&limit=1');
    const cursor = (first.body.meta as { next_cursor: string }).next_cursor;
    // After the snapshot, T3 trades enough to lead; the walk still sees the snapshot order.
    await addSwap(db, { token: T(3), ts: NOW + 30, volumeUsdRay: usd('1000') });
    const app = appFor(db, { now: () => (NOW + 60) * 1000 });
    const next = await get(app, `/v1/markets?filter=top&limit=5&cursor=${cursor}`);
    expect([...tokensOf(first.body), ...tokensOf(next.body)]).toEqual([T(1), T(2), T(3)]);
  });

  it('lists graduating tokens from a quarter of the way, and graduated ones apart', async () => {
    const db = await freshDb();
    const quarter = GRAD_TICK_DELTA / 4n + 1n;
    // Meme as token1: its price rises as the tick falls.
    await addToken(db, { address: T(1), initialTick: 0n, sqrtRatio: Q128, tick: -quarter });
    await addToken(db, { address: T(2), initialTick: 0n, sqrtRatio: Q128, tick: -(quarter - 2n) });
    await addToken(db, { address: T(3), memeIsToken0: true, sqrtRatio: Q128, tick: 2_000_000n });
    await addToken(db, {
      address: T(4),
      sqrtRatio: Q128,
      tick: -GRAD_TICK_DELTA,
      graduatedAt: NOW - HOUR,
    });
    const app = appFor(db);
    const graduating = (await get(app, '/v1/markets?filter=graduating')).body.data as Item[];
    expect(graduating.map((i) => i.token)).toEqual([T(3), T(1)]);
    expect(graduating[1]).toMatchObject({ graduation_progress: '0.25', graduated: false });
    const graduated = (await get(app, '/v1/markets?filter=graduated')).body.data as Item[];
    expect(graduated.map((i) => i.token)).toEqual([T(4)]);
    expect(graduated[0]).toMatchObject({ graduated: true, graduation_progress: '1' });
  });

  it('filters by pair, and lists stock-paired markets', async () => {
    const db = await freshDb();
    await addToken(db, { address: T(1), quote: STRK });
    await addToken(db, { address: T(2), quote: STOCK, launchedAt: NOW - 10 });
    await addToken(db, { address: T(3) });
    const app = appFor(db);
    expect(tokensOf((await get(app, '/v1/markets?pair=STRK')).body)).toEqual([T(1)]);
    expect(tokensOf((await get(app, '/v1/markets?pair=stocks')).body)).toEqual([T(2)]);
    expect(tokensOf((await get(app, '/v1/markets?filter=stock')).body)).toEqual([T(2)]);
    expect(tokensOf((await get(app, '/v1/markets?filter=stock&pair=USDC')).body)).toEqual([]);
    expect((await get(app, '/v1/markets?pair=DOGE')).status).toBe(400);
  });

  it('carries the item fields the clients build against', async () => {
    const db = await freshDb();
    await addToken(db, {
      address: T(1),
      name: 'Item',
      symbol: 'ITEM',
      viaAgent: true,
      metadata: { image: 'ipfs://bafyimage/logo.png' },
      launchedAt: NOW - 2 * DAY,
    });
    const { body } = await get(appFor(db), '/v1/markets');
    expect((body.data as Item[])[0]).toEqual({
      token: T(1),
      name: 'Item',
      symbol: 'ITEM',
      image: 'https://gateway.test/ipfs/bafyimage/logo.png',
      creator: felt(0xc0c0),
      quote: {
        address: '0x0512feac6339ff7889822cb5aa2a86c848e9d392bb0e3e237c008674feed8343',
        symbol: 'USDC',
        kind: 'crypto',
      },
      price_usd: null,
      price_quote: null,
      market_cap_usd: null,
      volume_24h_usd: '0',
      change_24h_pct: null,
      trades_24h: 0,
      graduation_progress: '0',
      graduated: false,
      launched_at: NOW - 2 * DAY,
      tax_bps: 100,
      via_agent: true,
      flags: [],
      status: 'visible',
    });
    expect(toDecimalString(0n, RAY)).toBe('0');
  });
});
