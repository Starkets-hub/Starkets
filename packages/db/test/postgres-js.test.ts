import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type ClosableDb,
  createDb,
  MIGRATIONS_DIR,
  pointsLedger,
  queryRows,
  transfers,
} from '../src/index.ts';

// The production driver (postgres.js) speaks the wire protocol to a PGlite instance through
// pglite-socket, so the postgres.js type mapping is exercised without an external server.

const PORT = 54_329;

function felt(n: number | bigint): string {
  return `0x${BigInt(n).toString(16).padStart(64, '0')}`;
}

let pglite: PGlite;
let server: PGLiteSocketServer;
let db: ClosableDb;

beforeAll(async () => {
  pglite = new PGlite();
  await migrate(drizzle(pglite), { migrationsFolder: MIGRATIONS_DIR });
  server = new PGLiteSocketServer({ db: pglite, port: PORT, host: '127.0.0.1' });
  await server.start();
  db = createDb(`postgres://postgres@127.0.0.1:${PORT}/postgres`, { max: 1 });
});

afterAll(async () => {
  await db?.close();
  await server?.stop();
  await pglite?.close();
});

describe('createDb (postgres.js)', () => {
  it('round-trips numeric(78,0) 2^255 and bigint block numbers', async () => {
    const amount = 2n ** 255n;
    await db.insert(transfers).values({
      txHash: felt(0xdef),
      eventIndex: 0,
      txIndex: 0,
      blockNumber: 19_315_977,
      ts: 1_765_000_010,
      token: felt(1),
      from: felt(0),
      to: felt(2),
      amount,
    });
    const [row] = await db
      .select()
      .from(transfers)
      .where(eq(transfers.txHash, felt(0xdef)));
    expect(row?.amount).toBe(amount);
    expect(row?.blockNumber).toBe(19_315_977);
    expect(row?.ts).toBe(1_765_000_010);
    const raw = await queryRows<{ v: string }>(db, sql`select amount::text as v from transfers`);
    expect(raw).toEqual([{ v: amount.toString() }]);
  });

  it('round-trips numeric(38,6) micro-points', async () => {
    await db.insert(pointsLedger).values({
      account: felt(5),
      kind: 'lp',
      epochStart: 1_765_000_800,
      amountMicro: 999_999_999_999n,
      ref: '11418',
    });
    const [row] = await db
      .select()
      .from(pointsLedger)
      .where(eq(pointsLedger.account, felt(5)));
    expect(row?.amountMicro).toBe(999_999_999_999n);
  });

  it('runs a transaction', async () => {
    const n = await db.transaction(async (tx) => {
      const r = await tx.select({ n: sql<number>`count(*)::int` }).from(transfers);
      return r[0]?.n;
    });
    expect(n).toBe(1);
  });
});
