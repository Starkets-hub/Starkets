/**
 * Ekubo Positions NFTs: liquidity changes in followed pools from `PositionUpdated` and owners
 * from NFT transfers, as raw rows plus the current `positions` row.
 *
 * A `positions` row is derived only for an NFT whose mint (a transfer from 0x0) is stored.
 * Liquidity deposited before indexing began is unknown, so a later withdrawal of it would
 * drive a derived balance negative; such positions keep only their raw rows.
 */
import { type DbTx, positions, positionTransfers, positionUpdates, ZERO_FELT } from '@starkets/db';
import { and, desc, eq, sql } from 'drizzle-orm';
import type { EventMeta } from '../poller.ts';
import { rawColumns } from './raw.ts';
import { numeric } from './sql.ts';

export interface PositionChange {
  positionId: bigint;
  poolId: string;
  lowerTick: bigint;
  upperTick: bigint;
  /** Signed. */
  liquidityDelta: bigint;
}

/** Stores a liquidity change and applies it to the position. */
export async function recordPositionUpdate(
  tx: DbTx,
  change: PositionChange,
  meta: EventMeta,
): Promise<void> {
  const inserted = await tx
    .insert(positionUpdates)
    .values({ ...rawColumns(meta), ...change })
    .onConflictDoNothing()
    .returning({ txHash: positionUpdates.txHash });
  if (inserted.length === 0) return;

  // Update first: a withdrawal is a negative delta, which an upsert would propose as a new row
  // and fail the liquidity CHECK on, even though the row exists.
  const updated = await tx
    .update(positions)
    .set({ liquidity: sql`${positions.liquidity} + ${numeric(change.liquidityDelta)}` })
    .where(eq(positions.positionId, change.positionId))
    .returning({ positionId: positions.positionId });
  if (updated.length > 0) return;
  if (!(await isMinted(tx, change.positionId))) return;
  await tx.insert(positions).values({
    positionId: change.positionId,
    poolId: change.poolId,
    // The mint is stored, so the owner is too.
    owner: await latestOwner(tx, change.positionId),
    lowerTick: change.lowerTick,
    upperTick: change.upperTick,
    liquidity: change.liquidityDelta,
  });
}

/** Stores an NFT transfer and moves the position to its new owner. */
export async function recordPositionTransfer(
  tx: DbTx,
  transfer: { positionId: bigint; from: string; to: string },
  meta: EventMeta,
): Promise<void> {
  const inserted = await tx
    .insert(positionTransfers)
    .values({ ...rawColumns(meta), ...transfer })
    .onConflictDoNothing()
    .returning({ txHash: positionTransfers.txHash });
  if (inserted.length === 0) return;
  await tx
    .update(positions)
    .set({ owner: transfer.to })
    .where(eq(positions.positionId, transfer.positionId));
}

/** Whether the mint of `positionId` is stored. */
async function isMinted(tx: DbTx, positionId: bigint): Promise<boolean> {
  const rows = await tx
    .select({ positionId: positionTransfers.positionId })
    .from(positionTransfers)
    .where(and(eq(positionTransfers.positionId, positionId), eq(positionTransfers.from, ZERO_FELT)))
    .limit(1);
  return rows.length > 0;
}

/** The recipient of the latest stored transfer of `positionId`; the zero address if none. */
async function latestOwner(tx: DbTx, positionId: bigint): Promise<string> {
  const [row] = await tx
    .select({ to: positionTransfers.to })
    .from(positionTransfers)
    .where(eq(positionTransfers.positionId, positionId))
    .orderBy(
      desc(positionTransfers.blockNumber),
      desc(positionTransfers.txIndex),
      desc(positionTransfers.eventIndex),
    )
    .limit(1);
  return row?.to ?? ZERO_FELT;
}

/**
 * Recomputes every position from the stored updates and transfers, as indexing builds it: only
 * NFTs whose mint is stored, each with the pool and bounds of its first update, the sum of all
 * its deltas, and the recipient of its latest transfer.
 */
export async function rebuildPositions(tx: DbTx): Promise<void> {
  await tx.delete(positions);
  const u = positionUpdates;
  const t = positionTransfers;
  await tx.execute(sql`
    insert into ${positions} (position_id, pool_id, owner, lower_tick, upper_tick, liquidity)
    select distinct on (${u.positionId})
      ${u.positionId}, ${u.poolId},
      coalesce((select ${t.to} from ${t} where ${t.positionId} = ${u.positionId}
        order by ${desc(t.blockNumber)}, ${desc(t.txIndex)}, ${desc(t.eventIndex)} limit 1),
        ${ZERO_FELT}),
      ${u.lowerTick}, ${u.upperTick},
      sum(${u.liquidityDelta}) over (partition by ${u.positionId})
    from ${u}
    where exists (select 1 from ${t}
      where ${t.positionId} = ${u.positionId} and ${t.from} = ${ZERO_FELT})
    order by ${u.positionId}, ${u.blockNumber}, ${u.txIndex}, ${u.eventIndex}`);
}
