/**
 * Stock reads: the quotes the QuoteRegistry marked as stocks, the entry pool liquidity ranges
 * that make up its depth, whether the QuoteRegistry has the stock enabled, and the LP
 * leaderboard.
 */
import { eq, sql } from 'drizzle-orm';
import type { Db, DbTx } from '../client.ts';
import { queryRows } from '../client.ts';
import { microToDecimal, pools, ZERO_FELT } from '../schema.ts';

type Reader = Db | DbTx;

/** The pool's current sqrt price, null until its first price is indexed. */
export async function poolSqrtRatio(db: Reader, poolId: string): Promise<bigint | null> {
  const [row] = await db
    .select({ sqrtRatio: pools.sqrtRatio })
    .from(pools)
    .where(eq(pools.poolId, poolId));
  return row?.sqrtRatio ?? null;
}

export interface LiquidityRange {
  lowerTick: bigint;
  upperTick: bigint;
  liquidity: bigint;
}

/**
 * The liquidity each tick range of `poolId` holds now, summed from the raw position updates
 * per (position, bounds), never read from `positions`: one Positions NFT can hold several
 * ranges. Only positions whose mint is stored count, as for LP Points: liquidity added before
 * indexing began is unknown. Ranges with no liquidity left are skipped.
 */
export async function poolLiquidityRanges(db: Reader, poolId: string): Promise<LiquidityRange[]> {
  const rows = await queryRows<{ lower_tick: string; upper_tick: string; liquidity: string }>(
    db,
    sql`select u.lower_tick::text as lower_tick, u.upper_tick::text as upper_tick,
        sum(u.liquidity_delta)::text as liquidity
      from position_updates u
      where u.pool_id = ${poolId}
        and exists (select 1 from position_transfers t
          where t.position_id = u.position_id and t."from" = ${ZERO_FELT})
      group by u.position_id, u.lower_tick, u.upper_tick
      having sum(u.liquidity_delta) > 0
      order by u.lower_tick, u.upper_tick`,
  );
  return rows.map((r) => ({
    lowerTick: BigInt(r.lower_tick),
    upperTick: BigInt(r.upper_tick),
    liquidity: BigInt(r.liquidity),
  }));
}

/**
 * Every quote token an executed QuoteRegistry config has ever marked as a stock, in address
 * order. Sticky by design: a stock quote later disabled, or re-executed with `is_stock` false,
 * stays here, since tokens launched against it are stock-paired for good.
 */
export async function stockQuoteTokens(db: Reader): Promise<string[]> {
  const rows = await queryRows<{ token: string }>(
    db,
    sql`select distinct token from quote_configs where event = 'executed' and is_stock
      order by token`,
  );
  return rows.map((r) => r.token);
}

/** Whether the QuoteRegistry's latest config event enables `token`; false with none. */
export async function quoteEnabled(db: Reader, token: string): Promise<boolean> {
  const [row] = await queryRows<{ enabled: boolean }>(
    db,
    sql`select enabled from quote_configs where token = ${token}
      order by block_number desc, tx_index desc, event_index desc limit 1`,
  );
  return row?.enabled ?? false;
}

export interface LpLeaderboardEntry {
  rank: number;
  account: string;
  /** LP Points earned in the pool, as a `numeric(38,6)` decimal string. */
  points: string;
}

/**
 * Accounts by the LP Points their positions in `poolId` earned, highest first, ties in
 * account byte order. A ledger row is attributed to a pool through its position id; a
 * Positions NFT holding ranges in two entry pools counts in both.
 */
export async function lpLeaderboard(
  db: Reader,
  poolId: string,
  limit: number,
): Promise<LpLeaderboardEntry[]> {
  const rows = await queryRows<{ account: string; micro: string }>(
    db,
    sql`select l.account, (sum(l.amount) * 1000000)::numeric(78, 0)::text as micro
      from points_ledger l
      where l.kind = 'lp' and l.ref in (
        select distinct u.position_id::text from position_updates u where u.pool_id = ${poolId})
      group by l.account
      order by sum(l.amount) desc, l.account collate "C" asc
      limit ${limit}`,
  );
  return rows.map((r, i) => ({
    rank: i + 1,
    account: r.account,
    points: microToDecimal(BigInt(r.micro)),
  }));
}
