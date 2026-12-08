/**
 * Points reads for the API: the leaderboard and one account's totals, as exact decimal strings.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { type ClosableDb, createTestDb, type Db, pointsLedger } from '../src/index.ts';
import { accountPoints, leaderboard } from '../src/queries/points.ts';

/** 2026-01-01T00:00:00Z. */
const T0 = 1_767_225_600;
const felt = (n: number): string => `0x${n.toString(16).padStart(64, '0')}`;

const dbs: ClosableDb[] = [];
afterEach(async () => {
  await Promise.all(dbs.splice(0).map((db) => db.close()));
});

async function seededDb(): Promise<ClosableDb> {
  const db = await createTestDb();
  dbs.push(db);
  return db;
}

const A = felt(1);
const B = felt(2);
const C = felt(3);

async function addRows(
  db: Db,
  rows: { account: string; kind: 'trader' | 'creator' | 'lp'; at?: number; micro: bigint }[],
) {
  await db.insert(pointsLedger).values(
    rows.map((r, i) => ({
      account: r.account,
      kind: r.kind,
      epochStart: T0 + (r.at ?? 0),
      ref: `ref-${i}`,
      amountMicro: r.micro,
    })),
  );
}

async function standings() {
  const db = await seededDb();
  await addRows(db, [
    { account: B, kind: 'creator', micro: 160_000_000n },
    { account: A, kind: 'trader', micro: 100_000_000n },
    { account: A, kind: 'trader', at: 3600, micro: 50_000_000n },
    { account: A, kind: 'lp', micro: 10_000_000n },
    { account: C, kind: 'trader', micro: 1n },
  ]);
  return db;
}

describe('leaderboard', () => {
  it('ranks by total, highest first, with ties in account order', async () => {
    const db = await standings();
    expect(await leaderboard(db)).toEqual([
      { rank: 1, account: A, points: '160.000000' },
      { rank: 2, account: B, points: '160.000000' },
      { rank: 3, account: C, points: '0.000001' },
    ]);
  });

  it('ranks one kind on its own', async () => {
    const db = await standings();
    expect(await leaderboard(db, 'trader')).toEqual([
      { rank: 1, account: A, points: '150.000000' },
      { rank: 2, account: C, points: '0.000001' },
    ]);
    expect(await leaderboard(db, 'lp')).toEqual([{ rank: 1, account: A, points: '10.000000' }]);
  });

  it('keeps the limit within 1 to 500', async () => {
    const db = await seededDb();
    await addRows(
      db,
      Array.from({ length: 501 }, (_, i) => ({
        account: felt(0x1000 + i),
        kind: 'trader' as const,
        micro: BigInt(1 + i),
      })),
    );
    expect(await leaderboard(db)).toHaveLength(100);
    expect(await leaderboard(db, undefined, 1000)).toHaveLength(500);
    expect(await leaderboard(db, undefined, 0)).toHaveLength(1);
    expect(await leaderboard(db, undefined, -3)).toHaveLength(1);
    expect(await leaderboard(db, undefined, 2.9)).toHaveLength(2);
    expect(await leaderboard(db, undefined, Number.NaN)).toHaveLength(100);
    expect((await leaderboard(db, 'trader', 1))[0]).toEqual({
      rank: 1,
      account: felt(0x1000 + 500),
      points: '0.000501',
    });
  });

  it('refuses an unknown kind', async () => {
    const db = await standings();
    await expect(leaderboard(db, 'whale' as 'lp')).rejects.toThrow(RangeError);
  });
});

describe('accountPoints', () => {
  it('totals an account by kind, from any spelling of its address', async () => {
    const db = await standings();
    expect(await accountPoints(db, '0x01')).toEqual({
      account: A,
      total: '160.000000',
      trader: '150.000000',
      creator: '0.000000',
      lp: '10.000000',
    });
  });

  it('gives zeros to an account without Points and refuses a non-address', async () => {
    const db = await standings();
    expect(await accountPoints(db, felt(0xdead))).toEqual({
      account: felt(0xdead),
      total: '0.000000',
      trader: '0.000000',
      creator: '0.000000',
      lp: '0.000000',
    });
    await expect(accountPoints(db, 'alice')).rejects.toThrow('not a Starknet address');
  });
});
