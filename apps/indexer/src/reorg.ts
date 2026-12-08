/**
 * Reorg handling: find the fork point among the stored block hashes, then roll every table
 * back to it. Nothing here guesses: a fork deeper than the window is a fatal error.
 */
import { blocks, type Db, type DbTx, rawEventTables, tokens } from '@starkets/db';
import { and, desc, gt, gte, lt } from 'drizzle-orm';
import type { Rpc } from './rpc.ts';

/** How far below the cursor the walk-back looks for a block the chain still has. */
export const REORG_WINDOW = 64;

/** No stored block within `window` blocks below `cursor` is still on the chain. */
export class ReorgTooDeepError extends Error {
  override readonly name = 'ReorgTooDeepError';
  readonly cursor: number;
  readonly window: number;

  constructor(cursor: number, window: number) {
    super(
      `reorg below the cursor ${cursor}: no stored block in [${cursor - window}, ${cursor}) ` +
        'matches the chain; refusing to guess a fork point',
    );
    this.cursor = cursor;
    this.window = window;
  }
}

export interface ForkPoint {
  number: number;
  hash: string;
}

/**
 * The highest stored block below `cursor`, at most `REORG_WINDOW` blocks down, whose hash
 * the chain still has. Stored rows are compared newest first; the first match is the fork.
 */
export async function findFork(db: Db, rpc: Rpc, cursor: number): Promise<ForkPoint> {
  const stored = await db
    .select({ number: blocks.number, hash: blocks.hash })
    .from(blocks)
    .where(and(lt(blocks.number, cursor), gte(blocks.number, cursor - REORG_WINDOW)))
    .orderBy(desc(blocks.number));
  for (const row of stored) {
    const onChain = await rpc.getBlockHeader(row.number);
    if (onChain.hash === row.hash) return row;
  }
  throw new ReorgTooDeepError(cursor, REORG_WINDOW);
}

/**
 * Deletes everything recorded above `fork`: raw event rows, launches (the `tokens` row is the
 * raw record of TokenLaunched) and stored block hashes. Handlers rebuild derived state after.
 */
export async function deleteAbove(tx: DbTx, fork: number): Promise<void> {
  for (const table of rawEventTables) {
    await tx.delete(table).where(gt(table.blockNumber, fork));
  }
  await tx.delete(tokens).where(gt(tokens.launchBlock, fork));
  await tx.delete(blocks).where(gt(blocks.number, fork));
}
