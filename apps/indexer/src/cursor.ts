/**
 * The committed indexer cursor of a network, read in one place: the poller, the Points job and
 * startup all read it through `readIndexedCursor`, so they agree on where indexing stands and
 * on what an empty table means.
 */
import type { Network } from '@starkets/chain';
import { type Db, type DbTx, indexerState } from '@starkets/db';
import { eq } from 'drizzle-orm';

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
