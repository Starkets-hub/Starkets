/**
 * The indexer's progress as the API reports it: the committed cursor, the chain head it last
 * saw, and when it last wrote either.
 */
import { eq } from 'drizzle-orm';
import type { Db, DbTx } from '../client.ts';
import { indexerState } from '../schema.ts';

export type IndexerProgress = Pick<
  typeof indexerState.$inferSelect,
  'cursorBlock' | 'headBlock' | 'updatedAt'
>;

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
    })
    .from(indexerState)
    .where(eq(indexerState.network, network));
  return row ?? null;
}
