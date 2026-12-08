/**
 * Quote asset USD prices. Handlers value swaps and fees in USD through a `QuoteUsdRay`, which
 * is injected so that pool-derived sources can be added behind the same type.
 */
import { type Network, RAY } from '@starkets/chain';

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
