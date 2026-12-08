/**
 * Trader and creator Points of one epoch, from swaps in launch pools.
 *
 * Only `pools.kind = 'launch'` counts: reference-pool rows (priced quote assets) and entry-pool
 * swaps (stock trading) share the `swaps` table but are not launch-token trading.
 */
import {
  type Db,
  type DbTx,
  type PointsKind,
  pointsLedger,
  pools,
  swaps,
  tokens,
  ZERO_FELT,
} from '@starkets/db';
import { and, eq, gte, lt, ne, sql } from 'drizzle-orm';
import { dayStart, POINTS_RULES, usdToMicro } from './points-rules.ts';

/** One ledger row of an epoch, before its `epoch_start` is attached. */
export interface PointsEntry {
  account: string;
  kind: PointsKind;
  ref: string;
  amountMicro: bigint;
}

const inLaunchPoolsDuring = (from: number, to: number) =>
  and(eq(pools.kind, 'launch'), gte(swaps.ts, from), lt(swaps.ts, to));

/**
 * Trader Points of the epoch at `h`: each account's volume from swaps of at least $1, summed in
 * RAY, at 1 point per dollar, then held to what is left of the account's daily cap. The cap
 * already used is read from the ledger's earlier epochs of the same UTC day, so epochs must be
 * computed in time order, which `runPointsEpochs` does.
 */
export async function traderEntries(tx: DbTx, h: number): Promise<PointsEntry[]> {
  const rules = POINTS_RULES.trader;
  const volumes = await tx
    .select({
      account: swaps.trader,
      volumeRay: sql`sum(${swaps.volumeUsdRay})`.mapWith(swaps.volumeUsdRay),
    })
    .from(swaps)
    .innerJoin(pools, eq(pools.poolId, swaps.poolId))
    .where(
      and(
        inLaunchPoolsDuring(h, h + POINTS_RULES.epochSeconds),
        // The zero address marks a swap whose sender is unknown: nobody to credit.
        ne(swaps.trader, ZERO_FELT),
        gte(swaps.volumeUsdRay, rules.minSwapUsdRay),
      ),
    )
    .groupBy(swaps.trader);
  if (volumes.length === 0) return [];

  const used = await tx
    .select({
      account: pointsLedger.account,
      micro: sql`sum(${pointsLedger.amountMicro})`.mapWith(pointsLedger.amountMicro),
    })
    .from(pointsLedger)
    .where(
      and(
        eq(pointsLedger.kind, 'trader'),
        gte(pointsLedger.epochStart, dayStart(h)),
        lt(pointsLedger.epochStart, h),
      ),
    )
    .groupBy(pointsLedger.account);
  const usedToday = new Map(used.map((r) => [r.account, r.micro]));

  const out: PointsEntry[] = [];
  for (const { account, volumeRay } of volumes) {
    const left = rules.dailyCapMicro - (usedToday.get(account) ?? 0n);
    const uncapped = usdToMicro(volumeRay, rules.microPerUsd);
    const amountMicro = uncapped < left ? uncapped : left;
    if (amountMicro > 0n) out.push({ account, kind: 'trader', ref: rules.ref, amountMicro });
  }
  return out;
}

/**
 * Creator Points of the epoch at `h`: 0.2 points per dollar of volume on each token the account
 * created, per token. A swap by the creator or by the token's payout wallet (the creator's
 * other known address) is left out; a swap by an unknown sender (the zero address) is not,
 * since it is nobody's self-trade.
 */
export async function creatorEntries(tx: DbTx, h: number): Promise<PointsEntry[]> {
  const rows = await tx
    .select({
      account: tokens.creator,
      token: swaps.token,
      volumeRay: sql`sum(${swaps.volumeUsdRay})`.mapWith(swaps.volumeUsdRay),
    })
    .from(swaps)
    .innerJoin(pools, eq(pools.poolId, swaps.poolId))
    .innerJoin(tokens, eq(tokens.address, swaps.token))
    .where(
      and(
        inLaunchPoolsDuring(h, h + POINTS_RULES.epochSeconds),
        ne(swaps.trader, tokens.creator),
        ne(swaps.trader, tokens.payoutWallet),
      ),
    )
    .groupBy(tokens.creator, swaps.token);
  const out: PointsEntry[] = [];
  for (const { account, token, volumeRay } of rows) {
    const amountMicro = usdToMicro(volumeRay, POINTS_RULES.creator.microPerUsd);
    if (amountMicro > 0n) out.push({ account, kind: 'creator', ref: token, amountMicro });
  }
  return out;
}

/**
 * Epoch starts in `[from, to)` with at least one launch-pool swap: the only hours that can hold
 * trader or creator Points.
 */
export async function swapHours(db: Db, from: number, to: number): Promise<number[]> {
  const hour = sql<string>`(${swaps.ts} - ${swaps.ts} % ${POINTS_RULES.epochSeconds})::text`;
  const rows = await db
    .selectDistinct({ h: hour })
    .from(swaps)
    .innerJoin(pools, eq(pools.poolId, swaps.poolId))
    .where(inLaunchPoolsDuring(from, to));
  return rows.map((r) => Number(r.h));
}
