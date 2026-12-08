/**
 * Recomputes `candles` from the stored swaps of launch and entry pools, folding them in chain
 * order with the rule indexing applies (`foldCandles`). A rollback leaves no record of which
 * buckets the orphaned swaps touched, so every token is refolded, one token at a time so that
 * memory holds one token's swaps, never the whole table.
 */
import type { Network } from '@starkets/chain';
import { candles, type DbTx, pools, swaps } from '@starkets/db';
import { and, asc, eq, ne } from 'drizzle-orm';
import { type CandleRow, type CandleTrade, foldCandles } from './candles.ts';
import { quoteDecimals, wholeRay } from './valuation.ts';

// Ten columns a row: 1000 rows stay well under the 65535 bind parameters of one statement.
const INSERT_BATCH = 1000;

export async function rebuildCandles(tx: DbTx, network: Network): Promise<void> {
  await tx.delete(candles);
  const decimals = quoteDecimals(network);
  const charted = ne(pools.kind, 'reference');
  const tokens = await tx
    .selectDistinct({ token: swaps.token })
    .from(swaps)
    .innerJoin(pools, eq(pools.poolId, swaps.poolId))
    .where(charted);
  for (const { token } of tokens) {
    const rows = await tx
      .select({
        ts: swaps.ts,
        priceQuoteRay: swaps.priceQuoteRay,
        priceUsdRay: swaps.priceUsdRay,
        volumeUsdRay: swaps.volumeUsdRay,
        quoteAmount: swaps.quoteAmount,
        token0: pools.token0,
        token1: pools.token1,
      })
      .from(swaps)
      .innerJoin(pools, eq(pools.poolId, swaps.poolId))
      .where(and(eq(swaps.token, token), charted))
      .orderBy(asc(swaps.blockNumber), asc(swaps.txIndex), asc(swaps.eventIndex));
    const trades = rows.map((r): CandleTrade => {
      const quote = r.token0 === token ? r.token1 : r.token0;
      const quoteDec = decimals.get(quote);
      if (quoteDec === undefined) {
        throw new Error(`swap quote ${quote} of ${token} is not a quote asset of ${network.name}`);
      }
      return {
        token,
        ts: r.ts,
        priceQuoteRay: r.priceQuoteRay,
        priceUsdRay: r.priceUsdRay,
        volumeQuoteRay: wholeRay(r.quoteAmount, quoteDec),
        volumeUsdRay: r.volumeUsdRay,
      };
    });
    await insertCandles(tx, foldCandles(trades));
  }
}

async function insertCandles(tx: DbTx, rows: readonly CandleRow[]): Promise<void> {
  for (let i = 0; i < rows.length; i += INSERT_BATCH) {
    await tx.insert(candles).values(rows.slice(i, i + INSERT_BATCH));
  }
}
