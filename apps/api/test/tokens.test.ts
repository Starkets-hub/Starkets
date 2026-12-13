import { fromDecimalString, memePriceRay, mulDiv, RAY, toDecimalString } from '@starkets/chain';
import { claims, feeCollections, swaps, tokens, ZERO_FELT } from '@starkets/db';
import { DEPLOYER, replaySmoke, SMOKE_TOKEN, STRK } from '@starkets/indexer/testing';
import { desc, eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import {
  addBalance,
  addCandle,
  addEntryPool,
  addSwap,
  addToken,
  appFor,
  DAY,
  ENTRY_POOL,
  felt,
  freshDb,
  get,
  HOUR,
  hermes,
  meme,
  moderate,
  NOW,
  network,
  own,
  Q128,
  STOCK,
  setIndexed,
} from './support.ts';

// The spec 5.8 line, its separators spelled as code points.
const PROVENANCE = `Ondo Global Markets token ${String.fromCodePoint(0xb7)} bridged 1:1 via StarkGate ${String.fromCodePoint(0xb7)} issuer-redeemable on origin chain`;

const T1 = meme(1);
const STRK_USD = fromDecimalString('0.0595', RAY);

async function smoke() {
  const replay = await replaySmoke(NOW - 2);
  own(replay.db);
  return { ...replay, app: appFor(replay.db) };
}

describe('GET /v1/tokens/:address', () => {
  it('describes the indexed smoke launch', async () => {
    const { db, app } = await smoke();
    const [row] = await db.select().from(tokens);
    if (row === undefined) throw new Error('no token');
    const sqrt = 39134306155719917082824647253109379581231n;
    const priceQuote = memePriceRay(sqrt, false, 18, 18);

    // Any spelling of the address finds it.
    const { status, body } = await get(app, `/v1/tokens/${SMOKE_TOKEN.replace('0x0', '0x')}`);
    expect(status).toBe(200);
    expect(body.meta).toMatchObject({ network: 'sepolia', lag_seconds: 2 });
    expect(body.data).toMatchObject({
      token: SMOKE_TOKEN,
      name: 'Starkets Smoke',
      symbol: 'SMOKE',
      image: null,
      creator: DEPLOYER,
      quote: { address: STRK, symbol: 'STRK', kind: 'crypto' },
      price_quote: toDecimalString(priceQuote, RAY),
      price_usd: toDecimalString(mulDiv(priceQuote, STRK_USD, RAY), RAY),
      graduated: false,
      launched_at: row.launchedAt,
      tax_bps: 100,
      via_agent: false,
      position_id: '11418',
      initial_tick: 9490000,
      guard_seconds: 600,
      guard_ends_at: row.launchedAt + 600,
      payout_wallet: DEPLOYER,
      creator_wallet_bps: 5000,
      metadata: null,
      status: 'visible',
    });
    expect(body.data).not.toHaveProperty('stock');
  });

  it('token detail carries the launch pool key with fee = floor(tax_bps * 2^128 / 10000)', async () => {
    // The indexed smoke launch: the pool key the indexer stored from TokenLaunched.
    const { app } = await smoke();
    const memeFirst = BigInt(SMOKE_TOKEN) < BigInt(STRK);
    const { body } = await get(app, `/v1/tokens/${SMOKE_TOKEN}`);
    expect(body.data).toMatchObject({
      tax_bps: 100,
      meme_is_token0: memeFirst,
      pool_key: {
        token0: memeFirst ? SMOKE_TOKEN : STRK,
        token1: memeFirst ? STRK : SMOKE_TOKEN,
        fee: ((100n * 2n ** 128n) / 10_000n).toString(),
        tick_spacing: '1000',
        extension: ZERO_FELT,
      },
    });

    // Passthrough check only: `addToken` stores the floored fee itself, so this proves the API
    // serves the stored key exactly, a 38-digit fee included. The proof that the indexer stores
    // floor(tax_bps * 2^128 / 10000) is the smoke launch above.
    const db = await freshDb();
    await addToken(db, { address: T1, taxBps: 333 });
    const seeded = (await get(appFor(db), `/v1/tokens/${T1}`)).body.data as {
      pool_key: { fee: string };
    };
    expect(seeded).toMatchObject({ tax_bps: 333, meme_is_token0: false });
    expect(seeded.pool_key.fee).toBe('11331402818467250833330374427477881441');
    expect(BigInt(seeded.pool_key.fee)).toBe((333n * 2n ** 128n) / 10_000n);
  });

  it('is 404 for an address that is not a launch token', async () => {
    const app = appFor(await freshDb());
    const { status, body } = await get(app, `/v1/tokens/${felt(0xdead)}`);
    expect(status).toBe(404);
    expect(body).toEqual({
      error: { code: 'token_not_found', message: expect.stringMatching(/^[^;]+; [^;]+\.$/) },
    });
  });

  it('answers a hidden token with its status and without metadata', async () => {
    const db = await freshDb();
    await addToken(db, {
      address: T1,
      metadata: { description: 'gone', image: 'https://example.test/a.png' },
    });
    await moderate(db, T1, 'hidden');
    const app = appFor(db);
    const { status, body } = await get(app, `/v1/tokens/${T1}`);
    expect(status).toBe(200);
    expect(body.data).toMatchObject({ token: T1, status: 'hidden', metadata: null, image: null });
    expect((await get(app, '/v1/markets')).body.data).toEqual([]);
  });

  it('returns metadata with ipfs links on the gateway', async () => {
    const db = await freshDb();
    await addToken(db, {
      address: T1,
      metadata: {
        description: 'A token.',
        image: 'ipfs://bafyimg',
        website: 'https://example.test/',
        x: 'https://x.com/example',
      },
    });
    const { body } = await get(appFor(db), `/v1/tokens/${T1}`);
    expect(body.data).toMatchObject({
      image: 'https://gateway.test/ipfs/bafyimg',
      metadata: {
        description: 'A token.',
        image: 'https://gateway.test/ipfs/bafyimg',
        website: 'https://example.test/',
        x: 'https://x.com/example',
      },
    });
  });

  it('adds the stock badge, market state and reference deviation for a stock-paired token', async () => {
    const db = await freshDb();
    // AAPLon as token1 against USDC: 2^256 * 10^18 / ((2^128 * 62500)^2 * 10^6) = $256.
    const sqrt = Q128 * 62_500n;
    await addEntryPool(db, sqrt, true);
    await addSwap(db, { token: STOCK, pool: ENTRY_POOL, ts: NOW - DAY, sqrtRatio: sqrt });
    await addToken(db, { address: T1, quote: STOCK, sqrtRatio: Q128 });
    const fetchStub = hermes('25000000000');
    const app = appFor(db, { hermesFetch: fetchStub });
    const { body } = await get(app, `/v1/tokens/${T1}`);
    expect(body.data).toMatchObject({
      price_quote: '1',
      price_usd: '256',
      market_cap_usd: '256000000000',
      stock: {
        ticker: 'AAPL',
        provenance: PROVENANCE,
        market_state: {
          state: 'open',
          next_open: '2026-01-15T14:30:00.000Z',
          calendar_covered: true,
        },
        reference_price_usd: '250',
        reference_published_at: NOW - 2,
        deviation_pct: '2.4',
        deviation_warn: false,
      },
    });
    // The reference is cached: a second request does not ask Hermes again.
    await get(app, `/v1/tokens/${T1}`);
    expect(fetchStub.calls).toBe(1);
  });

  it('fails trades with internal_error rather than scale them in a quote of unknown decimals', async () => {
    const db = await freshDb();
    const unknownQuote = felt(0x0bad);
    await addToken(db, { address: T1, quote: unknownQuote });
    await addSwap(db, { token: T1, ts: NOW - HOUR });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { status, body } = await get(appFor(db), `/v1/tokens/${T1}/trades`);
      expect(status).toBe(500);
      expect(body).toMatchObject({ error: { code: 'internal_error' } });
      expect(String(error.mock.calls[0]?.[0])).toContain(
        `quote ${unknownQuote} has no config on sepolia`,
      );
    } finally {
      error.mockRestore();
    }
  });

  it('prices a stock-paired token from an entry pool that has no swap since its seed', async () => {
    const db = await freshDb();
    // The entry pool's seeded (initial) state is its only state: no swap has moved it, so it
    // is exact. AAPLon at $256, as above.
    const sqrt = Q128 * 62_500n;
    await addEntryPool(db, sqrt, true);
    await addToken(db, { address: T1, quote: STOCK, sqrtRatio: Q128 });
    // The indexer values the token's swaps from that same state: 1 AAPLon per meme at $256.
    const stockUsd = fromDecimalString('256', RAY);
    await addSwap(db, {
      token: T1,
      ts: NOW - HOUR,
      priceQuoteRay: RAY,
      priceUsdRay: mulDiv(RAY, stockUsd, RAY),
      sqrtRatio: Q128,
    });
    const app = appFor(db, { hermesFetch: hermes('25000000000') });

    const { body } = await get(app, `/v1/tokens/${T1}`);
    const [stored] = await db.select({ priceUsdRay: swaps.priceUsdRay }).from(swaps);
    expect(body.data).toMatchObject({
      price_quote: '1',
      price_usd: toDecimalString(stored?.priceUsdRay as bigint, RAY),
    });
    expect((body.data as { price_usd: string }).price_usd).toBe('256');
  });

  it('keeps answering when Hermes fails, and flags a year the calendar does not cover', async () => {
    const db = await freshDb();
    await addToken(db, { address: T1, quote: STOCK });
    const down = Object.assign(async () => new Response('', { status: 502 }), { calls: 0 });
    // Saturday 2028-01-15, 12:00 UTC: beyond the NYSE holiday tables.
    const later = Date.UTC(2028, 0, 15, 12) / 1000;
    await setIndexed(db, { cursorBlock: 1000, headBlock: 1000, updatedAt: later });
    const app = appFor(db, { hermesFetch: down, now: () => later * 1000 });
    const { status, body } = await get(app, `/v1/tokens/${T1}`);
    expect(status).toBe(200);
    expect((body.data as { stock: unknown }).stock).toMatchObject({
      market_state: { state: 'closed', reason: 'weekend', calendar_covered: false },
      reference_price_usd: null,
      reference_published_at: null,
      deviation_pct: null,
      deviation_warn: false,
    });
  });
});

describe('GET /v1/tokens/:address/trades', () => {
  it('lists the smoke trades newest first with exact amounts', async () => {
    const { db, app } = await smoke();
    const rows = await db
      .select()
      .from(swaps)
      .where(eq(swaps.token, SMOKE_TOKEN))
      .orderBy(desc(swaps.blockNumber));
    const { status, body } = await get(app, `/v1/tokens/${SMOKE_TOKEN}/trades`);
    expect(status).toBe(200);
    expect(body.data).toEqual(
      rows.map((r) => ({
        tx_hash: r.txHash,
        block_number: r.blockNumber,
        ts: r.ts,
        trader: DEPLOYER,
        side: r.side,
        meme_amount: toDecimalString(r.memeAmount, 10n ** 18n),
        quote_amount: toDecimalString(r.quoteAmount, 10n ** 18n),
        price_usd: toDecimalString(r.priceUsdRay, RAY),
        volume_usd: toDecimalString(r.volumeUsdRay, RAY),
        via_trade_router: r.viaTradeRouter,
      })),
    );
    // The sell and buy through the TradeRouter, then the dev buy inside the launch.
    expect(rows.map((r) => [r.side, r.viaTradeRouter])).toEqual([
      ['sell', true],
      ['buy', true],
      ['buy', false],
    ]);
  });

  it('pages through trades in chain order and keeps a 10^-12 price and 10^30 amount exact', async () => {
    const db = await freshDb();
    await addToken(db, { address: T1 });
    const hashes: string[] = [];
    for (let i = 0; i < 3; i++) {
      hashes.push(
        await addSwap(db, {
          token: T1,
          ts: NOW - 100 + i,
          block: 990,
          txIndex: i,
          priceUsdRay: 10n ** 15n,
          memeAmount: 10n ** 30n,
        }),
      );
    }
    const app = appFor(db);
    const first = await get(app, `/v1/tokens/${T1}/trades?limit=2`);
    expect((first.body.data as { tx_hash: string }[]).map((t) => t.tx_hash)).toEqual([
      hashes[2],
      hashes[1],
    ]);
    expect((first.body.data as Record<string, string>[])[0]).toMatchObject({
      price_usd: '0.000000000001',
      meme_amount: '1000000000000',
    });
    const cursor = (first.body.meta as { next_cursor: string }).next_cursor;
    const second = await get(app, `/v1/tokens/${T1}/trades?limit=2&cursor=${cursor}`);
    expect((second.body.data as { tx_hash: string }[]).map((t) => t.tx_hash)).toEqual([hashes[0]]);
  });
});

describe('GET /v1/tokens/:address/holders', () => {
  it('labels Ekubo Core as the pool and never lists the zero address', async () => {
    const { app } = await smoke();
    const { status, body } = await get(app, `/v1/tokens/${SMOKE_TOKEN}/holders`);
    expect(status).toBe(200);
    const holders = body.data as { account: string; amount: string; pct: string; label?: string }[];
    expect(holders.length).toBeGreaterThan(1);
    expect(holders.some((h) => /^0x0+$/.test(h.account))).toBe(false);
    expect(holders.find((h) => h.account === network.ekubo.core)).toMatchObject({ label: 'pool' });
    expect(holders.find((h) => h.account === DEPLOYER)).not.toHaveProperty('label');
    const amounts = holders.map((h) => fromDecimalString(h.amount, 10n ** 18n));
    expect([...amounts].sort((a, b) => (a < b ? 1 : -1))).toEqual(amounts);
  });

  it('labels protocol accounts and gives each share of the unburned supply', async () => {
    const db = await freshDb();
    await addToken(db, { address: T1, burned: 5n * 10n ** 26n });
    await addBalance(db, T1, network.launcher, 25n * 10n ** 25n);
    await addBalance(db, T1, network.tradeRouter, 10n ** 18n);
    await addBalance(db, T1, felt(0xabc), 0n);
    const { body } = await get(appFor(db), `/v1/tokens/${T1}/holders?limit=100`);
    expect(body.data).toEqual([
      { account: network.launcher, amount: '250000000', pct: '50', label: 'launcher' },
      { account: network.tradeRouter, amount: '1', pct: '0', label: 'trade_router' },
    ]);
  });
});

describe('GET /v1/tokens/:address/ohlc', () => {
  const B = NOW - (NOW % HOUR) - 10 * HOUR;

  async function charted() {
    const db = await freshDb();
    await addToken(db, { address: T1 });
    await addCandle(db, {
      token: T1,
      bucketStart: B,
      open: 10n ** 15n,
      high: 3n * 10n ** 15n,
      low: 10n ** 15n,
      close: 2n * 10n ** 15n,
      volume: RAY,
      trades: 4,
    });
    // Three silent hours, then one more trade.
    await addCandle(db, { token: T1, bucketStart: B + 4 * HOUR, close: 5n * 10n ** 15n });
    return appFor(db);
  }

  it('fills a 3-hour silence with the previous close and omits buckets before the first trade', async () => {
    const app = await charted();
    const { status, body } = await get(
      app,
      `/v1/tokens/${T1}/ohlc?interval=1h&from=${B - 2 * HOUR}&to=${B + 4 * HOUR}`,
    );
    expect(status).toBe(200);
    const flat = (t: number) => ({
      t,
      open: '0.000000000002',
      high: '0.000000000002',
      low: '0.000000000002',
      close: '0.000000000002',
      volume: '0',
      trades: 0,
    });
    expect(body.data).toEqual([
      {
        t: B,
        open: '0.000000000001',
        high: '0.000000000003',
        low: '0.000000000001',
        close: '0.000000000002',
        volume: '1',
        trades: 4,
      },
      flat(B + HOUR),
      flat(B + 2 * HOUR),
      flat(B + 3 * HOUR),
      {
        t: B + 4 * HOUR,
        open: '0.000000000005',
        high: '0.000000000005',
        low: '0.000000000005',
        close: '0.000000000005',
        volume: '0',
        trades: 1,
      },
    ]);
  });

  it('seeds a range that starts in a silence from the candle before it', async () => {
    const app = await charted();
    const { body } = await get(
      app,
      `/v1/tokens/${T1}/ohlc?interval=1h&from=${B + 2 * HOUR}&to=${B + 2 * HOUR}`,
    );
    expect(body.data).toEqual([
      {
        t: B + 2 * HOUR,
        open: '0.000000000002',
        high: '0.000000000002',
        low: '0.000000000002',
        close: '0.000000000002',
        volume: '0',
        trades: 0,
      },
    ]);
  });

  it('refuses from after to, more than 1500 buckets and unknown intervals with 400', async () => {
    const app = await charted();
    const base = `/v1/tokens/${T1}/ohlc`;
    const from = await get(app, `${base}?interval=1h&from=${B + 1}&to=${B}`);
    expect(from.status).toBe(400);
    expect(from.body).toMatchObject({ error: { code: 'invalid_range' } });
    // 1501 one-minute buckets, then exactly 1500.
    const wide = await get(app, `${base}?interval=1m&from=${B}&to=${B + 1500 * 60}`);
    expect(wide.status).toBe(400);
    expect(wide.body).toMatchObject({ error: { code: 'invalid_range' } });
    expect((await get(app, `${base}?interval=1m&from=${B}&to=${B + 1499 * 60}`)).status).toBe(200);
    const unknown = await get(app, `${base}?interval=2h&from=${B}&to=${B}`);
    expect(unknown.status).toBe(400);
    expect(unknown.body).toMatchObject({ error: { code: 'invalid_parameter' } });
  });

  it('defaults to 300 hourly USD buckets up to now', async () => {
    const app = await charted();
    const { status, body } = await get(app, `/v1/tokens/${T1}/ohlc`);
    expect(status).toBe(200);
    const series = body.data as { t: number }[];
    expect(series[0]?.t).toBe(B);
    expect(series.at(-1)?.t).toBe(NOW - (NOW % HOUR));
  });
});

describe('GET /v1/tokens/:address/earnings', () => {
  it('totals the smoke collection and claim exactly', async () => {
    const { db, app } = await smoke();
    const [fee] = await db.select().from(feeCollections);
    const [claim] = await db.select().from(claims);
    if (fee === undefined || claim === undefined) throw new Error('no collection or claim');
    const meme18 = (v: bigint) => toDecimalString(v, 10n ** 18n);
    const { status, body } = await get(app, `/v1/tokens/${SMOKE_TOKEN}/earnings`);
    expect(status).toBe(200);
    expect(body.data).toEqual({
      quote: { address: STRK, symbol: 'STRK', kind: 'crypto' },
      collected: {
        creator_meme: meme18(fee.creatorMeme),
        burn_meme: meme18(fee.burnMeme),
        creator_quote: meme18(fee.creatorQuote),
        creator_buyback_quote: meme18(fee.creatorBuybackQuote),
        protocol_quote: meme18(fee.protocolQuote),
        collections: 1,
      },
      claimed: { quote: meme18(claim.quoteAmount), meme: meme18(claim.memeAmount), claims: 1 },
      claimable: {
        quote: meme18(fee.creatorQuote - claim.quoteAmount),
        meme: meme18(fee.creatorMeme - claim.memeAmount),
      },
      buyback_burns: [],
      burned: expect.any(String),
    });
  });

  it('is 404 for an unknown token', async () => {
    const app = appFor(await freshDb());
    expect((await get(app, `/v1/tokens/${T1}/earnings`)).status).toBe(404);
    expect((await get(app, `/v1/tokens/${T1}/trades`)).status).toBe(404);
    expect((await get(app, `/v1/tokens/${T1}/holders`)).status).toBe(404);
    expect((await get(app, `/v1/tokens/${T1}/ohlc`)).status).toBe(404);
  });
});
