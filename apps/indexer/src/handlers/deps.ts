import type { Network } from '@starkets/chain';
import type { DbTx } from '@starkets/db';
import type { PoolPriceBook } from '../pool-price-book.ts';
import type { QuoteUsdRay } from '../prices.ts';

/** What the handlers are built from. */
export interface HandlerDeps {
  network: Network;
  /** Values swaps and fees in USD; see `prices.ts`. */
  quoteUsdRay: QuoteUsdRay;
  /**
   * The book `quoteUsdRay` reads pool-priced quotes from (see `createQuoteUsd`); the Ekubo
   * handler feeds it each swap of a pricing pool. Required when the network has such quotes.
   */
  poolPrices?: PoolPriceBook;
  /**
   * Called once per launch, inside the range's transaction, right after the token's row is
   * added: the extension point for metadata fetching. It runs where no network I/O may happen,
   * so it should record work to do, never do it.
   */
  onTokenLaunched?: (tx: DbTx, token: string) => Promise<void>;
}
