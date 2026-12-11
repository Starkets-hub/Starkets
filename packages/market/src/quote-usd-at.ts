/**
 * A quote's USD price at a block, read from the database: the API's counterpart of the
 * handlers' `createQuoteUsd`, converting through the same `poolQuoteUsdRay`.
 *
 * The two answer different questions. The handlers price an event at the latest pool swap at or
 * before that event (see `pool-price-book.ts`), so two events in one block can see different
 * prices. The API prices the end of a block: the latest swap at or before `atBlock`, the last
 * swap of the block included.
 */
import { type Network, type QuoteAsset, RAY } from '@starkets/chain';
import { type Db, type DbTx, pools, swaps } from '@starkets/db';
import { and, desc, eq, lte } from 'drizzle-orm';
import { type PoolQuote, poolQuotes, poolQuoteUsdRay } from './pool-quote.ts';

/**
 * A pool-priced answer is exact whether it comes from a swap or from the pool's initial or
 * startup-seeded state: Ekubo moves a pool's price only by swaps, and the indexer stores every
 * swap of the pricing pools, so a pool with no stored swap since its seed or initialisation has
 * not moved. That holds only while the indexer keeps those swaps; any narrowing of the Ekubo
 * Core filter must keep the pricing pools in it.
 */
export interface QuoteUsdAnswer {
  /** USD per whole quote token, RAY-scaled. */
  priceRay: bigint;
}

/** The USD price of `quote` as of the end of block `atBlock`, or null when nothing is known. */
export type QuoteUsdAt = (
  quote: QuoteAsset,
  atBlock: number,
  db: Db | DbTx,
) => Promise<QuoteUsdAnswer | null>;

/**
 * The API's quote price source for `network`. `usdc` is one dollar and `fixed` the configured
 * value. `pool` is the latest stored swap of the quote's pool at or before `atBlock`; with none,
 * the pool's stored state if it was set at or before `atBlock`.
 *
 * Build it once per network at startup: the pricing pools are resolved and validated here, so a
 * misconfigured pool throws at construction rather than on a request. Asking for a pool-priced
 * quote of another network throws.
 */
export function createQuoteUsdAt(network: Network): QuoteUsdAt {
  const pooled = new Map(poolQuotes(network).map((pq) => [pq.quote.address, pq]));
  return async (quote, atBlock, db) => {
    switch (quote.usd.source) {
      case 'usdc':
        return { priceRay: RAY };
      case 'fixed':
        return { priceRay: quote.usd.priceRay };
      case 'pool': {
        const pq = pooled.get(quote.address);
        if (pq === undefined) {
          throw new Error(`${quote.symbol} is not a pool-priced quote of ${network.name}`);
        }
        return poolQuoteUsdAt(pq, atBlock, db);
      }
    }
  };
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
    return { priceRay: poolQuoteUsdRay(pq, swap.sqrtRatio) };
  }
  const [pool] = await db.select().from(pools).where(eq(pools.poolId, pq.poolId));
  if (pool === undefined) return null;
  // The current state may come from a swap after `atBlock`; then only the initial state, if
  // the pool was initialised by then, describes the pool at `atBlock`.
  const { sqrtRatio, updatedBlock, initialSqrtRatio, createdBlock } = pool;
  if (sqrtRatio !== null && updatedBlock !== null && updatedBlock <= atBlock) {
    return { priceRay: poolQuoteUsdRay(pq, sqrtRatio) };
  }
  if (initialSqrtRatio !== null && createdBlock !== null && createdBlock <= atBlock) {
    return { priceRay: poolQuoteUsdRay(pq, initialSqrtRatio) };
  }
  return null;
}
