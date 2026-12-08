/**
 * A quote's USD price at a block, read from the database: the API's counterpart of the
 * handlers' `createQuoteUsd`, following the definition in `pool-price-book.ts` and converting
 * through the same `poolQuoteUsdRay`.
 */
import { type Network, type QuoteAsset, RAY } from '@starkets/chain';
import { type Db, type DbTx, pools, swaps } from '@starkets/db';
import { and, desc, eq, lte } from 'drizzle-orm';
import { type PoolQuote, poolQuotes, poolQuoteUsdRay } from './pool-quote.ts';

export interface QuoteUsdAnswer {
  /** USD per whole quote token, RAY-scaled. */
  priceRay: bigint;
  /**
   * True when the price is not from a swap: the pool has no swap at or before the block yet, so
   * the price is its initial or startup-seeded state, which the chain may have moved since.
   */
  stale: boolean;
}

/**
 * The USD price of `quote` as of the end of block `atBlock`. `usdc` is one dollar and `fixed`
 * the configured value. `pool` is the latest stored swap of the quote's pool at or before
 * `atBlock`; with none, the pool's stored state (flagged stale) if it was set at or before
 * `atBlock`. Null when nothing is known.
 */
export async function quoteUsdAt(
  quote: QuoteAsset,
  atBlock: number,
  db: Db | DbTx,
  network: Network,
): Promise<QuoteUsdAnswer | null> {
  switch (quote.usd.source) {
    case 'usdc':
      return { priceRay: RAY, stale: false };
    case 'fixed':
      return { priceRay: quote.usd.priceRay, stale: false };
    case 'pool':
      return poolQuoteUsdAt(poolQuoteOf(network, quote), atBlock, db);
  }
}

function poolQuoteOf(network: Network, quote: QuoteAsset): PoolQuote {
  const pq = poolQuotes(network).find((q) => q.quote.address === quote.address);
  if (pq === undefined) {
    throw new Error(`${quote.symbol} is not a pool-priced quote of ${network.name}`);
  }
  return pq;
}

async function poolQuoteUsdAt(
  pq: PoolQuote,
  atBlock: number,
  db: Db | DbTx,
): Promise<QuoteUsdAnswer | null> {
  const [swap] = await db
    .select({ sqrtRatio: swaps.sqrtRatioAfter })
    .from(swaps)
    .where(and(eq(swaps.poolId, pq.poolId), lte(swaps.blockNumber, atBlock)))
    .orderBy(desc(swaps.blockNumber), desc(swaps.txIndex), desc(swaps.eventIndex))
    .limit(1);
  if (swap !== undefined) {
    return { priceRay: poolQuoteUsdRay(pq, swap.sqrtRatio), stale: false };
  }
  const [pool] = await db.select().from(pools).where(eq(pools.poolId, pq.poolId));
  if (pool === undefined) return null;
  // The current state may come from a swap after `atBlock`; then only the initial state, if
  // the pool was initialised by then, describes the pool at `atBlock`.
  const { sqrtRatio, updatedBlock, initialSqrtRatio, createdBlock } = pool;
  if (sqrtRatio !== null && updatedBlock !== null && updatedBlock <= atBlock) {
    return { priceRay: poolQuoteUsdRay(pq, sqrtRatio), stale: true };
  }
  if (initialSqrtRatio !== null && createdBlock !== null && createdBlock <= atBlock) {
    return { priceRay: poolQuoteUsdRay(pq, initialSqrtRatio), stale: true };
  }
  return null;
}
