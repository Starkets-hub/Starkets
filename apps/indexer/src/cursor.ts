/**
 * The committed indexer cursor of a network, read in one place: the poller, the Points job and
 * startup all read it through `readIndexedCursor`, so they agree on where indexing stands and
 * on what an empty table means. The poller moves it only with `claimCursor`, a compare-and-set
 * against the value it read, so a second writer can never commit a range or a rollback on top
 * of the first, even if the writer lock (`writer-lock.ts`) failed.
 */
import type { Network } from '@starkets/chain';
import { type Db, type DbTx, indexerState } from '@starkets/db';
import { and, eq, isNull } from 'drizzle-orm';

export interface IndexedCursor {
  /** Last block whose events are committed; the block below the deployment before any. */
  block: number;
  /** Hash of `block`; null until the first range commits. */
  hash: string | null;
  /** Whether the network has an `indexer_state` row (an idle poll writes one, with no hash). */
  stored: boolean;
}

export async function readIndexedCursor(db: Db | DbTx, network: Network): Promise<IndexedCursor> {
  const [row] = await db
    .select({ block: indexerState.cursorBlock, hash: indexerState.cursorHash })
    .from(indexerState)
    .where(eq(indexerState.network, network.name));
  // Before the first commit, start just below the deployment: nothing earlier can matter.
  return row === undefined
    ? { block: network.deploymentBlock - 1, hash: null, stored: false }
    : { block: row.block, hash: row.hash, stored: true };
}

/**
 * Another writer moved the cursor between this writer's read and its commit. Fatal: the
 * process must stop rather than retry, since two writers means the single-writer lock failed.
 */
export class CursorConflictError extends Error {
  override readonly name = 'CursorConflictError';
  constructor(network: Network, expected: IndexedCursor) {
    super(
      `Another writer advanced the ${network.name} indexer cursor from block ${expected.block}; this indexer stops.`,
    );
  }
}

export interface NextCursor {
  block: number;
  hash: string;
  head: number;
  /** Unix seconds. */
  updatedAt: number;
}

/**
 * Moves the cursor from `expected`, the value this writer read, to `next`: a compare-and-set,
 * run first in a range or rollback transaction. The row lock it takes makes a rival writer's
 * claim wait for this transaction, then find the cursor moved. When the cursor is no longer
 * `expected` (or a rival inserted the first row), it throws `CursorConflictError` and the
 * transaction rolls back with nothing written.
 */
export async function claimCursor(
  tx: DbTx,
  network: Network,
  expected: IndexedCursor,
  next: NextCursor,
): Promise<void> {
  const fields = {
    cursorBlock: next.block,
    cursorHash: next.hash,
    headBlock: next.head,
    updatedAt: next.updatedAt,
  };
  const claimed = expected.stored
    ? await tx
        .update(indexerState)
        .set(fields)
        .where(
          and(
            eq(indexerState.network, network.name),
            eq(indexerState.cursorBlock, expected.block),
            expected.hash === null
              ? isNull(indexerState.cursorHash)
              : eq(indexerState.cursorHash, expected.hash),
          ),
        )
        .returning({ network: indexerState.network })
    : await tx
        .insert(indexerState)
        .values({ network: network.name, ...fields })
        .onConflictDoNothing()
        .returning({ network: indexerState.network });
  if (claimed.length === 0) throw new CursorConflictError(network, expected);
}
