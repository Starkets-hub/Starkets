/**
 * Quote asset USD prices for the handlers, which value swaps and fees through an injected
 * `QuoteUsdRay`. The rest of the market data lives beside it:
 * - `pool-quote.ts`: the one sqrt ratio to USD conversion of a pool-priced quote;
 * - `pool-price-book.ts`: the handlers' latest pool prices, and the definition of the price at
 *   an event;
 * - `quote-usd-at.ts`: the same price at a block, read from the database (API side);
 * - `reference-pools.ts`: startup seeding of pricing pools initialised before indexing;
 * - `stock-reference.ts`, `calendar.ts`, `deviation.ts`: Pyth reference, NYSE sessions and the
 *   pool-to-reference deviation.
 *
 * Startup order for a network with pool-priced quotes: `seedPricingPools` at the indexed cursor,
 * then `PoolPriceBook.load`, then handlers built with `createQuoteUsd(network, book)` and
 * `poolPrices: book`.
 */
import { type Network, RAY } from '@starkets/chain';
import type { PoolPriceBook } from './pool-price-book.ts';
import { poolQuoteUsdRay } from './pool-quote.ts';

/**
 * USD per whole `quote` token at the end of `blockNumber`, RAY-scaled. Synchronous: it is
 * called inside a range's transaction, where no network I/O may happen. A source that needs
 * chain data loads it before the range commits.
 */
export type QuoteUsdRay = (quote: string, blockNumber: number) => bigint;

/** A quote the source cannot price; the range fails rather than storing a wrong value. */
export class UnpricedQuoteError extends Error {
  override readonly name = 'UnpricedQuoteError';
}

/**
 * The sources that need no chain data: `usdc` is one dollar, `fixed` is the network config
 * value (with its environment override already applied). A `pool` source throws: pool prices
 * come from the reference pools' swaps, which this source does not read.
 */
export function staticQuoteUsd(network: Network): QuoteUsdRay {
  const assets = new Map(network.quotes.map((q) => [q.address, q]));
  return (quote) => {
    const asset = assets.get(quote);
    if (asset === undefined) {
      throw new UnpricedQuoteError(`${quote} is not a quote asset of ${network.name}`);
    }
    switch (asset.usd.source) {
      case 'usdc':
        return RAY;
      case 'fixed':
        return asset.usd.priceRay;
      case 'pool':
        throw new UnpricedQuoteError(
          `${asset.symbol} is priced from a pool; the static source has no pool prices`,
        );
    }
  };
}

/**
 * The indexer's source: `usdc` and `fixed` as in `staticQuoteUsd`, and `pool` from `book`, whose
 * definition of "the price at an event" is the one in `pool-price-book.ts`. A pool-priced quote
 * with no swap and no stored state throws `UnpricedQuoteError`.
 */
export function createQuoteUsd(network: Network, book: PoolPriceBook): QuoteUsdRay {
  const staticUsd = staticQuoteUsd(network);
  const pooled = new Map(book.quotes.map((pq) => [pq.quote.address, pq]));
  return (quote, blockNumber) => {
    const pq = pooled.get(quote);
    if (pq === undefined) return staticUsd(quote, blockNumber);
    const sqrtRatio = book.latest(pq.poolId);
    if (sqrtRatio === null) {
      throw new UnpricedQuoteError(
        `${pq.quote.symbol} has no USD price at block ${blockNumber}: pool ${pq.poolId} has no swap or stored state`,
      );
    }
    return poolQuoteUsdRay(pq, sqrtRatio);
  };
}
