/**
 * The trade reads behind the trades list and the live stream: market pools only, in chain order.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { type ClosableDb, createTestDb, type Db, pools, swaps, ZERO_FELT } from '../src/index.ts';
import { tradesAfter } from '../src/queries/tokens.ts';

const felt = (n: number): string => `0x${n.toString(16).padStart(64, '0')}`;
const TOKEN = felt(0x70);
const LAUNCH = felt(0x71);
const ENTRY = felt(0x72);
const REFERENCE = felt(0x73);

const dbs: ClosableDb[] = [];
afterEach(async () => {
  await Promise.all(dbs.splice(0).map((db) => db.close()));
});

async function seeded(): Promise<ClosableDb> {
  const db = await createTestDb();
  dbs.push(db);
  for (const [poolId, kind] of [
    [LAUNCH, 'launch'],
    [ENTRY, 'entry'],
    [REFERENCE, 'reference'],
  ] as const) {
    await db.insert(pools).values({
      poolId,
      token0: felt(1),
      token1: TOKEN,
      fee: 0n,
      tickSpacing: 1000n,
      extension: ZERO_FELT,
      kind,
    });
  }
  return db;
}

let tx = 0;
async function swap(db: Db, pool: string, block: number, txIndex: number, eventIndex: number) {
  await db.insert(swaps).values({
    txHash: felt(0xa000 + tx++),
    eventIndex,
    txIndex,
    blockNumber: block,
    ts: 1_767_225_600 + block,
    poolId: pool,
    token: TOKEN,
    trader: felt(0x7a),
    side: 'buy',
    memeAmount: 1n,
    quoteAmount: 1n,
    priceQuoteRay: 1n,
    priceUsdRay: 1n,
    volumeUsdRay: 1n,
    sqrtRatioAfter: 1n,
    tickAfter: 0n,
    liquidityAfter: 1n,
    viaTradeRouter: false,
  });
}

const keys = (rows: { blockNumber: number; txIndex: number; eventIndex: number }[]) =>
  rows.map((r) => [r.blockNumber, r.txIndex, r.eventIndex]);

describe('tradesAfter', () => {
  it('lists market trades strictly after a key, oldest first, and never reference swaps', async () => {
    const db = await seeded();
    await swap(db, LAUNCH, 12, 0, 1);
    await swap(db, REFERENCE, 11, 0, 0);
    await swap(db, ENTRY, 11, 2, 0);
    await swap(db, LAUNCH, 11, 1, 3);
    await swap(db, LAUNCH, 10, 5, 0);

    expect(keys(await tradesAfter(db, TOKEN, null, 10))).toEqual([
      [10, 5, 0],
      [11, 1, 3],
      [11, 2, 0],
      [12, 0, 1],
    ]);
    expect(keys(await tradesAfter(db, TOKEN, [11, 1, 3], 10))).toEqual([
      [11, 2, 0],
      [12, 0, 1],
    ]);
    expect(keys(await tradesAfter(db, TOKEN, [10, 5, 0], 2))).toEqual([
      [11, 1, 3],
      [11, 2, 0],
    ]);
    expect(await tradesAfter(db, TOKEN, [12, 0, 1], 10)).toEqual([]);
    expect(await tradesAfter(db, felt(0x99), null, 10)).toEqual([]);
  });
});
