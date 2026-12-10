/**
 * `GET /v1/stocks` and `GET /v1/stocks/{ticker}/lp-leaderboard`: every listed stock with its
 * entry pool depth, and the LPs of that pool.
 */
import { createRoute, z } from '@hono/zod-openapi';
import type { StockAsset } from '@starkets/chain';
import { pools } from '@starkets/db';
import { lpLeaderboard, poolLiquidityRanges, quoteEnabled } from '@starkets/db/queries';
import { entryDepth, poolQuotes } from '@starkets/market';
import { eq } from 'drizzle-orm';
import type { ApiContext } from '../context.ts';
import { ApiError } from '../errors.ts';
import { type ReadScope, read } from '../read.ts';
import { router } from '../router.ts';
import {
  Address,
  Decimal,
  envelope,
  errorResponses,
  limitQuery,
  MarketState,
  notFoundResponse,
  ok,
  StockReference,
} from '../schemas.ts';
import { ray, rayOrNull, units } from '../serialize.ts';
import { marketStateView, PROVENANCE, referenceView } from '../views/stock.ts';

/** Entry pool depth from which a stock is live (spec 5.5), RAY-scaled USD. */
export const LIVE_DEPTH_USD_RAY = 2_000n * 10n ** 27n;

const Stock = z
  .object({
    ticker: z.string(),
    symbol: z.string(),
    address: Address,
    full_name: z.string(),
    provenance: z.string(),
    price_usd: Decimal.nullable().openapi({ description: 'Price in the official entry pool.' }),
    ...StockReference,
    market_state: MarketState,
    entry_depth_usd: Decimal.openapi({
      description: 'USD value of both sides of the entry pool within 10% of the current price.',
    }),
    stock_inventory: Decimal.openapi({
      description: 'Stock tokens a buyer can take before the price rises 10%.',
    }),
    status: z.enum(['live', 'warming_up']).openapi({
      description: 'live once the depth is at least $2,000 and the QuoteRegistry has it enabled.',
    }),
  })
  .openapi('Stock');

const stocksRoute = createRoute({
  method: 'get',
  path: '/v1/stocks',
  tags: ['stocks'],
  summary: 'Listed stocks and their entry pools',
  responses: {
    ...ok(envelope(z.array(Stock)), 'One row per configured stock.'),
    ...errorResponses,
  },
});

const LpEntry = z
  .object({
    rank: z.number().int(),
    account: Address,
    points: Decimal.openapi({ description: 'LP Points earned in this entry pool.' }),
  })
  .openapi('LpLeaderboardEntry');

const tickerError = 'ticker must be 1 to 10 letters, like AAPL; send the ticker of a listed stock.';

const leaderboardRoute = createRoute({
  method: 'get',
  path: '/v1/stocks/{ticker}/lp-leaderboard',
  tags: ['stocks'],
  summary: 'LPs of a stock entry pool by LP Points',
  description: 'Points are a non-transferable loyalty score with no promised value.',
  request: {
    params: z.object({
      ticker: z
        .string({ error: tickerError })
        .regex(/^[A-Za-z]{1,10}$/, { error: tickerError })
        .openapi({ param: { name: 'ticker', in: 'path' }, example: 'AAPL' }),
    }),
    query: z.object({ limit: limitQuery(500, 100) }),
  },
  responses: {
    ...ok(envelope(z.array(LpEntry)), 'Accounts, most Points first.'),
    ...errorResponses,
    ...notFoundResponse,
  },
});

interface StockState {
  stock: StockAsset;
  priceUsdRay: bigint | null;
  depthUsdRay: bigint;
  inventory: bigint;
  enabled: boolean;
}

async function stockState(
  ctx: ApiContext,
  scope: ReadScope,
  stock: StockAsset,
): Promise<StockState> {
  const pq = poolQuotes(ctx.network).find((p) => p.quote.address === stock.address);
  const [pool] =
    pq === undefined
      ? []
      : await scope.tx
          .select({ sqrtRatio: pools.sqrtRatio })
          .from(pools)
          .where(eq(pools.poolId, pq.poolId));
  const depth =
    pq === undefined || pool?.sqrtRatio == null
      ? { depthUsdRay: 0n, stockInventory: 0n }
      : entryDepth(pq, pool.sqrtRatio, await poolLiquidityRanges(scope.tx, pq.poolId));
  return {
    stock,
    priceUsdRay: await scope.quoteUsd(stock.address),
    depthUsdRay: depth.depthUsdRay,
    inventory: depth.stockInventory,
    enabled: await quoteEnabled(scope.tx, stock.address),
  };
}

export function stocksRoutes(ctx: ApiContext) {
  return router()
    .openapi(stocksRoute, async (c) => {
      const { meta, states } = await read(ctx, async (scope) => {
        const states: StockState[] = [];
        for (const stock of ctx.network.stocks) states.push(await stockState(ctx, scope, stock));
        return { meta: scope.meta, states };
      });
      const marketState = marketStateView(ctx.nowMs());
      const data = await Promise.all(
        states.map(async (s) => ({
          ticker: s.stock.ticker,
          symbol: s.stock.symbol,
          address: s.stock.address,
          full_name: s.stock.fullName,
          provenance: PROVENANCE,
          price_usd: rayOrNull(s.priceUsdRay),
          ...(await referenceView(ctx, s.stock, s.priceUsdRay)),
          market_state: marketState,
          entry_depth_usd: ray(s.depthUsdRay),
          stock_inventory: units(s.inventory, s.stock.decimals),
          status:
            s.enabled && s.depthUsdRay >= LIVE_DEPTH_USD_RAY
              ? ('live' as const)
              : ('warming_up' as const),
        })),
      );
      return c.json({ data, meta }, 200);
    })
    .openapi(leaderboardRoute, async (c) => {
      const ticker = c.req.valid('param').ticker.toUpperCase();
      const { limit } = c.req.valid('query');
      const stock = ctx.stocksByTicker.get(ticker);
      const pq = poolQuotes(ctx.network).find((p) => p.quote.address === stock?.address);
      if (stock === undefined || pq === undefined) {
        throw new ApiError(
          404,
          'stock_not_found',
          `${ticker} is not a listed stock; see /v1/stocks for the listed tickers.`,
        );
      }
      const body = await read(ctx, async (scope) => ({
        data: await lpLeaderboard(scope.tx, pq.poolId, limit),
        meta: scope.meta,
      }));
      return c.json(body, 200);
    });
}
