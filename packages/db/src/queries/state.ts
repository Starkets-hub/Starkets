/**
 * The indexer's progress as the API reports it: the committed cursor, the chain head it last
 * saw, when it last wrote either, and when the cursor block was mined.
 */
import { eq } from 'drizzle-orm';
import type { Db, DbTx } from '../client.ts';
import { blocks, indexerState } from '../schema.ts';

export type IndexerProgress = Pick<
  typeof indexerState.$inferSelect,
  'cursorBlock' | 'headBlock' | 'updatedAt'
> & {
  /**
   * Timestamp of the cursor block from the stored block hashes; null when it has no row, which
   * happens only before the first range commits (every range stores its last block, and
   * neither pruning nor a rollback removes the cursor's).
   */
  cursorTimestamp: number | null;
};

/** The network's indexer progress, or null before the indexer's first commit. */
export async function indexerProgress(
  db: Db | DbTx,
  network: (typeof indexerState.$inferSelect)['network'],
): Promise<IndexerProgress | null> {
  const [row] = await db
    .select({
      cursorBlock: indexerState.cursorBlock,
      headBlock: indexerState.headBlock,
      updatedAt: indexerState.updatedAt,
      cursorTimestamp: blocks.timestamp,
    })
    .from(indexerState)
    .leftJoin(blocks, eq(blocks.number, indexerState.cursorBlock))
    .where(eq(indexerState.network, network));
  return row ?? null;
}
