/**
 * The one conversion from an Ekubo pool's sqrt ratio to the USD price of a pool-priced quote.
 * The handlers' in-memory source and the API's database source both price through it, so the
 * two can never disagree on the same pool state.
 */
import {
  memePriceRay,
  mulDiv,
  type Network,
  type PoolKey,
  poolId,
  type QuoteAsset,
  RAY,
} from '@starkets/chain';
import type { PoolKind } from '@starkets/db';

/** A quote asset priced from an Ekubo pool, seen from the quote's side of that pool. */
export interface PoolQuote {
  quote: QuoteAsset;
  poolKey: PoolKey;
  poolId: string;
  /** `reference` for a crypto quote's USD pool, `entry` for a stock's official pool. */
  poolKind: Extract<PoolKind, 'reference' | 'entry'>;
  quoteIsToken0: boolean;
  /** The pool's other token, which must have a static USD price (in practice USDC). */
  counter: string;
  counterDecimals: number;
  counterUsdRay: bigint;
}

/**
 * Every pool-priced quote of `network`. Throws when a pool's other token is not a quote with a
 * static USD price: chaining pool prices would make one stale pool silently skew another.
 */
export function poolQuotes(network: Network): PoolQuote[] {
  const byAddress = new Map(network.quotes.map((q) => [q.address, q]));
  const out: PoolQuote[] = [];
  for (const quote of network.quotes) {
    if (quote.usd.source !== 'pool') continue;
    const key = quote.usd.poolKey;
    const quoteIsToken0 = key.token0 === quote.address;
    const counter = quoteIsToken0 ? key.token1 : key.token0;
    const asset = byAddress.get(counter);
    if (asset === undefined || asset.usd.source === 'pool') {
      throw new Error(
        `${quote.symbol} is priced from a pool against ${asset?.symbol ?? counter}, ` +
          'which has no USDC or fixed USD price in the network config',
      );
    }
    out.push({
      quote,
      poolKey: key,
      poolId: poolId(key),
      poolKind: quote.kind === 'stock' ? 'entry' : 'reference',
      quoteIsToken0,
      counter,
      counterDecimals: asset.decimals,
      counterUsdRay: asset.usd.source === 'usdc' ? RAY : asset.usd.priceRay,
    });
  }
  return out;
}

/**
 * USD per whole quote token, RAY-scaled and floored, at the pool state `sqrtRatio`: the quote's
 * price in the other token, exactly as the swap handler prices a swap's token, times that
 * token's USD price.
 */
export function poolQuoteUsdRay(pq: PoolQuote, sqrtRatio: bigint): bigint {
  const inCounter = memePriceRay(
    sqrtRatio,
    pq.quoteIsToken0,
    pq.quote.decimals,
    pq.counterDecimals,
  );
  return pq.counterUsdRay === RAY ? inCounter : mulDiv(inCounter, pq.counterUsdRay, RAY);
}
