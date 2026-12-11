/**
 * Points epochs for traders and creators: rates, the per-swap $1 threshold, the daily trader cap,
 * which pools count, exact amounts, completeness, idempotency and rollback.
 */
import { pointsLedger, swaps, ZERO_FELT } from '@starkets/db';
import { gt } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import {
  createPointsRollbackHandler,
  PointsForkUnknownError,
  runPointsEpochs,
} from '../src/points.ts';
import { deleteAbove } from '../src/reorg.ts';
import { felt } from './fake-rpc.ts';
import {
  addPool,
  addSwap,
  blockAt,
  CREATOR,
  DAY,
  ENTRY_POOL,
  HOUR,
  indexedTo,
  ledger,
  network,
  PAYOUT,
  REFERENCE_POOL,
  STOCK,
  seededDb,
  storeBlock,
  T0,
  TOKEN,
  totalMicro,
  USDC,
  usd,
} from './points-seed.ts';

const ALICE = felt(0xa11ce);
const BOB = felt(0xb0b);
const CAROL = felt(0xca401);
const MAX_POINTS_MICRO = 10n ** 38n - 1n;

describe('trader Points', () => {
  it('gives one point per dollar of launch-pool volume and nothing for a swap under $1', async () => {
    const db = await seededDb();
    await addSwap(db, { ts: T0 + 10, trader: ALICE, volumeUsdRay: usd('1000') });
    await addSwap(db, { ts: T0 + 20, trader: ALICE, volumeUsdRay: usd('234.56') });
    await addSwap(db, { ts: T0 + 30, trader: ALICE, volumeUsdRay: usd('0.99') });
    await addSwap(db, { ts: T0 + 40, trader: BOB, volumeUsdRay: usd('0.50') });
    await addSwap(db, { ts: T0 + 50, trader: CAROL, volumeUsdRay: usd('1') });
    await indexedTo(db, T0 + HOUR);

    expect(await runPointsEpochs(db, network, T0 + HOUR)).toBe(1);
    expect(await ledger(db)).toEqual(
      [
        // Creator Points have no per-swap threshold: 0.2 x 1237.05.
        `${CREATOR} creator 0 ${TOKEN} 247410000`,
        `${ALICE} trader 0 volume 1234560000`,
        // Exactly $1 is not under $1.
        `${CAROL} trader 0 volume 1000000`,
      ].sort(),
    );
  });

  it('caps $30,000 of one UTC day at 25,000 across its epochs, and starts afresh the next day', async () => {
    const db = await seededDb();
    for (const hour of [0, 1, 2]) {
      await addSwap(db, { ts: T0 + hour * HOUR + 60, trader: ALICE, volumeUsdRay: usd('10000') });
    }
    await addSwap(db, { ts: T0 + 2 * HOUR + 90, trader: BOB, volumeUsdRay: usd('100') });
    await addSwap(db, { ts: T0 + DAY + 60, trader: ALICE, volumeUsdRay: usd('1000') });
    await indexedTo(db, T0 + DAY + HOUR);

    expect(await runPointsEpochs(db, network, T0 + DAY + HOUR)).toBe(4);
    const trader = (await ledger(db)).filter((r) => r.includes(' trader '));
    expect(trader).toEqual(
      [
        `${ALICE} trader 0 volume 10000000000`,
        `${ALICE} trader 3600 volume 10000000000`,
        `${ALICE} trader 7200 volume 5000000000`,
        `${ALICE} trader ${DAY} volume 1000000000`,
        `${BOB} trader 7200 volume 100000000`,
      ].sort(),
    );
  });

  it('stops between epochs once its signal aborts, leaving the rest for the next run', async () => {
    const db = await seededDb();
    for (const hour of [0, 1, 2]) {
      await addSwap(db, { ts: T0 + hour * HOUR + 60, trader: ALICE, volumeUsdRay: usd('100') });
    }
    await indexedTo(db, T0 + 3 * HOUR);
    const stop = new AbortController();
    const transaction = db.transaction.bind(db);
    let epochs = 0;
    vi.spyOn(db, 'transaction').mockImplementation(async (fn, config) => {
      const result = await transaction(fn, config);
      epochs += 1;
      if (epochs === 1) stop.abort();
      return result;
    });

    expect(await runPointsEpochs(db, network, T0 + 3 * HOUR, stop.signal)).toBe(1);
    expect(epochs).toBe(1);
    vi.restoreAllMocks();
    expect(await runPointsEpochs(db, network, T0 + 3 * HOUR)).toBe(2);
  });

  it('counts launch pools only: reference and entry pool swaps give nothing', async () => {
    const db = await seededDb();
    await addPool(db, ENTRY_POOL, 'entry');
    await addSwap(db, {
      ts: T0 + 10,
      trader: ALICE,
      volumeUsdRay: usd('500'),
      pool: REFERENCE_POOL,
      token: USDC,
    });
    await addSwap(db, {
      ts: T0 + 20,
      trader: ALICE,
      volumeUsdRay: usd('500'),
      pool: ENTRY_POOL,
      token: STOCK,
    });
    await indexedTo(db, T0 + HOUR);

    expect(await runPointsEpochs(db, network, T0 + HOUR)).toBe(0);
    expect(await ledger(db)).toEqual([]);
  });

  it('gives an unknown sender nothing, while the creator still counts its volume', async () => {
    const db = await seededDb();
    await addSwap(db, { ts: T0 + 10, trader: ZERO_FELT, volumeUsdRay: usd('100') });
    await indexedTo(db, T0 + HOUR);

    await runPointsEpochs(db, network, T0 + HOUR);
    expect(await ledger(db)).toEqual([`${CREATOR} creator 0 ${TOKEN} 20000000`]);
  });
});

describe('creator Points', () => {
  it('gives 0.2 per dollar traded on created tokens and leaves out self-trades', async () => {
    const db = await seededDb();
    await addSwap(db, { ts: T0 + 10, trader: ALICE, volumeUsdRay: usd('1000') });
    await addSwap(db, { ts: T0 + 20, trader: CREATOR, volumeUsdRay: usd('5000') });
    await indexedTo(db, T0 + HOUR);

    await runPointsEpochs(db, network, T0 + HOUR);
    expect(await ledger(db)).toEqual(
      [
        `${ALICE} trader 0 volume 1000000000`,
        // The creator trading its own token is a trader like any other, but not a creator.
        `${CREATOR} trader 0 volume 5000000000`,
        `${CREATOR} creator 0 ${TOKEN} 200000000`,
      ].sort(),
    );
  });

  it('leaves out swaps by the token payout wallet as self-trades too', async () => {
    const db = await seededDb();
    await addSwap(db, { ts: T0 + 10, trader: ALICE, volumeUsdRay: usd('100') });
    await addSwap(db, { ts: T0 + 20, trader: PAYOUT, volumeUsdRay: usd('9000') });
    await indexedTo(db, T0 + HOUR);

    await runPointsEpochs(db, network, T0 + HOUR);
    expect(await ledger(db)).toEqual(
      [
        `${ALICE} trader 0 volume 100000000`,
        `${PAYOUT} trader 0 volume 9000000000`,
        `${CREATOR} creator 0 ${TOKEN} 20000000`,
      ].sort(),
    );
  });
});

describe('exact amounts', () => {
  it('sums an epoch in RAY and floors once', async () => {
    const db = await seededDb();
    // Floored per swap, each would be 1.000000; summed first, the pair is 2.000001.
    await addSwap(db, { ts: T0 + 10, trader: ALICE, volumeUsdRay: usd('1.0000005') });
    await addSwap(db, { ts: T0 + 20, trader: ALICE, volumeUsdRay: usd('1.0000005') });
    await indexedTo(db, T0 + HOUR);

    await runPointsEpochs(db, network, T0 + HOUR);
    expect(await totalMicro(db, ALICE, 'trader')).toBe(2_000_001n);
  });

  it('keeps a u128-scale volume exact, and caps the trader as usual', async () => {
    const db = await seededDb();
    await addSwap(db, { ts: T0 + 10, trader: ALICE, volumeUsdRay: 2n ** 128n - 1n });
    await indexedTo(db, T0 + HOUR);

    await runPointsEpochs(db, network, T0 + HOUR);
    // floor((2^128 - 1) x 200000 / 10^27) micro-points.
    expect(await totalMicro(db, CREATOR, 'creator')).toBe(68_056_473_384_187_692n);
    expect(await totalMicro(db, ALICE, 'trader')).toBe(25_000n * 1_000_000n);
  });

  it('holds an amount beyond numeric(38,6) at its largest value instead of failing the epoch', async () => {
    const db = await seededDb();
    // $10^43 of volume: 2 x 10^48 creator micro-points, past the column's 10^38.
    await addSwap(db, { ts: T0 + 10, trader: ALICE, volumeUsdRay: 10n ** 70n });
    await indexedTo(db, T0 + HOUR);

    expect(await runPointsEpochs(db, network, T0 + HOUR)).toBe(1);
    expect(await totalMicro(db, CREATOR, 'creator')).toBe(MAX_POINTS_MICRO);
  });
});

describe('epochs', () => {
  it('computes complete hours only, and never past the indexed cursor', async () => {
    const db = await seededDb();
    await addSwap(db, { ts: T0 + 10, trader: ALICE, volumeUsdRay: usd('10') });
    await addSwap(db, { ts: T0 + HOUR + 10, trader: ALICE, volumeUsdRay: usd('20') });

    // Nothing is indexed yet.
    expect(await runPointsEpochs(db, network, T0 + 2 * HOUR)).toBe(0);

    // Indexed to mid hour 1: the caller's bound is later, the cursor decides.
    await indexedTo(db, T0 + HOUR + 1800);
    expect(await runPointsEpochs(db, network, T0 + 2 * HOUR)).toBe(1);
    // Hour 1 ends exactly at the bound, so it is complete; the caller's earlier bound wins.
    await indexedTo(db, T0 + 3 * HOUR);
    expect(await runPointsEpochs(db, network, T0 + 2 * HOUR - 1)).toBe(0);
    expect(await runPointsEpochs(db, network, T0 + 2 * HOUR)).toBe(1);
    expect(await ledger(db)).toEqual(
      [
        `${ALICE} trader 0 volume 10000000`,
        `${ALICE} trader 3600 volume 20000000`,
        `${CREATOR} creator 0 ${TOKEN} 2000000`,
        `${CREATOR} creator 3600 ${TOKEN} 4000000`,
      ].sort(),
    );
  });

  it('skips quiet hours and counts only the epochs it wrote', async () => {
    const db = await seededDb();
    await addSwap(db, { ts: T0 + 10, trader: ALICE, volumeUsdRay: usd('10') });
    await addSwap(db, { ts: T0 + 5 * HOUR + 10, trader: BOB, volumeUsdRay: usd('10') });
    await indexedTo(db, T0 + 8 * HOUR);

    expect(await runPointsEpochs(db, network, T0 + 8 * HOUR)).toBe(2);
  });

  it('writes nothing new when run twice', async () => {
    const db = await seededDb();
    await addSwap(db, { ts: T0 + 10, trader: ALICE, volumeUsdRay: usd('10') });
    await addSwap(db, { ts: T0 + HOUR + 10, trader: BOB, volumeUsdRay: usd('10') });
    await indexedTo(db, T0 + 4 * HOUR);

    expect(await runPointsEpochs(db, network, T0 + 4 * HOUR)).toBe(2);
    const first = await ledger(db);
    expect(await runPointsEpochs(db, network, T0 + 4 * HOUR)).toBe(0);
    expect(await ledger(db)).toEqual(first);
  });
});

describe('rollback', () => {
  async function rollBackTo(db: Awaited<ReturnType<typeof seededDb>>, forkTs: number) {
    const fork = await storeBlock(db, forkTs);
    await db.transaction(async (tx) => {
      await deleteAbove(tx, fork.number);
      await createPointsRollbackHandler().rebuild(tx, fork.number);
    });
    await indexedTo(db, forkTs);
  }

  const day = [
    { ts: T0 + 100, trader: ALICE, volumeUsdRay: usd('10000') },
    { ts: T0 + HOUR + 100, trader: ALICE, volumeUsdRay: usd('10000') },
    { ts: T0 + 2 * HOUR + 100, trader: ALICE, volumeUsdRay: usd('10000') },
    { ts: T0 + 2 * HOUR + 200, trader: CAROL, volumeUsdRay: usd('42.42') },
    { ts: T0 + 3 * HOUR + 100, trader: BOB, volumeUsdRay: usd('7') },
  ];

  it('deletes epochs from the fork block hour on, and a rerun gives the same totals', async () => {
    const db = await seededDb();
    for (const s of day) await addSwap(db, s);
    await indexedTo(db, T0 + 4 * HOUR);
    expect(await runPointsEpochs(db, network, T0 + 4 * HOUR)).toBe(4);
    const before = await ledger(db);

    // The fork block sits in hour 1, so hours 1 to 3 go, hour 1 included: its swap is kept,
    // but its epoch may have counted rows the fork removes.
    const forkTs = T0 + HOUR + 500;
    await rollBackTo(db, forkTs);
    expect(
      await db
        .select()
        .from(swaps)
        .where(gt(swaps.blockNumber, blockAt(forkTs))),
    ).toEqual([]);
    const epochs = new Set((await db.select().from(pointsLedger)).map((r) => r.epochStart));
    expect([...epochs]).toEqual([T0]);

    // Hour 1 is not complete at the fork block: nothing to compute yet.
    expect(await runPointsEpochs(db, network, T0 + 4 * HOUR)).toBe(0);

    // The same chain is indexed again; the cap of hour 2 is read from hours 0 and 1 again.
    for (const s of day.filter((r) => r.ts > forkTs)) await addSwap(db, s);
    await indexedTo(db, T0 + 4 * HOUR);
    expect(await runPointsEpochs(db, network, T0 + 4 * HOUR)).toBe(3);
    expect(await ledger(db)).toEqual(before);
  });

  it('aborts the rollback, keeping the ledger, when the fork block is not stored', async () => {
    const db = await seededDb();
    for (const s of day) await addSwap(db, s);
    await indexedTo(db, T0 + 4 * HOUR);
    await runPointsEpochs(db, network, T0 + 4 * HOUR);
    const before = await ledger(db);

    const missing = blockAt(T0) - 500;
    await expect(
      db.transaction((tx) => createPointsRollbackHandler().rebuild(tx, missing)),
    ).rejects.toThrow(PointsForkUnknownError);
    expect(await ledger(db)).toEqual(before);
  });

  it('follows no contract', async () => {
    const handler = createPointsRollbackHandler();
    expect(handler.addresses()).toEqual([]);
  });
});
