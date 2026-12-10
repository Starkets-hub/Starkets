/** The trade item: one swap in a launch or entry pool, as the trades list and the stream show it. */
import { z } from '@hono/zod-openapi';
import type { TradeRow } from '@starkets/db/queries';
import { Address, Decimal, UnixSeconds } from '../schemas.ts';
import { MEME_DECIMALS, ray, units } from '../serialize.ts';

export const Trade = z
  .object({
    tx_hash: Address,
    block_number: z.number().int(),
    ts: UnixSeconds,
    trader: Address,
    side: z.enum(['buy', 'sell']),
    meme_amount: Decimal,
    quote_amount: Decimal,
    price_usd: Decimal,
    volume_usd: Decimal,
    via_trade_router: z.boolean(),
  })
  .openapi('Trade');
export type Trade = z.infer<typeof Trade>;

/** `t` with amounts in whole tokens; `quoteDecimals` are the decimals of the token's quote. */
export const tradeItem = (t: TradeRow, quoteDecimals: number): Trade => ({
  tx_hash: t.txHash,
  block_number: t.blockNumber,
  ts: t.ts,
  trader: t.trader,
  side: t.side,
  meme_amount: units(t.memeAmount, MEME_DECIMALS),
  quote_amount: units(t.quoteAmount, quoteDecimals),
  price_usd: ray(t.priceUsdRay),
  volume_usd: ray(t.volumeUsdRay),
  via_trade_router: t.viaTradeRouter,
});
