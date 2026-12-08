/**
 * LP Points: twelve samples an hour of in-range liquidity value in the official entry pool, paid
 * to the NFT's owner at each sample.
 */
import {
  NETWORK_CONFIGS,
  type PoolKey,
  RAY,
  resolveNetwork,
  tickToSqrtRatio,
} from '@starkets/chain';
import { ZERO_FELT } from '@starkets/db';
import { describe, expect, it } from 'vitest';
import { createPointsRollbackHandler, runPointsEpochs } from '../src/points.ts';
import { entryPools, lpEntries, type PoolState, rangeValueUsdRay } from '../src/points-lp.ts';
import { poolQuoteUsdRay } from '../src/pool-quote.ts';
import { deleteAbove } from '../src/reorg.ts';
import { felt } from './fake-rpc.ts';
import {
  addPool,
  addPositionTransfer,
  addPositionUpdate,
  addSwap,
  blockAt,
  DAY,
  ENTRY_POOL,
  HOUR,
  indexedTo,
  LAUNCH_POOL,
  ledger,
  network,
  STOCK,
  seededDb,
  storeBlock,
  T0,
  USDC,
} from './points-seed.ts';

const ALICE = felt(0xa11ce);
const BOB = felt(0xb0b);
const Q128 = 2n ** 128n;
/** About $1,000 over ticks -1000..1000 at tick 0, where one raw stock unit is worth $10^-6. */
const L = 10n ** 12n;
const NARROW = { lower: -1000n, upper: 1000n };
const WIDE = { lower: -2000n, upper: 2000n };

const ENTRY_KEY_TEMPLATE: PoolKey = {
  token0: USDC,
  token1: STOCK,
  fee: 0n,
  tickSpacing: 1000n,
  extension: ZERO_FELT,
};
const pq = entryPools(network).get(ENTRY_POOL);
if (pq === undefined) throw new Error('no entry pool');
const AT_ZERO: PoolState = { sqrtRatio: Q128, tick: 0n, block: blockAt(T0 - DAY) };
const stockUsd = poolQuoteUsdRay(pq, Q128);
const valueAtZero = (range: { lower: bigint; upper: bigint }) =>
  rangeValueUsdRay(pq, L, range.lower, range.upper, AT_ZERO, stockUsd);
/** Micro-points for `samples` samples worth `valueRay` each: the hourly mean, floored once. */
const lpMicro = (samples: bigint, valueRay: bigint) =>
  (samples * valueRay * 1_000_000n) / (12n * RAY);

/** A database whose entry pool was initialised at tick 0 a day before `T0`. */
async function entryDb() {
  const db = await seededDb();
  await addPool(db, ENTRY_POOL, 'entry', {
    initialSqrtRatio: Q128,
    initialTick: 0n,
    createdBlock: AT_ZERO.block,
    sqrtRatio: Q128,
    tick: 0n,
    liquidity: 0n,
    updatedBlock: AT_ZERO.block,
  });
  return db;
}

/**
 * Mints NFT `id` to `owner` and deposits `liquidity` over `range`, both at `ts`. The default is
 * before the window of the first mark `T0`, so the position counts from that mark on.
 */
async function openPosition(
  db: Awaited<ReturnType<typeof seededDb>>,
  id: bigint,
  owner: string,
  range: { lower: bigint; upper: bigint },
  ts = T0 - 400,
  liquidity = L,
) {
  await addPositionTransfer(db, { ts, positionId: id, from: ZERO_FELT, to: owner });
  await addPositionUpdate(db, { ts, positionId: id, ...range, delta: liquidity });
}

describe('rangeValueUsdRay', () => {
  it('values both tokens in USD: about $999.75 for this position at tick 0', () => {
    const v = valueAtZero(NARROW);
    expect(v > 999_740n * (RAY / 1000n) && v < 999_760n * (RAY / 1000n)).toBe(true);
  });

  // Hand-computed: amounts from the X128 formulas at the library's bound sqrt ratios
  // (tickToSqrtRatio of each tick), each floored, then (stock x $100 + USDC x $1), floored once.
  // Every range sits off-centre, so one token dominates and a token0/token1 mix-up shows.
  describe('off-centre ranges, stock as token1 (USDC/stock pool, stock at $100)', () => {
    const at: PoolState = { sqrtRatio: 10n ** 5n * Q128, tick: 23_025_862n, block: 1 };
    const value = (lower: bigint, upper: bigint) =>
      rangeValueUsdRay(pq, 10n ** 15n, lower, upper, at, 100n * RAY);

    it('near the lower bound: mostly USDC', () => {
      // 459.781984 USDC + 0.292692813560352078 stock.
      expect(value(23_020_000n, 23_120_000n)).toBe(489_051265356035207800000000000n);
    });

    it('near the upper bound: mostly stock', () => {
      // 20.666390 USDC + 4.680063264707219786 stock.
      expect(value(22_930_000n, 23_030_000n)).toBe(488_672716470721978600000000000n);
    });

    it('is 0 with the price below or above the range', () => {
      expect(value(23_100_000n, 23_200_000n)).toBe(0n);
      expect(value(22_900_000n, 23_000_000n)).toBe(0n);
    });
  });

  describe('off-centre ranges, stock as token0 (stock/USDC pool, stock at $100)', () => {
    const LOW_STOCK = `0x01${'ab'.repeat(31)}`;
    const key: PoolKey = { ...ENTRY_KEY_TEMPLATE, token0: LOW_STOCK, token1: USDC };
    const [template] = NETWORK_CONFIGS.mainnet.stocks;
    if (template === undefined) throw new Error('mainnet lists no stock');
    const flipped = resolveNetwork(
      { ...NETWORK_CONFIGS.sepolia, stocks: [{ ...template, address: LOW_STOCK, entryPool: key }] },
      {},
    );
    const [stockFirst] = entryPools(flipped).values();
    if (stockFirst === undefined || !stockFirst.quoteIsToken0) throw new Error('no token0 stock');
    const at: PoolState = { sqrtRatio: Q128 / 10n ** 5n, tick: -23_025_863n, block: 1 };
    const value = (lower: bigint, upper: bigint) =>
      rangeValueUsdRay(stockFirst, 10n ** 15n, lower, upper, at, 100n * RAY);

    it('near the lower bound: mostly stock', () => {
      // 4.680063264707234798 stock + 20.666390 USDC.
      expect(value(-23_030_000n, -22_930_000n)).toBe(488_672716470723479800000000000n);
    });

    it('near the upper bound: mostly USDC', () => {
      // 0.292692813560344715 stock + 459.781984 USDC.
      expect(value(-23_120_000n, -23_020_000n)).toBe(489_051265356034471500000000000n);
    });

    it('is 0 with the price below or above the range', () => {
      expect(value(-23_000_000n, -22_900_000n)).toBe(0n);
      expect(value(-23_200_000n, -23_100_000n)).toBe(0n);
    });
  });

  it('is in range from the lower tick up to, not including, the upper tick', () => {
    const at = (tick: bigint): PoolState => ({
      ...AT_ZERO,
      tick,
      sqrtRatio: tickToSqrtRatio(tick),
    });
    const value = (tick: bigint) => rangeValueUsdRay(pq, L, -1000n, 1000n, at(tick), stockUsd);
    expect(value(-1000n) > 0n).toBe(true);
    expect(value(999n) > 0n).toBe(true);
    expect(value(1000n)).toBe(0n);
    expect(value(-1001n)).toBe(0n);
  });
});

describe('LP Points', () => {
  it('gives half the points to a position in range for half the samples', async () => {
    const db = await entryDb();
    await openPosition(db, 1n, ALICE, NARROW);
    // Out of range from the mark at +1800 on: six samples in, six out.
    await addSwap(db, {
      ts: T0 + 1750,
      trader: BOB,
      volumeUsdRay: RAY,
      pool: ENTRY_POOL,
      token: STOCK,
      sqrtRatio: tickToSqrtRatio(5000n),
      tick: 5000n,
    });
    await indexedTo(db, T0 + HOUR);

    expect(await runPointsEpochs(db, network, T0 + HOUR)).toBe(1);
    // Stock trading in the entry pool earns no trader Points.
    expect(await ledger(db)).toEqual([`${ALICE} lp 0 1 ${lpMicro(6n, valueAtZero(NARROW))}`]);
  });

  it('splits an owner change mid-hour by the samples each owner held', async () => {
    const db = await entryDb();
    await openPosition(db, 1n, ALICE, NARROW);
    await addPositionTransfer(db, { ts: T0 + 1700, positionId: 1n, from: ALICE, to: BOB });
    await indexedTo(db, T0 + HOUR);

    await runPointsEpochs(db, network, T0 + HOUR);
    const half = lpMicro(6n, valueAtZero(NARROW));
    expect(await ledger(db)).toEqual([`${ALICE} lp 0 1 ${half}`, `${BOB} lp 0 1 ${half}`].sort());
  });

  it('sums the ranges of one NFT under its position id', async () => {
    const db = await entryDb();
    await openPosition(db, 7n, ALICE, NARROW);
    await addPositionUpdate(db, { ts: T0 - 350, positionId: 7n, ...WIDE, delta: L });
    await indexedTo(db, T0 + HOUR);

    await runPointsEpochs(db, network, T0 + HOUR);
    const both = valueAtZero(NARROW) + valueAtZero(WIDE);
    expect(await ledger(db)).toEqual([`${ALICE} lp 0 7 ${lpMicro(12n, both)}`]);
  });

  it('counts a deposit only from the sample after the window it falls in', async () => {
    const db = await entryDb();
    // Stamped +1800: in the window [1800, 2100) of the mark +2100, so it counts from +2400 on.
    await openPosition(db, 1n, ALICE, NARROW, T0 + 1800);
    await indexedTo(db, T0 + HOUR);

    await runPointsEpochs(db, network, T0 + HOUR);
    expect(await ledger(db)).toEqual([`${ALICE} lp 0 1 ${lpMicro(4n, valueAtZero(NARROW))}`]);
  });

  it('gives nothing for liquidity deposited at m - 1 and withdrawn at m + 1', async () => {
    const db = await entryDb();
    await openPosition(db, 1n, ALICE, NARROW, T0 + 1799);
    await addPositionUpdate(db, { ts: T0 + 1801, positionId: 1n, ...NARROW, delta: -L });
    await indexedTo(db, T0 + HOUR);

    expect(await runPointsEpochs(db, network, T0 + HOUR)).toBe(0);
    expect(await ledger(db)).toEqual([]);
  });

  it('gives a steady position every sample', async () => {
    const db = await entryDb();
    await openPosition(db, 1n, ALICE, NARROW);
    await indexedTo(db, T0 + HOUR);

    await runPointsEpochs(db, network, T0 + HOUR);
    expect(await ledger(db)).toEqual([`${ALICE} lp 0 1 ${lpMicro(12n, valueAtZero(NARROW))}`]);
  });

  it('counts a withdrawal inside a window against that sample, even if redeposited', async () => {
    const db = await entryDb();
    await openPosition(db, 1n, ALICE, NARROW);
    // Half out and back in within [1500, 1800): the mark +1800 sees half, every other mark all.
    await addPositionUpdate(db, { ts: T0 + 1650, positionId: 1n, ...NARROW, delta: -L / 2n });
    await addPositionUpdate(db, { ts: T0 + 1700, positionId: 1n, ...NARROW, delta: L / 2n });
    await indexedTo(db, T0 + HOUR);

    await runPointsEpochs(db, network, T0 + HOUR);
    const half = rangeValueUsdRay(pq, L / 2n, NARROW.lower, NARROW.upper, AT_ZERO, stockUsd);
    const micro = lpMicro(1n, 11n * valueAtZero(NARROW) + half);
    expect(await ledger(db)).toEqual([`${ALICE} lp 0 1 ${micro}`]);
  });

  it('keeps the prior liquidity when a deposit is withdrawn again inside one window', async () => {
    const db = await entryDb();
    await openPosition(db, 1n, ALICE, NARROW);
    // In and out within [1500, 1800): the least liquidity of that window is still L.
    await addPositionUpdate(db, { ts: T0 + 1650, positionId: 1n, ...NARROW, delta: L / 2n });
    await addPositionUpdate(db, { ts: T0 + 1700, positionId: 1n, ...NARROW, delta: -L / 2n });
    await indexedTo(db, T0 + HOUR);

    await runPointsEpochs(db, network, T0 + HOUR);
    expect(await ledger(db)).toEqual([`${ALICE} lp 0 1 ${lpMicro(12n, valueAtZero(NARROW))}`]);
  });

  it('counts only the prior liquidity of a steady position topped up at m - 1 and drawn at m + 1', async () => {
    const db = await entryDb();
    await openPosition(db, 1n, ALICE, NARROW);
    await addPositionUpdate(db, { ts: T0 + 1799, positionId: 1n, ...NARROW, delta: L });
    await addPositionUpdate(db, { ts: T0 + 1801, positionId: 1n, ...NARROW, delta: -L });
    await indexedTo(db, T0 + HOUR);

    await runPointsEpochs(db, network, T0 + HOUR);
    expect(await ledger(db)).toEqual([`${ALICE} lp 0 1 ${lpMicro(12n, valueAtZero(NARROW))}`]);
  });

  it('values a whole sample at 0 when its quote has no USD price, USDC half included', async () => {
    const db = await entryDb();
    await openPosition(db, 1n, ALICE, NARROW);
    const entry = entryPools(network);
    const priced = await db.transaction((tx) =>
      lpEntries(tx, T0, entry, async () => ({ priceRay: stockUsd, stale: false })),
    );
    expect(priced).toHaveLength(1);
    const unpriced = await db.transaction((tx) => lpEntries(tx, T0, entry, async () => null));
    expect(unpriced).toEqual([]);
  });

  it('gives nothing to a position whose mint is not stored', async () => {
    const db = await entryDb();
    // Minted before indexing began: only a later transfer and deposit are stored.
    await addPositionTransfer(db, { ts: T0 - 100, positionId: 1n, from: BOB, to: ALICE });
    await addPositionUpdate(db, { ts: T0 - 100, positionId: 1n, ...NARROW, delta: L });
    await indexedTo(db, T0 + HOUR);

    expect(await runPointsEpochs(db, network, T0 + HOUR)).toBe(0);
    expect(await ledger(db)).toEqual([]);
  });

  it('gives nothing outside the official entry pools', async () => {
    const db = await entryDb();
    await addPositionTransfer(db, { ts: T0 - 100, positionId: 1n, from: ZERO_FELT, to: ALICE });
    await addPositionUpdate(db, {
      ts: T0 - 100,
      positionId: 1n,
      ...NARROW,
      delta: L,
      pool: LAUNCH_POOL,
    });
    await indexedTo(db, T0 + HOUR);

    expect(await runPointsEpochs(db, network, T0 + HOUR)).toBe(0);
  });

  it('values a sample at 0 while the pool state is unknown', async () => {
    const db = await seededDb();
    // An entry pool row without an initial state, and no swap.
    await addPool(db, ENTRY_POOL, 'entry');
    await openPosition(db, 1n, ALICE, NARROW);
    await indexedTo(db, T0 + HOUR);

    expect(await runPointsEpochs(db, network, T0 + HOUR)).toBe(0);
  });

  it('computes every hour the liquidity is live, and recomputes the same after a rollback', async () => {
    const db = await entryDb();
    await openPosition(db, 1n, ALICE, NARROW);
    // Withdrawn 10 s into hour 2: hour 2 keeps its first sample only.
    const withdrawal = { ts: T0 + 2 * HOUR + 10, positionId: 1n, ...NARROW, delta: -L };
    await addPositionUpdate(db, withdrawal);
    await indexedTo(db, T0 + 5 * HOUR);

    expect(await runPointsEpochs(db, network, T0 + 5 * HOUR)).toBe(3);
    const before = await ledger(db);
    const v = valueAtZero(NARROW);
    expect(before).toEqual([
      `${ALICE} lp 0 1 ${lpMicro(12n, v)}`,
      `${ALICE} lp 3600 1 ${lpMicro(12n, v)}`,
      `${ALICE} lp 7200 1 ${lpMicro(1n, v)}`,
    ]);

    const forkTs = T0 + HOUR + 500;
    const fork = await storeBlock(db, forkTs);
    await db.transaction(async (tx) => {
      await deleteAbove(tx, fork.number);
      await createPointsRollbackHandler().rebuild(tx, fork.number);
    });
    await indexedTo(db, forkTs);
    expect(await ledger(db)).toEqual([`${ALICE} lp 0 1 ${lpMicro(12n, v)}`]);

    await addPositionUpdate(db, withdrawal);
    await indexedTo(db, T0 + 5 * HOUR);
    expect(await runPointsEpochs(db, network, T0 + 5 * HOUR)).toBe(2);
    expect(await ledger(db)).toEqual(before);
  });
});
