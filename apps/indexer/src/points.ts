/**
 * The Points job: hourly epochs of trader, creator and LP Points, written to `points_ledger`.
 * The rules and rates are in `points-rules.ts`; each kind is computed in its own module.
 *
 * Which epochs are done is derived from the ledger alone (no marker table): epochs are written
 * strictly in time order, each in its own transaction, so every hour up to the latest
 * `epoch_start` in the ledger has been computed, and an hour of that prefix without rows simply
 * had nothing to count. A rollback deletes a suffix, which keeps that true. A run therefore
 * starts after the latest stored epoch, and visits only the hours that can hold Points (hours
 * with a launch-pool swap, or with liquidity in an entry pool), so quiet hours cost nothing.
 *
 * Consistency with the poller, which may run concurrently:
 * - A run anchors on the committed cursor block and its stored hash. Each epoch transaction
 *   first checks that the anchor block is still stored with that hash; if a reorg replaced or
 *   removed it, the run stops, since the hours it planned may no longer be fully indexed or may
 *   have changed. The next run starts again from the ledger.
 * - Epoch transactions and the rollback below take the same transaction-scoped advisory lock
 *   before touching the ledger, so a rollback never interleaves with an epoch: either the epoch
 *   commits first and the rollback then deletes it, or it starts after the rollback and sees
 *   the rolled-back tables.
 *
 * Block timestamps are taken as non-decreasing along the chain, as the sequencer produces them.
 */
import type { Network } from '@starkets/chain';
import { blocks, type Db, type DbTx, pointsLedger } from '@starkets/db';
import { createQuoteUsdAt } from '@starkets/market';
import { eq, gte, max, sql } from 'drizzle-orm';
import { readIndexedCursor } from './cursor.ts';
import { entryPools, lpEntries, lpHours } from './points-lp.ts';
import { hourStart, POINTS_RULES } from './points-rules.ts';
import { creatorEntries, swapHours, traderEntries } from './points-trader.ts';
import type { Handler } from './poller.ts';

export { POINTS_RULES } from './points-rules.ts';

/** Advisory lock key that serialises ledger writers: the ASCII bytes of "stkpoint". */
const POINTS_LOCK_KEY = '8319392542309838452';

async function lockPointsLedger(tx: DbTx): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(${POINTS_LOCK_KEY}::int8)`);
}

interface Anchor {
  number: number;
  hash: string;
  ts: number;
}

/** The committed cursor block of `network`, or null before the first range commits. */
async function indexedCursor(db: Db, network: Network): Promise<Anchor | null> {
  const cursor = await readIndexedCursor(db, network);
  if (cursor.hash === null) return null;
  const [row] = await db
    .select({ number: blocks.number, hash: blocks.hash, ts: blocks.timestamp })
    .from(blocks)
    .where(eq(blocks.number, cursor.block));
  return row ?? null;
}

async function anchorHolds(tx: DbTx, anchor: Anchor): Promise<boolean> {
  const [row] = await tx
    .select({ hash: blocks.hash })
    .from(blocks)
    .where(eq(blocks.number, anchor.number));
  return row?.hash === anchor.hash;
}

/**
 * Computes every UTC hour `[h, h + 3600)` that ends at or before both `upToBlockTs` and the
 * committed cursor block's timestamp and is not in the ledger yet, oldest first, one
 * transaction per epoch. Rows of amount 0 are never written. Returns the number of epochs that
 * wrote rows; a second run over the same data writes nothing and returns 0. Once `signal`
 * aborts, the run stops before its next epoch: the epoch in flight commits, and the next run
 * starts after it.
 */
export async function runPointsEpochs(
  db: Db,
  network: Network,
  upToBlockTs: number,
  signal?: AbortSignal,
): Promise<number> {
  const anchor = await indexedCursor(db, network);
  if (anchor === null) return 0;
  // Epochs starting before `to` are complete: they end at or before the bound.
  const to = hourStart(Math.min(upToBlockTs, anchor.ts));
  const [latest] = await db.select({ h: max(pointsLedger.epochStart) }).from(pointsLedger);
  const from = latest?.h == null ? 0 : latest.h + POINTS_RULES.epochSeconds;
  if (from >= to) return 0;

  const entry = entryPools(network);
  const hours = [
    ...new Set([...(await swapHours(db, from, to)), ...(await lpHours(db, entry, from, to))]),
  ].sort((a, b) => a - b);
  const quoteUsdAt = createQuoteUsdAt(network);

  let written = 0;
  for (const h of hours) {
    if (signal?.aborted === true) break;
    const outcome = await db.transaction(async (tx) => {
      await lockPointsLedger(tx);
      if (!(await anchorHolds(tx, anchor))) return 'stale' as const;
      const entries = [
        ...(await traderEntries(tx, h)),
        ...(await creatorEntries(tx, h)),
        ...(await lpEntries(tx, h, entry, quoteUsdAt)),
      ];
      if (entries.length === 0) return 'empty' as const;
      const inserted = await tx
        .insert(pointsLedger)
        .values(entries.map((e) => ({ ...e, epochStart: h })))
        .onConflictDoNothing()
        .returning({ id: pointsLedger.id });
      return inserted.length > 0 ? ('written' as const) : ('empty' as const);
    });
    if (outcome === 'stale') break;
    if (outcome === 'written') written++;
  }
  return written;
}

/** The fork block of a rollback has no stored row, so the Points cutoff hour is unknown. */
export class PointsForkUnknownError extends Error {
  override readonly name = 'PointsForkUnknownError';
  readonly fork: number;

  constructor(fork: number) {
    super(
      `fork block ${fork} is not stored: its timestamp, the Points rollback cutoff, is unknown`,
    );
    this.fork = fork;
  }
}

/**
 * The Points side of a reorg rollback, run by the poller after the raw rows above the fork are
 * gone. It deletes every epoch from the hour of the fork block on: every removed event is in a
 * block after the fork, stamped at or after the fork block's time, so no earlier epoch saw it,
 * while that hour itself and everything later may have (LP state and the daily cap carry
 * forward). The fork block's own row is always stored, since the fork is found among stored
 * blocks. If it is missing, the cutoff is unknown: the handler throws `PointsForkUnknownError`,
 * which aborts the whole rollback transaction rather than guess. It follows no contract and
 * handles no event.
 */
export function createPointsRollbackHandler(): Handler {
  return {
    addresses: () => [],
    handle: async () => {},
    async rebuild(tx, fromBlock) {
      await lockPointsLedger(tx);
      const [fork] = await tx
        .select({ ts: blocks.timestamp })
        .from(blocks)
        .where(eq(blocks.number, fromBlock));
      if (fork === undefined) throw new PointsForkUnknownError(fromBlock);
      await tx.delete(pointsLedger).where(gte(pointsLedger.epochStart, hourStart(fork.ts)));
    },
  };
}
