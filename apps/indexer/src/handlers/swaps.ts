/**
 * Ekubo swaps in followed pools: the raw `swaps` row, valued in the quote and in USD, then the
 * pool state and the candles it moves.
 */
import { type DecodedEvent, memePriceRay, mulDiv, RAY } from '@starkets/chain';
import { type DbTx, type SwapSide, swaps, tradeRouterSwaps, ZERO_FELT } from '@starkets/db';
import { eq } from 'drizzle-orm';
import type { EventMeta } from '../poller.ts';
import type { QuoteUsdRay } from '../prices.ts';
import { upsertCandles } from './candles.ts';
import { applySwapState, ensurePool, type FollowedPool } from './pools.ts';
import { rawColumns } from './raw.ts';
import { wholeRay } from './valuation.ts';

type EkuboSwapped = Extract<DecodedEvent, { kind: 'EkuboSwapped' }>;

const abs = (v: bigint) => (v < 0n ? -v : v);

/**
 * Stores a swap. `trader` is the account that traded (the transaction's sender, or the user's
 * account in a gasless outside execution; see `trader.ts`), or the zero address when there is
 * none (an L1 handler) or it was not resolved (reference pools): Points must skip those rows.
 *
 * Swaps of quote reference pools are stored as well, since the pool rebuild and pool-priced
 * quotes read them. There `token` is the priced quote asset, `side` and `meme_amount` are
 * relative to it and `trader` is the zero address; they get no candles. Every market consumer
 * (trade lists, volume, trending, candles, Points) must keep only launch and entry pools.
 */
export async function recordSwap(
  tx: DbTx,
  pool: FollowedPool,
  ev: EkuboSwapped,
  meta: EventMeta,
  quoteUsdRay: QuoteUsdRay,
): Promise<void> {
  const tokenDelta = pool.tokenIsToken0 ? ev.delta.amount0 : ev.delta.amount1;
  const quoteDelta = pool.tokenIsToken0 ? ev.delta.amount1 : ev.delta.amount0;
  // Deltas are the pool's side: the pool paying the token out means the trader bought it.
  const side: SwapSide = tokenDelta < 0n || (tokenDelta === 0n && quoteDelta > 0n) ? 'buy' : 'sell';
  const quoteAmount = abs(quoteDelta);
  const quoteUsd = quoteUsdRay(pool.quote, meta.blockNumber);
  const priceQuoteRay = memePriceRay(
    ev.sqrtRatioAfter,
    pool.tokenIsToken0,
    pool.tokenDecimals,
    pool.quoteDecimals,
  );
  const priceUsdRay = mulDiv(priceQuoteRay, quoteUsd, RAY);
  const volumeQuoteRay = wholeRay(quoteAmount, pool.quoteDecimals);
  const volumeUsdRay = mulDiv(volumeQuoteRay, quoteUsd, RAY);

  const inserted = await tx
    .insert(swaps)
    .values({
      ...rawColumns(meta),
      poolId: pool.poolId,
      token: pool.token,
      trader: meta.trader ?? ZERO_FELT,
      side,
      memeAmount: abs(tokenDelta),
      quoteAmount,
      priceQuoteRay,
      priceUsdRay,
      volumeUsdRay,
      sqrtRatioAfter: ev.sqrtRatioAfter,
      tickAfter: ev.tickAfter,
      liquidityAfter: ev.liquidityAfter,
      viaTradeRouter: await hasTradeRouterSwap(tx, meta.txHash),
    })
    .onConflictDoNothing()
    .returning({ txHash: swaps.txHash });
  if (inserted.length === 0) return;

  await ensurePool(tx, pool);
  await applySwapState(tx, pool.poolId, {
    sqrtRatio: ev.sqrtRatioAfter,
    tick: ev.tickAfter,
    liquidity: ev.liquidityAfter,
    blockNumber: meta.blockNumber,
  });
  // Reference pools only price quote assets; they are not markets, so they get no chart.
  if (pool.kind === 'reference') return;
  await upsertCandles(tx, {
    token: pool.token,
    ts: meta.blockTimestamp,
    priceQuoteRay,
    priceUsdRay,
    volumeQuoteRay,
    volumeUsdRay,
  });
}

/**
 * The TradeRouter emits its `Swapped` after the Ekubo swaps it routes, so the flag is set from
 * either side: a swap checks for an earlier TradeRouter row, and a TradeRouter row marks the
 * swaps already stored for its transaction.
 */
async function hasTradeRouterSwap(tx: DbTx, txHash: string): Promise<boolean> {
  const rows = await tx
    .select({ txHash: tradeRouterSwaps.txHash })
    .from(tradeRouterSwaps)
    .where(eq(tradeRouterSwaps.txHash, txHash))
    .limit(1);
  return rows.length > 0;
}

export async function markTradeRouterSwaps(tx: DbTx, txHash: string): Promise<void> {
  await tx.update(swaps).set({ viaTradeRouter: true }).where(eq(swaps.txHash, txHash));
}
