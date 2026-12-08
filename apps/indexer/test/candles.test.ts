import { type ClosableDb, candles, createTestDb } from '@starkets/db';
import { afterEach, describe, expect, it } from 'vitest';
import {
  bucketStart,
  type CandleRow,
  type CandleTrade,
  foldCandles,
  upsertCandles,
} from '../src/handlers/candles.ts';
import { felt } from './fake-rpc.ts';

const TOKEN = felt(0x70c3);
const OTHER = felt(0x70c4);
// 2025-12-06T05:46:40Z: 40 s into its minute, 2800 s into its hour, 20800 s into its day.
const T0 = 1_765_000_000;

const dbs: ClosableDb[] = [];
afterEach(async () => {
  await Promise.all(dbs.splice(0).map((db) => db.close()));
});

const trade = (ts: number, price: bigint, volume: bigint, token = TOKEN): CandleTrade => ({
  token,
  ts,
  priceQuoteRay: price,
  priceUsdRay: price * 2n,
  volumeQuoteRay: volume,
  volumeUsdRay: volume * 2n,
});

const byKey = (a: CandleRow, b: CandleRow) =>
  `${a.token}${a.currency}${a.interval}${a.bucketStart}`.localeCompare(
    `${b.token}${b.currency}${b.interval}${b.bucketStart}`,
  );

describe('bucketStart', () => {
  it('floors a timestamp to the start of its UTC bucket', () => {
    expect(bucketStart(T0, '1m')).toBe(T0 - 40);
    expect(bucketStart(T0 + 59, '1m')).toBe(T0 + 20);
    expect(bucketStart(T0, '5m')).toBe(T0 - 100);
    expect(bucketStart(T0, '15m')).toBe(T0 - 100);
    expect(bucketStart(T0, '1h')).toBe(T0 - 2_800);
    expect(bucketStart(T0, '4h')).toBe(T0 - 6_400);
    expect(bucketStart(T0, '1d')).toBe(T0 - 20_800);
  });
});

describe('upsertCandles', () => {
  it('opens a bucket with its first trade and closes it with its latest, in both currencies', async () => {
    const db = await createTestDb();
    dbs.push(db);
    const trades = [trade(T0, 50n, 7n), trade(T0 + 5, 90n, 1n), trade(T0 + 10, 30n, 2n)];

    await db.transaction(async (tx) => {
      for (const t of trades) await upsertCandles(tx, t);
    });

    const rows = await db.select().from(candles);
    expect(rows).toHaveLength(12);
    const minute = rows.filter((r) => r.interval === '1m');
    expect(minute.sort(byKey)).toEqual([
      {
        token: TOKEN,
        currency: 'quote',
        interval: '1m',
        bucketStart: bucketStart(T0, '1m'),
        openRay: 50n,
        highRay: 90n,
        lowRay: 30n,
        closeRay: 30n,
        volumeRay: 10n,
        trades: 3,
      },
      {
        token: TOKEN,
        currency: 'usd',
        interval: '1m',
        bucketStart: bucketStart(T0, '1m'),
        openRay: 100n,
        highRay: 180n,
        lowRay: 60n,
        closeRay: 60n,
        volumeRay: 20n,
        trades: 3,
      },
    ]);
  });
});

describe('foldCandles', () => {
  it('leaves exactly what upserting the same trades in chain order leaves', async () => {
    const db = await createTestDb();
    dbs.push(db);
    // Spans minute, hour and day buckets, two tokens, and a price past 2^128.
    const huge = 2n ** 200n;
    const trades = [
      trade(T0, 5n, 1n),
      trade(T0 + 30, huge, 2n ** 130n),
      trade(T0 + 61, 4n, 3n, OTHER),
      trade(T0 + 3_000, 1n, 1n),
      trade(T0 + 3_000, 9n, 0n),
      trade(T0 + 90_000, 6n, 5n),
      trade(T0 + 90_001, 2n, 5n, OTHER),
    ];

    await db.transaction(async (tx) => {
      for (const t of trades) await upsertCandles(tx, t);
    });

    const stored = (await db.select().from(candles)).sort(byKey);
    expect(foldCandles(trades).sort(byKey)).toEqual(stored);
    expect(stored.find((r) => r.interval === '1d' && r.currency === 'quote')?.highRay).toBe(huge);
  });
});
