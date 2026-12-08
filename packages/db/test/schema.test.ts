import { eq, getTableName, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  balances,
  type ClosableDb,
  candles,
  createTestDb,
  type DbTx,
  graduationEvents,
  pointsLedger,
  positionUpdates,
  queryRows,
  quoteConfigs,
  rawEventTables,
  swaps,
  tokens,
  transfers,
  ZERO_FELT,
} from '../src/index.ts';

const U256_MAX = 2n ** 256n - 1n;
const RAY = 10n ** 27n;

/** A normalised felt: 0x + 64 lowercase hex digits. */
function felt(n: number | bigint): string {
  return `0x${BigInt(n).toString(16).padStart(64, '0')}`;
}

/** Postgres SQLSTATE of a failed query, read through the driver error that Drizzle wraps. */
async function sqlState(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    const cause = (e as { cause?: { code?: unknown } }).cause;
    return String(cause?.code ?? (e as { code?: unknown }).code);
  }
  throw new Error('expected the query to fail');
}

/** SQLSTATE and constraint name of a failed query (PGlite reports the name as `constraint`). */
async function violation(p: Promise<unknown>): Promise<{ code: string; constraint: string }> {
  try {
    await p;
  } catch (e) {
    const cause = (e as { cause?: { code?: unknown; constraint?: unknown } }).cause;
    return { code: String(cause?.code), constraint: String(cause?.constraint) };
  }
  throw new Error('expected the query to fail');
}

/** Event columns for a raw row; `n` keeps each row's key distinct. */
function eventMeta(n: number) {
  return {
    txHash: felt(0x5000 + n),
    eventIndex: 0,
    txIndex: 0,
    blockNumber: 200,
    ts: 1_765_100_000,
  };
}

const TABLES = [
  'balances',
  'blocks',
  'buyback_burns',
  'candles',
  'claims',
  'fee_collections',
  'fee_wallets',
  'graduation_events',
  'indexer_state',
  'moderation',
  'points_ledger',
  'pools',
  'position_transfers',
  'position_updates',
  'positions',
  'protocol_config',
  'protocol_splits',
  'quote_configs',
  'swaps',
  'tokens',
  'trade_router_swaps',
  'transfers',
];

function swapRow(eventIndex: number) {
  return {
    txHash: felt(0xabc),
    eventIndex,
    txIndex: 0,
    blockNumber: 100,
    ts: 1_765_000_000,
    poolId: felt(0x9001),
    token: felt(1),
    trader: felt(2),
    side: 'buy' as const,
    memeAmount: 1000n * 10n ** 18n,
    quoteAmount: 3n * 10n ** 15n,
    priceQuoteRay: 3n * 10n ** 9n,
    priceUsdRay: 1n,
    volumeUsdRay: 0n,
    sqrtRatioAfter: 2n ** 128n,
    tickAfter: -27_631_000n,
    liquidityAfter: 10n ** 30n,
    viaTradeRouter: false,
  };
}

let db: ClosableDb;

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

describe('migrations', () => {
  it('apply on PGlite and create every table', async () => {
    const res = await queryRows<{ table_name: string }>(
      db,
      sql`select table_name from information_schema.tables where table_schema = 'public' order by table_name`,
    );
    expect(res.map((r) => r.table_name)).toEqual(TABLES);
  });

  it('give every raw event table a (tx_hash, event_index) key and a block_number index', async () => {
    // Every table that stores events is listed, so a rollback cannot miss one.
    const withTxHash = await queryRows<{ table_name: string }>(
      db,
      sql`select table_name from information_schema.columns
          where table_schema = 'public' and column_name = 'tx_hash' order by table_name`,
    );
    expect(withTxHash.map((r) => r.table_name)).toEqual(
      rawEventTables.map((t) => getTableName(t)).sort(),
    );
    expect(rawEventTables.length).toBe(12);
    for (const table of rawEventTables) {
      const name = getTableName(table);
      const pk = await queryRows<{ cols: string }>(
        db,
        sql`
        select string_agg(a.attname, ',' order by k.ord) as cols
        from pg_index i
        cross join lateral unnest(i.indkey) with ordinality as k(attnum, ord)
        join pg_attribute a on a.attrelid = i.indrelid and a.attnum = k.attnum
        where i.indrelid = ${name}::regclass and i.indisprimary`,
      );
      expect(pk[0]?.cols, name).toBe('tx_hash,event_index');
      const byBlock = await queryRows<{ n: number }>(
        db,
        sql`
        select count(*)::int as n
        from pg_index i
        join pg_attribute a on a.attrelid = i.indrelid and a.attnum = i.indkey[0]
        where i.indrelid = ${name}::regclass and a.attname = 'block_number'`,
      );
      expect(byBlock[0]?.n, name).toBe(1);
    }
  });
});

describe('raw event idempotency', () => {
  it('rejects a duplicate swap (tx_hash, event_index)', async () => {
    await db.insert(swaps).values(swapRow(0));
    expect(await sqlState(db.insert(swaps).values(swapRow(0)))).toBe('23505');
    // The same transaction may emit several swaps.
    await db.insert(swaps).values(swapRow(1));
    // ON CONFLICT DO NOTHING is how a replayed range skips rows it already wrote.
    await db.insert(swaps).values(swapRow(1)).onConflictDoNothing();
    const rows = await db
      .select()
      .from(swaps)
      .where(eq(swaps.txHash, felt(0xabc)));
    expect(rows.length).toBe(2);
  });

  it('rejects an address that is not normalised', async () => {
    for (const trader of ['0xabc', `0x${'A'.repeat(64)}`, `0X${'a'.repeat(64)}`, '']) {
      expect(await sqlState(db.insert(swaps).values({ ...swapRow(7), trader }))).toBe('23514');
    }
  });

  it('rejects a side outside buy and sell', async () => {
    const row = { ...swapRow(9), side: 'hold' as 'buy' };
    expect(await sqlState(db.insert(swaps).values(row))).toBe('23514');
  });
});

describe('numeric(78,0) as bigint', () => {
  it('round-trips 2^255 exactly', async () => {
    const amount = 2n ** 255n;
    await db.insert(transfers).values({
      txHash: felt(0xdef),
      eventIndex: 0,
      txIndex: 3,
      blockNumber: 101,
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
    expect(typeof row?.amount).toBe('bigint');
    // The stored digits are exact, not a float approximation.
    const text = await queryRows<{ v: string }>(
      db,
      sql`select amount::text as v from transfers where tx_hash = ${felt(0xdef)}`,
    );
    expect(text[0]?.v).toBe(amount.toString());
  });

  it('round-trips u256 max, zero, a RAY price and a signed tick', async () => {
    const row = {
      ...swapRow(20),
      memeAmount: U256_MAX,
      quoteAmount: 0n,
      priceQuoteRay: RAY / 10n ** 12n,
      priceUsdRay: 123_456_789n * RAY,
      tickAfter: -88_722_883n,
    };
    await db.insert(swaps).values(row);
    const [back] = await db
      .select()
      .from(swaps)
      .where(sql`${swaps.txHash} = ${row.txHash} and ${swaps.eventIndex} = 20`);
    expect(back?.memeAmount).toBe(U256_MAX);
    expect(back?.quoteAmount).toBe(0n);
    expect(back?.priceQuoteRay).toBe(10n ** 15n);
    expect(back?.priceUsdRay).toBe(123_456_789n * RAY);
    expect(back?.tickAfter).toBe(-88_722_883n);
    expect(back?.blockNumber).toBe(100);
  });
});

describe('negative numeric(78,0)', () => {
  it('round-trips -1 and -(2^255) exactly', async () => {
    const deltas = [-1n, -(2n ** 255n)];
    for (const [i, liquidityDelta] of deltas.entries()) {
      await db.insert(positionUpdates).values({
        ...eventMeta(100 + i),
        positionId: 11418n,
        poolId: felt(0x9001),
        lowerTick: -1000n,
        upperTick: 1000n,
        liquidityDelta,
      });
    }
    const rows = await db
      .select({ d: positionUpdates.liquidityDelta })
      .from(positionUpdates)
      .orderBy(positionUpdates.txHash);
    expect(rows.map((r) => r.d)).toEqual(deltas);
    const text = await queryRows<{ v: string }>(
      db,
      sql`select liquidity_delta::text as v from position_updates order by tx_hash`,
    );
    expect(text.map((r) => r.v)).toEqual(deltas.map(String));
  });
});

describe('CHECK constraints', () => {
  const balance = { token: felt(1), account: felt(9), amount: 0n };

  it('keep zeroed balances but reject negative amounts and the zero address', async () => {
    // Delta upserts leave a zeroed row behind; that is allowed.
    await db.insert(balances).values(balance);
    expect(
      await violation(db.insert(balances).values({ ...balance, account: felt(10), amount: -1n })),
    ).toEqual({
      code: '23514',
      constraint: 'balances_amount_nonneg',
    });
    expect(
      await violation(db.insert(balances).values({ ...balance, account: ZERO_FELT, amount: 1n })),
    ).toEqual({
      code: '23514',
      constraint: 'balances_account_nonzero',
    });
  });

  it('reject an unknown candle currency or interval', async () => {
    const candle = {
      token: felt(1),
      currency: 'usd' as const,
      interval: '1h' as const,
      bucketStart: 1_765_098_000,
      openRay: 1n,
      highRay: 1n,
      lowRay: 1n,
      closeRay: 1n,
      volumeRay: 0n,
      trades: 1,
    };
    await db.insert(candles).values(candle);
    expect(
      await violation(db.insert(candles).values({ ...candle, currency: 'eur' as 'usd' })),
    ).toEqual({
      code: '23514',
      constraint: 'candles_currency_enum',
    });
    expect(
      await violation(db.insert(candles).values({ ...candle, interval: '2h' as '1h' })),
    ).toEqual({
      code: '23514',
      constraint: 'candles_interval_enum',
    });
  });

  it('require `at` on graduation events exactly when the kind is not reset', async () => {
    const token = felt(1);
    await db
      .insert(graduationEvents)
      .values({ ...eventMeta(1), token, kind: 'armed', at: 1_765_100_000 });
    await db.insert(graduationEvents).values({ ...eventMeta(2), token, kind: 'reset', at: null });
    const bad = [
      { ...eventMeta(3), token, kind: 'armed' as const, at: null },
      { ...eventMeta(4), token, kind: 'graduated' as const, at: null },
      { ...eventMeta(5), token, kind: 'reset' as const, at: 1_765_100_000 },
    ];
    for (const row of bad) {
      expect(await violation(db.insert(graduationEvents).values(row))).toEqual({
        code: '23514',
        constraint: 'graduation_events_at',
      });
    }
  });

  it('require the full config on executed quote events and only on those', async () => {
    const token = felt(3);
    await db.insert(quoteConfigs).values({
      ...eventMeta(10),
      token,
      event: 'executed',
      startTick: -27_000_000n,
      isStock: true,
      enabled: true,
    });
    await db
      .insert(quoteConfigs)
      .values({ ...eventMeta(11), token, event: 'enabled', enabled: false });
    const bad = [
      { ...eventMeta(12), token, event: 'executed' as const, enabled: true },
      { ...eventMeta(13), token, event: 'executed' as const, startTick: 0n, enabled: true },
      {
        ...eventMeta(14),
        token,
        event: 'enabled' as const,
        startTick: 0n,
        isStock: false,
        enabled: true,
      },
    ];
    for (const row of bad) {
      expect(await violation(db.insert(quoteConfigs).values(row))).toEqual({
        code: '23514',
        constraint: 'quote_configs_executed_fields',
      });
    }
  });
});

describe('points_ledger', () => {
  const key = {
    account: felt(5),
    kind: 'trader' as const,
    epochStart: 1_765_000_800,
    ref: 'volume',
  };

  it('stores numeric(38,6) amounts as exact micro-points', async () => {
    await db.insert(pointsLedger).values({ ...key, amountMicro: 1_234_560_000n });
    const [row] = await db
      .select()
      .from(pointsLedger)
      .where(eq(pointsLedger.account, felt(5)));
    expect(row?.amountMicro).toBe(1_234_560_000n);
    const text = await queryRows<{ v: string }>(
      db,
      sql`select amount::text as v from points_ledger where account = ${felt(5)}`,
    );
    expect(text[0]?.v).toBe('1234.560000');
  });

  it('rejects a duplicate (account, kind, epoch_start, ref)', async () => {
    expect(await sqlState(db.insert(pointsLedger).values({ ...key, amountMicro: 1n }))).toBe(
      '23505',
    );
    // A different ref in the same epoch is a separate entry.
    await db.insert(pointsLedger).values({ ...key, ref: felt(1), amountMicro: 1n });
  });

  it('rejects a negative amount', async () => {
    const row = { ...key, epochStart: 1_765_004_400, amountMicro: -1n };
    expect(await sqlState(db.insert(pointsLedger).values(row))).toBe('23514');
  });
});

describe('transactions', () => {
  it('pass a DbTx handle that rolls back on error', async () => {
    const insertToken = async (tx: DbTx) => {
      await tx.insert(tokens).values({
        address: felt(0x70),
        creator: felt(2),
        quote: felt(3),
        name: 'Rollback',
        symbol: 'RB',
        metadataUri: '',
        taxBps: 100,
        creatorWalletBps: 5000,
        payoutWallet: felt(2),
        guardSeconds: 0,
        launchedAt: 1_765_000_000,
        launchBlock: 100,
        positionId: 11418n,
        poolId: felt(0x9002),
        memeIsToken0: true,
        initialTick: 0n,
        devBuyOut: 0n,
        viaAgent: false,
      });
    };
    await expect(
      db.transaction(async (tx) => {
        await insertToken(tx);
        throw new Error('abort');
      }),
    ).rejects.toThrow('abort');
    expect(await db.select().from(tokens)).toEqual([]);
    await db.transaction(insertToken);
    const [row] = await db.select().from(tokens);
    expect(row?.burned).toBe(0n);
    expect(row?.flags).toEqual([]);
    expect(row?.positionId).toBe(11418n);
  });
});
