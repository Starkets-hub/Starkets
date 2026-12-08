/**
 * LP Points of one epoch: the mean USD value of in-range liquidity in the official entry pools,
 * sampled 12 times an hour.
 *
 * Sample boundaries, defined here once. The marks of the epoch at `h` are `m = h + 300k`,
 * k = 0..11. Every input is read strictly before a time: an event stamped `t` belongs to the
 * chain state of every instant after `t`, never to the instant `t` itself.
 * - Owner: the recipient of the latest `position_transfers` row with `ts < m`, in chain order.
 * - Pool state: the last swap with `ts < m` in chain order, else the pool's initial or seeded
 *   state (a stored position implies the pool was initialised before it).
 * - Liquidity of each range: its least liquidity over the sample window, so liquidity parked
 *   just around a mark earns nothing. The window of mark `m` is the events with `ts` in
 *   `[m - 300, m)`. The sample counts `L_before + min(0, P)`, where `L_before` is the sum of
 *   the deltas with `ts < m - 300` (the state at the previous mark) and `P` ranges over the
 *   running sums of the in-window deltas taken in chain order (block, tx index, event index):
 *   the exact least liquidity the range held at any point of the window. A deposit then a
 *   withdrawal of it inside one window leaves `L_before` counted; a withdrawal then a redeposit
 *   counts the dip. A result of 0 or less contributes nothing.
 *
 * Liquidity is summed per (position id, pool, bounds) from the raw updates, never read from
 * `positions`, because one Positions NFT can hold several ranges. Only NFTs whose mint is stored
 * count: liquidity added before indexing began is unknown.
 */
import { amountsInRange, type Network, tickToSqrtRatio } from '@starkets/chain';
import {
  type Db,
  type DbTx,
  pools,
  positionTransfers,
  positionUpdates,
  queryRows,
  swaps,
  ZERO_FELT,
} from '@starkets/db';
import type { QuoteUsdAt } from '@starkets/market';
import { type PoolQuote, poolQuotes } from '@starkets/market';
import { and, asc, eq, exists, inArray, lt, type SQL, sql } from 'drizzle-orm';
import { hourStart, POINTS_RULES, usdToMicro } from './points-rules.ts';
import type { PointsEntry } from './points-trader.ts';

const { samples, sampleSpacingSeconds: spacing } = POINTS_RULES.lp;

/** The official entry pools of `network` by pool id, with how each is priced. */
export function entryPools(network: Network): ReadonlyMap<string, PoolQuote> {
  return new Map(
    poolQuotes(network)
      .filter((pq) => pq.poolKind === 'entry')
      .map((pq) => [pq.poolId, pq]),
  );
}

/** A pool's state at a mark, and the block that state is from. */
export interface PoolState {
  sqrtRatio: bigint;
  tick: bigint;
  block: number;
}

/**
 * USD value, RAY-scaled and floored once, of `liquidity` over `[lower, upper)` in pool `pq` at
 * `state`, with the pool's quote (the stock) worth `quoteUsdRay` and the counter token at its
 * static price. Out of range (Ekubo's active range is `lower <= tick < upper`) it is worth 0.
 */
export function rangeValueUsdRay(
  pq: PoolQuote,
  liquidity: bigint,
  lower: bigint,
  upper: bigint,
  state: PoolState,
  quoteUsdRay: bigint,
): bigint {
  if (state.tick < lower || state.tick >= upper) return 0n;
  // Points may use the display-grade tick conversion (Global Constraints): a bound's sqrt ratio
  // is within about 1e-15 of Ekubo's, far below a micro-point on any real position.
  const { amount0, amount1 } = amountsInRange(
    liquidity,
    tickToSqrtRatio(lower),
    tickToSqrtRatio(upper),
    state.sqrtRatio,
  );
  const [quoteAmount, counterAmount] = pq.quoteIsToken0 ? [amount0, amount1] : [amount1, amount0];
  const quoteScale = 10n ** BigInt(pq.quote.decimals);
  const counterScale = 10n ** BigInt(pq.counterDecimals);
  return (
    (quoteAmount * quoteUsdRay * counterScale + counterAmount * pq.counterUsdRay * quoteScale) /
    (quoteScale * counterScale)
  );
}

const marksSeries = (h: number): SQL =>
  sql`generate_series(${h}::int8, ${h + (samples - 1) * spacing}::int8, ${spacing}::int8)`;

const idList = (ids: readonly string[]): SQL =>
  sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  );

/** Whether the mint of the position an update belongs to is stored. */
const minted = (db: Db) =>
  exists(
    db
      .select({ one: sql`1` })
      .from(positionTransfers)
      .where(
        and(
          eq(positionTransfers.positionId, positionUpdates.positionId),
          eq(positionTransfers.from, ZERO_FELT),
        ),
      ),
  );

interface RangeAtMark {
  positionId: bigint;
  poolId: string;
  lower: bigint;
  upper: bigint;
  mark: number;
  liquidity: bigint;
}

/** Every eligible range with positive sample liquidity (see the header) at each mark of `h`. */
async function rangesAtMarks(tx: DbTx, h: number, poolIds: readonly string[]) {
  const rows = await queryRows<{
    position_id: string;
    pool_id: string;
    lower_tick: string;
    upper_tick: string;
    mark: string;
    liquidity: string;
  }>(
    tx,
    sql`with w as (
        select m.mark, u.position_id, u.pool_id, u.lower_tick, u.upper_tick,
          case when u.ts < m.mark - ${spacing}::int8 then u.liquidity_delta else 0 end as prior,
          -- Running sum of the in-window deltas, read on in-window rows only. Rows before the
          -- window add 0, so they never shift it, whatever their place in chain order.
          case when u.ts >= m.mark - ${spacing}::int8 then sum(
            case when u.ts >= m.mark - ${spacing}::int8 then u.liquidity_delta else 0 end
          ) over (
            partition by m.mark, u.position_id, u.pool_id, u.lower_tick, u.upper_tick
            order by u.block_number, u.tx_index, u.event_index
            rows between unbounded preceding and current row
          ) end as running
        from ${marksSeries(h)} as m(mark)
        join ${positionUpdates} u on u.ts < m.mark
        where u.pool_id in (${idList(poolIds)})
          and exists (select 1 from ${positionTransfers} t
            where t.position_id = u.position_id and t."from" = ${ZERO_FELT})
      ), sampled as (
        select position_id, pool_id, lower_tick, upper_tick, mark,
          sum(prior) + least(0, coalesce(min(running), 0)) as liquidity
        from w
        group by position_id, pool_id, lower_tick, upper_tick, mark
      )
      select position_id::text as position_id, pool_id, lower_tick::text as lower_tick,
        upper_tick::text as upper_tick, mark::text as mark, liquidity::text as liquidity
      from sampled
      where liquidity > 0`,
  );
  return rows.map(
    (r): RangeAtMark => ({
      positionId: BigInt(r.position_id),
      poolId: r.pool_id,
      lower: BigInt(r.lower_tick),
      upper: BigInt(r.upper_tick),
      mark: Number(r.mark),
      liquidity: BigInt(r.liquidity),
    }),
  );
}

/** Owner of each position at each mark: `owner(positionId, mark)`, null before its mint. */
async function ownersAt(tx: DbTx, positionIds: readonly bigint[]) {
  const rows = await tx
    .select({
      positionId: positionTransfers.positionId,
      ts: positionTransfers.ts,
      to: positionTransfers.to,
    })
    .from(positionTransfers)
    .where(inArray(positionTransfers.positionId, [...positionIds]))
    .orderBy(
      asc(positionTransfers.blockNumber),
      asc(positionTransfers.txIndex),
      asc(positionTransfers.eventIndex),
    );
  const byPosition = new Map<bigint, typeof rows>();
  for (const r of rows) {
    const list = byPosition.get(r.positionId);
    if (list === undefined) byPosition.set(r.positionId, [r]);
    else list.push(r);
  }
  return (positionId: bigint, mark: number): string | null => {
    let owner: string | null = null;
    // Chain order decides among the transfers before the mark, whatever their timestamps.
    for (const r of byPosition.get(positionId) ?? []) if (r.ts < mark) owner = r.to;
    return owner;
  };
}

/** The state of `poolId` at each mark of the epoch at `h`, or null where none is known. */
async function poolStatesAt(tx: DbTx, poolId: string, h: number) {
  const rows = await queryRows<{
    mark: string;
    sqrt: string | null;
    tick: string | null;
    block: string | null;
  }>(
    tx,
    sql`select m.mark::text as mark, s.sqrt_ratio_after::text as sqrt,
        s.tick_after::text as tick, s.block_number::text as block
      from ${marksSeries(h)} as m(mark)
      left join lateral (
        select sqrt_ratio_after, tick_after, block_number from ${swaps}
        where pool_id = ${poolId} and ts < m.mark
        order by block_number desc, tx_index desc, event_index desc
        limit 1
      ) s on true`,
  );
  const [pool] = await tx.select().from(pools).where(eq(pools.poolId, poolId));
  const initial: PoolState | null =
    pool?.initialSqrtRatio != null && pool.initialTick != null && pool.createdBlock != null
      ? { sqrtRatio: pool.initialSqrtRatio, tick: pool.initialTick, block: pool.createdBlock }
      : null;
  const byMark = new Map<number, PoolState | null>();
  for (const r of rows) {
    byMark.set(
      Number(r.mark),
      r.sqrt !== null && r.tick !== null && r.block !== null
        ? { sqrtRatio: BigInt(r.sqrt), tick: BigInt(r.tick), block: Number(r.block) }
        : initial,
    );
  }
  return byMark;
}

/**
 * LP Points of the epoch at `h`, one entry per (owner, position id). A position id holding
 * several ranges sums them under one `ref`; a position that changes owner mid-hour gives each
 * owner the samples it held. A sample whose quote has no USD price is worth 0 as a whole: its
 * counter-token half is not counted either.
 */
export async function lpEntries(
  tx: DbTx,
  h: number,
  entry: ReadonlyMap<string, PoolQuote>,
  quoteUsdAt: QuoteUsdAt,
): Promise<PointsEntry[]> {
  if (entry.size === 0) return [];
  const ranges = await rangesAtMarks(tx, h, [...entry.keys()]);
  if (ranges.length === 0) return [];

  const ownerAt = await ownersAt(tx, [...new Set(ranges.map((r) => r.positionId))]);
  const states = new Map<string, Map<number, PoolState | null>>();
  for (const poolId of new Set(ranges.map((r) => r.poolId))) {
    states.set(poolId, await poolStatesAt(tx, poolId, h));
  }
  const prices = new Map<string, bigint | null>();
  const priceAt = async (pq: PoolQuote, block: number): Promise<bigint | null> => {
    const key = `${pq.poolId}:${block}`;
    let price = prices.get(key);
    if (price === undefined) {
      price = (await quoteUsdAt(pq.quote, block, tx))?.priceRay ?? null;
      prices.set(key, price);
    }
    return price;
  };

  // Sum of sample values per owner and position id; divided by the sample count once at the end.
  const sums = new Map<string, { account: string; ref: string; valueRay: bigint }>();
  for (const r of ranges) {
    const pq = entry.get(r.poolId);
    const owner = ownerAt(r.positionId, r.mark);
    const state = states.get(r.poolId)?.get(r.mark) ?? null;
    if (pq === undefined || owner === null || owner === ZERO_FELT || state === null) continue;
    const price = await priceAt(pq, state.block);
    if (price === null) continue;
    const value = rangeValueUsdRay(pq, r.liquidity, r.lower, r.upper, state, price);
    const ref = r.positionId.toString();
    const key = `${owner}:${ref}`;
    const sum = sums.get(key) ?? { account: owner, ref, valueRay: 0n };
    sum.valueRay += value;
    sums.set(key, sum);
  }

  const out: PointsEntry[] = [];
  for (const { account, ref, valueRay } of sums.values()) {
    const amountMicro = usdToMicro(valueRay, POINTS_RULES.lp.microPerUsd, BigInt(samples));
    if (amountMicro > 0n) out.push({ account, kind: 'lp', ref, amountMicro });
  }
  return out;
}

/**
 * Epoch starts in `[from, to)` that can hold LP Points, read once per run from the raw updates.
 * A sample at `m` never counts more liquidity than the chain held at the instant `m - 300`, so
 * an hour is a candidate when some eligible range is live at the instant one spacing before
 * one of its marks: a superset of the hours with Points.
 */
export async function lpHours(
  db: Db,
  entry: ReadonlyMap<string, PoolQuote>,
  from: number,
  to: number,
): Promise<number[]> {
  if (entry.size === 0 || from >= to) return [];
  const updates = await db
    .select({
      positionId: positionUpdates.positionId,
      poolId: positionUpdates.poolId,
      lower: positionUpdates.lowerTick,
      upper: positionUpdates.upperTick,
      ts: positionUpdates.ts,
      delta: positionUpdates.liquidityDelta,
    })
    .from(positionUpdates)
    .where(
      and(
        inArray(positionUpdates.poolId, [...entry.keys()]),
        lt(positionUpdates.ts, to),
        minted(db),
      ),
    )
    .orderBy(asc(positionUpdates.ts));

  // Updates stamped alike apply together: a mark sees either all of them or none.
  const groups: { ts: number; updates: typeof updates }[] = [];
  for (const u of updates) {
    const last = groups.at(-1);
    if (last?.ts === u.ts) last.updates.push(u);
    else groups.push({ ts: u.ts, updates: [u] });
  }

  const hours = new Set<number>();
  const liquidity = new Map<string, bigint>();
  let live = 0;
  groups.forEach((g, i) => {
    for (const u of g.updates) {
      const key = `${u.positionId}:${u.poolId}:${u.lower}:${u.upper}`;
      const before = liquidity.get(key) ?? 0n;
      const after = before + u.delta;
      liquidity.set(key, after);
      if (before > 0n !== after > 0n) live += after > 0n ? 1 : -1;
    }
    if (live === 0) return;
    // This state holds at the instants (g.ts, next update time], so it bounds the samples one
    // spacing later: the multiples of the spacing in (g.ts + spacing, next + spacing].
    const until = Math.min((groups[i + 1]?.ts ?? to) + spacing, to - 1);
    const firstMark = g.ts - (g.ts % spacing) + 2 * spacing;
    const lastMark = until - (until % spacing);
    for (let h = hourStart(firstMark); h <= lastMark; h += POINTS_RULES.epochSeconds) {
      if (h >= from) hours.add(h);
    }
  });
  return [...hours];
}
