/**
 * TradeRouter swaps: every Instant Trading swap, with its fee valued in USD when the input
 * token has a price, and the `via_trade_router` flag of the Ekubo swaps it routed.
 */
import type { DecodedEvent } from '@starkets/chain';
import { type DbTx, swaps, tradeRouterSwaps } from '@starkets/db';
import { desc, eq } from 'drizzle-orm';
import type { Handler } from '../poller.ts';
import type { HandlerDeps } from './deps.ts';
import { rawColumns } from './raw.ts';
import { markTradeRouterSwaps } from './swaps.ts';
import { LAUNCH_TOKEN_DECIMALS, quoteDecimals, usdValueRay } from './valuation.ts';

type TradeRouterSwapped = Extract<DecodedEvent, { kind: 'TradeRouterSwapped' }>;

export function createTradeRouterHandler(deps: HandlerDeps): Handler {
  const { network, quoteUsdRay } = deps;
  const decimals = quoteDecimals(network);

  /**
   * The fee in USD: a quote asset at its USD price, a launch token at the USD price of its
   * latest swap (the routed swap of a sell comes first in the same transaction), anything else
   * at 0, counted in native units only.
   */
  async function feeUsdRay(tx: DbTx, ev: TradeRouterSwapped, blockNumber: number) {
    const quote = decimals.get(ev.tokenIn);
    if (quote !== undefined) {
      return usdValueRay(ev.fee, quote, quoteUsdRay(ev.tokenIn, blockNumber));
    }
    // Quote assets are handled above, so a swap row of this token is a launch pool's.
    const [latest] = await tx
      .select({ priceUsdRay: swaps.priceUsdRay })
      .from(swaps)
      .where(eq(swaps.token, ev.tokenIn))
      .orderBy(desc(swaps.blockNumber), desc(swaps.txIndex), desc(swaps.eventIndex))
      .limit(1);
    return latest === undefined
      ? 0n
      : usdValueRay(ev.fee, LAUNCH_TOKEN_DECIMALS, latest.priceUsdRay);
  }

  return {
    addresses: () => [network.tradeRouter],

    async handle(tx, ev, meta) {
      if (ev.kind !== 'TradeRouterSwapped') return;
      const inserted = await tx
        .insert(tradeRouterSwaps)
        .values({
          ...rawColumns(meta),
          trader: ev.trader,
          tokenIn: ev.tokenIn,
          tokenOut: ev.tokenOut,
          amountIn: ev.amountIn,
          amountOut: ev.amountOut,
          fee: ev.fee,
          feeUsdRay: await feeUsdRay(tx, ev, meta.blockNumber),
        })
        .onConflictDoNothing()
        .returning({ txHash: tradeRouterSwaps.txHash });
      if (inserted.length > 0) await markTradeRouterSwaps(tx, meta.txHash);
    },

    async rebuild() {},
  };
}
