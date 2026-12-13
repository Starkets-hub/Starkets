/**
 * Every request reads inside one repeatable-read, read-only transaction with a statement
 * timeout, so its rows are one consistent snapshot and no query can run unbounded. The
 * snapshot's indexer progress becomes the response `meta`, and its quote USD prices are looked
 * up at most once per quote.
 */
import type { QuoteAsset } from '@starkets/chain';
import type { DbTx } from '@starkets/db';
import { type IndexerProgress, indexerProgress, stockQuoteTokens } from '@starkets/db/queries';
import { sql } from 'drizzle-orm';
import { type ApiContext, nowSec } from './context.ts';
import { ApiError, databaseUnavailable, notIndexed, toApiError } from './errors.ts';

export interface Meta {
  network: ApiContext['network']['name'];
  indexed_block: number;
  lag_seconds: number;
}

export interface ReadScope {
  tx: DbTx;
  progress: IndexerProgress;
  meta: Meta;
  /**
   * USD per whole `quote` at the end of the indexed block, RAY-scaled: the same price the
   * indexer values swaps at, from a swap or from a pool's initial or seeded state alike. Null
   * for a quote with no config or no known price.
   */
  quoteUsd(quote: string): Promise<bigint | null>;
  quote(address: string): QuoteAsset | undefined;
  /**
   * Decimals of `quote`, to scale its raw amounts. Throws (an internal error) for a quote the
   * network config does not list: amounts are never scaled by a guess.
   */
  quoteDecimals(quote: string): number;
  /**
   * The stock quotes as of this snapshot: the enrolled stocks of the network config, and every
   * quote an executed QuoteRegistry config ever marked as a stock (a stock quote can go live
   * on-chain before any config release names it). Read once per request, never cached across
   * requests.
   */
  stockQuotes(): Promise<ReadonlySet<string>>;
}

/**
 * Whether a token quoted in `quote` is stock-paired, against a request's `stockQuotes()`: the
 * one definition behind `pair=stocks`, `filter=stock` and the stock tier of the geo edge.
 */
export const isStockPaired = (stockQuotes: ReadonlySet<string>, quote: string): boolean =>
  stockQuotes.has(quote);

/**
 * How stale the index is at `now` (unix seconds), the larger of two measures:
 *
 * - liveness, the seconds since the indexer last committed or polled (`updated_at`); this is
 *   the whole lag once the indexer has caught up, since the cursor block may be old on a quiet
 *   chain;
 * - while the cursor is behind the head, the age of the cursor block itself, so a catch-up
 *   hours behind reads as hours, however often its ranges commit. With no stored row for the
 *   cursor block (only before the first range commits), liveness alone answers, and
 *   `lag_blocks` on `/v1/health` still shows the distance.
 */
export function lagSeconds(now: number, progress: IndexerProgress): number {
  const liveness = now - progress.updatedAt;
  const behind = progress.cursorBlock < progress.headBlock && progress.cursorTimestamp !== null;
  const blockAge = behind ? now - (progress.cursorTimestamp as number) : 0;
  return Math.max(0, liveness, blockAge);
}

/** A stored row names a quote the network config does not list, so its decimals are unknown. */
export class UnknownQuoteError extends Error {
  override readonly name = 'UnknownQuoteError';
  constructor(network: string, quote: string) {
    super(`quote ${quote} has no config on ${network}, so its amounts cannot be scaled`);
  }
}

export function metaOf(ctx: ApiContext, progress: IndexerProgress): Meta {
  return {
    network: ctx.network.name,
    indexed_block: progress.cursorBlock,
    lag_seconds: lagSeconds(nowSec(ctx), progress),
  };
}

/**
 * Runs `fn` in a read-only, time-limited transaction; 503 before anything is indexed. A failure
 * before the transaction's first statement answers is the database being unreachable, whatever
 * the driver calls it (a closed pool, a refused or timed-out connection).
 */
export async function read<T>(ctx: ApiContext, fn: (scope: ReadScope) => Promise<T>): Promise<T> {
  let begun = false;
  try {
    return await transaction(ctx, fn, () => {
      begun = true;
    });
  } catch (err) {
    if (err instanceof ApiError) throw err;
    const mapped = toApiError(err);
    throw mapped.code === 'internal_error' && !begun ? databaseUnavailable() : mapped;
  }
}

function transaction<T>(
  ctx: ApiContext,
  fn: (scope: ReadScope) => Promise<T>,
  onBegun: () => void,
): Promise<T> {
  const timeout = Math.trunc(ctx.statementTimeoutMs);
  return ctx.db.transaction(
    async (tx) => {
      // SET takes no bind parameters; the value is an integer from config.
      await tx.execute(sql.raw(`set local statement_timeout = ${timeout}`));
      onBegun();
      const progress = await indexerProgress(tx, ctx.network.name);
      if (progress === null) throw notIndexed();
      const prices = new Map<string, Promise<bigint | null>>();
      const quoteUsd = (address: string) => {
        let price = prices.get(address);
        if (price === undefined) {
          const asset = ctx.quotes.get(address);
          price =
            asset === undefined
              ? Promise.resolve(null)
              : ctx
                  .quoteUsdAt(asset, progress.cursorBlock, tx)
                  .then((a) => (a === null ? null : a.priceRay));
          prices.set(address, price);
        }
        return price;
      };
      let stocks: Promise<ReadonlySet<string>> | undefined;
      const stockQuotes = () => {
        stocks ??= stockQuoteTokens(tx).then(
          (onChain) => new Set([...ctx.network.stocks.map((s) => s.address), ...onChain]),
        );
        return stocks;
      };
      return fn({
        tx,
        progress,
        meta: metaOf(ctx, progress),
        quoteUsd,
        quote: (address) => ctx.quotes.get(address),
        quoteDecimals: (address) => {
          const asset = ctx.quotes.get(address);
          if (asset === undefined) throw new UnknownQuoteError(ctx.network.name, address);
          return asset.decimals;
        },
        stockQuotes,
      });
    },
    // Repeatable read: every statement of the request sees the snapshot of its first, so no
    // indexer commit can land between two of its queries.
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}
