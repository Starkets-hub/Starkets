/**
 * `GET /v1/markets`: the market lists, keyset-paginated. Hidden tokens never appear; flagged
 * ones appear with their status and flags. Where the stock tier is closed, stock-paired markets
 * never appear either.
 */
import { createRoute, z } from '@hono/zod-openapi';
import {
  MARKET_SORTS,
  type MarketPageQuery,
  type MarketSort,
  marketPage,
} from '@starkets/db/queries';
import { type ApiContext, isStockPaired, nowSec } from '../context.ts';
import { decodeCursor, encodeCursor, KEY, type KeyPart } from '../cursor.ts';
import { ApiError } from '../errors.ts';
import { geoOf } from '../geo.ts';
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
    'over the current UTC hour and the 5 closed hours before it (each closed hour aged from its',
    'middle, each trade of the current hour from its time); `top` by 24 h USD volume;',
    '`graduating` by graduation progress, for',
    'tokens not yet graduated with progress of at least 0.25; `graduated` by graduation time;',
    '`stock` stock-paired markets by launch time. `trending` and `top` list only tokens traded in',
    'their window. 24 h figures cover the current UTC hour and the 23 before it.',
    'Later pages of `top` and `trending` rank, and show 24 h figures, as of the first page, so the',
    'clock moving on never repeats or skips a row; their cursors expire an hour after the first',
    'page with 400 `cursor_expired`.',
    'Where stock-paired markets are restricted (see `/v1/geo`), every list leaves them out, and',
    '`pair=stocks` and `filter=stock` are empty.',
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

/**
 * Quote tokens a pair and a list keep (null keeps all), and those they leave out. With the stock
 * tier closed, stock-paired markets are left out inside the query, never after it: a page is
 * then as full as the list allows, and its cursor never steps past a market a later page needs.
 */
function quotesFor(
  ctx: ApiContext,
  pair: Pair,
  sort: MarketSort,
  stocksAllowed: boolean,
): Pick<MarketPageQuery, 'quotes' | 'excludeQuotes'> {
  const quotes = listedQuotes(ctx, pair, sort);
  if (stocksAllowed) return { quotes };
  if (quotes === null) return { quotes, excludeQuotes: ctx.stockQuotes };
  return { quotes: quotes.filter((q) => !isStockPaired(ctx, q)) };
}

function listedQuotes(ctx: ApiContext, pair: Pair, sort: MarketSort): readonly string[] | null {
  const stocks = ctx.stockQuotes;
  let quotes: readonly string[] | null;
  if (pair === 'all') quotes = null;
  else if (pair === 'stocks') quotes = stocks;
  else
    quotes = ctx.network.quotes
      .filter((q) => q.kind === 'crypto' && q.symbol === pair)
      .map((q) => q.address);
  if (sort !== 'stock') return quotes;
  return quotes === null ? stocks : quotes.filter((q) => stocks.includes(q));
}

/** How long a `top` or `trending` walk may page from its first page's ranking time. */
export const SNAPSHOT_MAX_AGE_SECONDS = 3600;

/** Lists ranked by volume as of a moment; their cursors carry that moment. */
const SNAPSHOT_SORTS: ReadonlySet<MarketSort> = new Set(['top', 'trending']);

const cursorExpired = () =>
  new ApiError(
    400,
    'cursor_expired',
    `cursor belongs to a ranking more than ${SNAPSHOT_MAX_AGE_SECONDS / 60} minutes old; request the first page again.`,
  );

interface After {
  key: [string, string];
  /** The ranking time of the walk, from its first page. */
  snapshot: number | null;
}

function decodeAfter(cursor: string, filter: MarketSort, now: number): After {
  if (!SNAPSHOT_SORTS.has(filter)) {
    const [k1 = '', k2 = ''] = decodeCursor(cursor, filter, [PRIMARY[filter], KEY.felt]);
    return { key: [k1, k2], snapshot: null };
  }
  const [k1 = '', k2 = '', at = ''] = decodeCursor(cursor, filter, [
    PRIMARY[filter],
    KEY.felt,
    KEY.safeNonNegative,
  ]);
  const snapshot = Number(at);
  if (snapshot > now || snapshot < now - SNAPSHOT_MAX_AGE_SECONDS) throw cursorExpired();
  return { key: [k1, k2], snapshot };
}

/**
 * The next page's cursor key: the last row's key in the canonical form decoding gives, so the
 * cursor round-trips unchanged, plus the ranking time for `top` and `trending`.
 */
function cursorKey(filter: MarketSort, key: readonly [string, string], rankedAt: number): string[] {
  const primary = PRIMARY[filter](key[0]);
  // A sort key the database produced is always in range; failing here is a defect, not input.
  if (primary === null) throw new Error(`unencodable ${filter} sort key ${key[0]}`);
  return SNAPSHOT_SORTS.has(filter) ? [primary, key[1], String(rankedAt)] : [primary, key[1]];
}

export function marketsRoutes(ctx: ApiContext) {
  return router().openapi(route, async (c) => {
    const { filter, pair, cursor, limit } = c.req.valid('query');
    const now = nowSec(ctx);
    const after = cursor === undefined ? null : decodeAfter(cursor, filter, now);
    // `top` and `trending` rank, and show 24 h figures, as of the walk's first page.
    const rankedAt = after?.snapshot ?? now;
    const body = await read(ctx, async (scope) => {
      const rows = await marketPage(scope.tx, {
        sort: filter,
        ...quotesFor(ctx, pair, filter, geoOf(c).stocks),
        after: after === null ? null : after.key,
        limit: limit + 1,
        nowSec: rankedAt,
      });
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      const items = await tokenItems(
        scope,
        page.map((r) => r.address),
        rankedAt,
        ctx.ipfsGateway,
      );
      const nextKey = last === undefined ? null : cursorKey(filter, last.key, rankedAt);
      return {
        data: items,
        meta: {
          ...scope.meta,
          next_cursor:
            rows.length > limit && nextKey !== null ? encodeCursor(filter, nextKey) : null,
        },
      };
    });
    return c.json(body, 200);
  });
}
