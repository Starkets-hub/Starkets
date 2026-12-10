/**
 * `GET /v1/markets`: the market lists, keyset-paginated. Hidden tokens never appear; flagged
 * ones appear with their status and flags.
 */
import { createRoute, z } from '@hono/zod-openapi';
import { MARKET_SORTS, type MarketSort, marketPage } from '@starkets/db/queries';
import { type ApiContext, nowSec } from '../context.ts';
import { decodeCursor, encodeCursor, KEY, type KeyPart } from '../cursor.ts';
import { read } from '../read.ts';
import { router } from '../router.ts';
import {
  cursorQuery,
  enumQueryOr,
  errorResponses,
  limitQuery,
  ok,
  pageEnvelope,
} from '../schemas.ts';
import { TokenItem, tokenItems } from '../views/token-item.ts';

export const PAIRS = ['all', 'stocks', 'STRK', 'USDC', 'ETH'] as const;
type Pair = (typeof PAIRS)[number];

export const MARKETS_MAX_LIMIT = 100;

/** The primary sort key's check per list; the second key part is always an address. */
const PRIMARY: Record<MarketSort, KeyPart> = {
  new: KEY.int8,
  stock: KEY.int8,
  graduated: KEY.int8,
  graduating: KEY.int8,
  top: KEY.numeric,
  trending: KEY.float,
};

const route = createRoute({
  method: 'get',
  path: '/v1/markets',
  tags: ['markets'],
  summary: 'Market lists',
  description: [
    'Sorts: `new` by launch time; `trending` by the sum of `volume_usd * 0.5^(age_minutes / 60)`',
    'over the last 6 hours; `top` by 24 h USD volume; `graduating` by graduation progress, for',
    'tokens not yet graduated with progress of at least 0.25; `graduated` by graduation time;',
    '`stock` stock-paired markets by launch time. `trending` and `top` list only tokens traded in',
    'their window. 24 h figures cover the current UTC hour and the 23 before it.',
  ].join(' '),
  request: {
    query: z.object({
      filter: enumQueryOr('filter', MARKET_SORTS, 'new'),
      pair: enumQueryOr('pair', PAIRS, 'all'),
      cursor: cursorQuery,
      limit: limitQuery(MARKETS_MAX_LIMIT, 50),
    }),
  },
  responses: { ...ok(pageEnvelope(TokenItem), 'One page of the list.'), ...errorResponses },
});

/** Quote tokens a pair and a list keep; null keeps all. */
function quotesFor(ctx: ApiContext, pair: Pair, sort: MarketSort): string[] | null {
  const stocks = ctx.network.stocks.map((s) => s.address);
  let quotes: string[] | null;
  if (pair === 'all') quotes = null;
  else if (pair === 'stocks') quotes = stocks;
  else
    quotes = ctx.network.quotes
      .filter((q) => q.kind === 'crypto' && q.symbol === pair)
      .map((q) => q.address);
  if (sort !== 'stock') return quotes;
  return quotes === null ? stocks : quotes.filter((q) => stocks.includes(q));
}

export function marketsRoutes(ctx: ApiContext) {
  return router().openapi(route, async (c) => {
    const { filter, pair, cursor, limit } = c.req.valid('query');
    const after =
      cursor === undefined ? null : decodeCursor(cursor, filter, [PRIMARY[filter], KEY.felt]);
    const now = nowSec(ctx);
    const body = await read(ctx, async (scope) => {
      const rows = await marketPage(scope.tx, {
        sort: filter,
        quotes: quotesFor(ctx, pair, filter),
        after: after === null ? null : [after[0] ?? '', after[1] ?? ''],
        limit: limit + 1,
        nowSec: now,
      });
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      const items = await tokenItems(
        scope,
        page.map((r) => r.address),
        now,
        ctx.ipfsGateway,
      );
      return {
        data: items,
        meta: {
          ...scope.meta,
          next_cursor:
            rows.length > limit && last !== undefined ? encodeCursor(filter, last.key) : null,
        },
      };
    });
    return c.json(body, 200);
  });
}
