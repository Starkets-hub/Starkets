import {
  NETWORK_CONFIGS,
  type Network,
  type PoolKey,
  type QuoteConfig,
  resolveNetwork,
} from '@starkets/chain';
import { type ClosableDb, createTestDb, ZERO_FELT } from '@starkets/db';
import { afterEach, describe, expect, it } from 'vitest';
import { PoolPriceBook } from '../src/pool-price-book.ts';
import { calendarWarning, unpricedQuoteWarnings } from '../src/startup-checks.ts';

const sepolia = NETWORK_CONFIGS.sepolia;
const STRK = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';
const USDC = '0x0512feac6339ff7889822cb5aa2a86c848e9d392bb0e3e237c008674feed8343';
const REF_KEY: PoolKey = {
  token0: STRK,
  token1: USDC,
  fee: 170141183460469235273462165868118016n,
  tickSpacing: 1000n,
  extension: ZERO_FELT,
};
/** Sepolia with STRK priced from a STRK/USDC pool. */
const pooled: Network = resolveNetwork(
  {
    ...sepolia,
    quotes: sepolia.quotes.map(
      (q): QuoteConfig =>
        q.symbol === 'STRK' ? { ...q, usd: { source: 'pool', poolKey: REF_KEY } } : q,
    ),
  },
  {},
);

const dbs: ClosableDb[] = [];
afterEach(async () => {
  await Promise.all(dbs.splice(0).map((db) => db.close()));
});

describe('calendarWarning', () => {
  it('is silent while the tables cover this year and the next', () => {
    expect(calendarWarning(new Date('2026-12-11T12:00:00Z'))).toBeNull();
  });

  it('names next year once the tables stop short of it', () => {
    expect(calendarWarning(new Date('2027-03-01T12:00:00Z'))).toBe(
      'The NYSE holiday calendar does not cover 2028, so market hours there treat only weekends as closed; extend the holiday tables in @starkets/market.',
    );
  });

  it('names both years when neither is covered', () => {
    expect(calendarWarning(new Date('2031-03-01T12:00:00Z'))).toMatch(
      /^The NYSE holiday calendar does not cover 2031 and 2032, so/,
    );
  });

  it('counts years in New York time', () => {
    // 03:00 UTC on 1 January 2028 is still 31 December 2027 in New York.
    expect(calendarWarning(new Date('2027-12-31T12:00:00Z'))).toMatch(/cover 2028, so/);
    expect(calendarWarning(new Date('2028-01-01T03:00:00Z'))).toMatch(/cover 2028, so/);
    expect(calendarWarning(new Date('2028-01-01T03:00:00Z'))).not.toMatch(/2029/);
  });
});

describe('unpricedQuoteWarnings', () => {
  it('names each pool-priced quote whose pool has no stored state or swap', async () => {
    const db = await createTestDb();
    dbs.push(db);
    const book = new PoolPriceBook(pooled);
    await book.load(db);
    const [warning, ...rest] = unpricedQuoteWarnings(book);
    expect(rest).toEqual([]);
    expect(warning).toMatch(
      /^STRK has no USD price yet: its pool 0x[0-9a-f]{64} has no stored state or swap, so indexing halts at the first range that values STRK until that pool is initialised\.$/,
    );
  });

  it('is silent for networks priced without pools', async () => {
    const db = await createTestDb();
    dbs.push(db);
    const book = new PoolPriceBook(resolveNetwork(sepolia, {}));
    await book.load(db);
    expect(unpricedQuoteWarnings(book)).toEqual([]);
  });
});
