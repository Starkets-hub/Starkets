/**
 * `GET /v1/quotes`: every quote asset of the network config with its QuoteRegistry launch config
 * and USD price, for the launch form. Stock rows add their entry pool figures, computed as
 * `/v1/stocks` computes them. Where the stock tier is closed, stock quotes are left out.
 */
import { createRoute, z } from '@hono/zod-openapi';
import { NATIVE_FEE_TOKEN, type QuoteAsset } from '@starkets/chain';
import { quoteConfigStates } from '@starkets/db/queries';
import type { ApiContext } from '../context.ts';
import { geoOf } from '../geo.ts';
import { isStockPaired, read } from '../read.ts';
import { router } from '../router.ts';
import { Address, Decimal, envelope, errorResponses, MarketState, ok } from '../schemas.ts';
import { ray, rayOrNull } from '../serialize.ts';
import { marketStateView, type StockState, stockState, stockStatus } from '../views/stock.ts';

export const QUOTE_LABELS = ['Native', 'Stable', 'Crypto', 'Stock'] as const;
export type QuoteLabel = (typeof QUOTE_LABELS)[number];

/**
 * How the launch form names a quote, from the network config: STRK, the native fee token, is
 * Native; the quote USD prices are measured in (USDC) is Stable; a stock is Stock.
 */
export function quoteLabel(quote: QuoteAsset): QuoteLabel {
  if (quote.kind === 'stock') return 'Stock';
  if (quote.address === NATIVE_FEE_TOKEN) return 'Native';
  if (quote.usd.source === 'usdc') return 'Stable';
  return 'Crypto';
}

const QuoteListing = z
  .object({
    address: Address,
    symbol: z.string(),
    decimals: z.number().int(),
    kind: z.enum(['crypto', 'stock']),
    label: z.enum(QUOTE_LABELS),
    enabled: z.boolean().openapi({
      description:
        'Whether the QuoteRegistry accepts launches against it now; false before any config.',
    }),
    start_tick: z.number().int().nullable().openapi({
      description:
        "The launch pool's start tick from the latest executed QuoteRegistry config; null before any.",
    }),
    price_usd: Decimal.nullable().openapi({
      description:
        'USD per whole token at the end of the indexed block; null without a fresh price.',
    }),
    ticker: z.string().optional().openapi({ description: 'Stocks only.' }),
    market_state: MarketState.optional().openapi({ description: 'Stocks only.' }),
    entry_depth_usd: Decimal.optional().openapi({
      description: 'Stocks only: as `entry_depth_usd` of `/v1/stocks`.',
    }),
    status: z.enum(['live', 'warming_up']).optional().openapi({
      description: 'Stocks only: as `status` of `/v1/stocks`.',
    }),
  })
  .openapi('QuoteListing');

const route = createRoute({
  method: 'get',
  path: '/v1/quotes',
  tags: ['quotes'],
  summary: 'Quote assets and their launch config',
  description: [
    'One row per quote asset of the network config, in config order: the crypto quotes, then',
    'the listed stocks. Where stock-paired markets are restricted (see `/v1/geo`), every stock',
    'quote is left out, a quote any executed QuoteRegistry config marked as a stock included.',
  ].join(' '),
  responses: {
    ...ok(envelope(z.array(QuoteListing)), 'Quote assets, in config order.'),
    ...errorResponses,
  },
});

interface Row {
  quote: QuoteAsset;
  enabled: boolean;
  startTick: bigint | null;
  priceUsdRay: bigint | null;
  stock: StockState | null;
}

export function quotesRoutes(ctx: ApiContext) {
  return router().openapi(route, async (c) => {
    const stocksAllowed = geoOf(c).stocks;
    const { meta, rows } = await read(ctx, async (scope) => {
      const stockQuotes = await scope.stockQuotes();
      const quotes = ctx.network.quotes.filter(
        (q) => stocksAllowed || !isStockPaired(stockQuotes, q.address),
      );
      const configs = await quoteConfigStates(
        scope.tx,
        quotes.map((q) => q.address),
      );
      const rows: Row[] = [];
      for (const quote of quotes) {
        const config = configs.get(quote.address);
        const enabled = config?.enabled ?? false;
        const stock = ctx.network.stocks.find((s) => s.address === quote.address);
        rows.push({
          quote,
          enabled,
          startTick: config?.startTick ?? null,
          priceUsdRay: await scope.quoteUsd(quote.address),
          stock: stock === undefined ? null : await stockState(ctx, scope, stock, enabled),
        });
      }
      return { meta: scope.meta, rows };
    });
    const marketState = marketStateView(ctx.nowMs());
    const data = rows.map((r) => ({
      address: r.quote.address,
      symbol: r.quote.symbol,
      decimals: r.quote.decimals,
      kind: r.quote.kind,
      label: quoteLabel(r.quote),
      enabled: r.enabled,
      // Ekubo ticks stay within +-88,722,883, far inside a safe integer.
      start_tick: r.startTick === null ? null : Number(r.startTick),
      price_usd: rayOrNull(r.priceUsdRay),
      ...(r.stock === null
        ? {}
        : {
            ticker: r.stock.stock.ticker,
            market_state: marketState,
            entry_depth_usd: ray(r.stock.depthUsdRay),
            status: stockStatus(r.stock),
          }),
    }));
    return c.json({ data, meta }, 200);
  });
}
