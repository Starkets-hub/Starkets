/**
 * The holders definition every holder list reads: a positive balance of the token, never the
 * zero address, largest first.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { balances, type ClosableDb, createTestDb, ZERO_FELT } from '../src/index.ts';
import { holders } from '../src/queries/tokens.ts';

const felt = (n: number): string => `0x${n.toString(16).padStart(64, '0')}`;
const TOKEN = felt(0x70);
const OTHER = felt(0x71);
const [A, B, C] = [felt(0xa), felt(0xb), felt(0xc)];

const dbs: ClosableDb[] = [];
afterEach(async () => {
  await Promise.all(dbs.splice(0).map((db) => db.close()));
});

describe('holders', () => {
  it('lists positive balances of the token only, largest first, ties in account order', async () => {
    const db = await createTestDb();
    dbs.push(db);
    await db.insert(balances).values([
      { token: TOKEN, account: A, amount: 5n },
      // Sold out: the row is kept at zero, and is no holder.
      { token: TOKEN, account: B, amount: 0n },
      { token: TOKEN, account: C, amount: 7n },
      { token: TOKEN, account: felt(0xd), amount: 5n },
      { token: OTHER, account: A, amount: 9n },
    ]);
    expect(await holders(db, TOKEN, 10)).toEqual([
      { account: C, amount: 7n },
      { account: A, amount: 5n },
      { account: felt(0xd), amount: 5n },
    ]);
    expect(await holders(db, TOKEN, 1)).toEqual([{ account: C, amount: 7n }]);
  });

  it('never stores a balance for the zero address', async () => {
    const db = await createTestDb();
    dbs.push(db);
    await expect(
      db.insert(balances).values({ token: TOKEN, account: ZERO_FELT, amount: 1n }),
    ).rejects.toThrow();
    expect(await holders(db, TOKEN, 10)).toEqual([]);
  });
});
