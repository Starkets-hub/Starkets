/**
 * `GET /v1/search`: launch tokens by address, symbol or name prefix, for the search box and the
 * launch form's ticker warning. Hidden tokens never match; where the stock tier is closed,
 * stock-paired markets never match either.
 */
import { createRoute, z } from '@hono/zod-openapi';
import { normalizeAddress } from '@starkets/chain';
import {
  NAME_CANDIDATES,
  NAME_PREFIX_MIN_CHARS,
  searchTokens,
  symbolTaken,
} from '@starkets/db/queries';
import { type ApiContext, nowSec } from '../context.ts';
import { geoOf } from '../geo.ts';
import { read } from '../read.ts';
import { router } from '../router.ts';
import { errorResponses, limitQuery, Meta, ok } from '../schemas.ts';
import { TokenItem, tokenItems } from '../views/token-item.ts';

export const SEARCH_MAX_LENGTH = 64;
export const SEARCH_MAX_LIMIT = 20;

const qMissing = `q must hold 1 to ${SEARCH_MAX_LENGTH} characters after trimming; send a search text.`;
const qTooLong = `q must be 1 to ${SEARCH_MAX_LENGTH} characters after trimming, or a full address; send a shorter search text.`;

const HEX = /^0x[0-9a-f]{1,64}$/i;

const SearchResult = z
  .object({
    data: z.array(TokenItem),
    exact_symbol: z.boolean().openapi({
      description:
        'True when a token that is not hidden has `q` as its symbol, in any case, in any region. It says nothing more about that token: it feeds the warning that a ticker is taken.',
    }),
    meta: Meta,
  })
  .openapi('SearchResult');

const route = createRoute({
  method: 'get',
  path: '/v1/search',
  tags: ['markets'],
  summary: 'Search launch tokens',
  description: [
    '`q` matches a full address in any valid spelling, a symbol whole and in any case, or, from',
    `${NAME_PREFIX_MIN_CHARS} characters, the start of a name in any case; \`%\` and \`_\` match`,
    `themselves. At most ${NAME_CANDIDATES} name matches are ranked, the first by lowercase name.`,
    'An exact symbol ranks first, then',
    '24 h USD volume. Hidden tokens never match, and where stock-paired markets are restricted',
    '(see `/v1/geo`) they never match either.',
  ].join(' '),
  request: {
    query: z.object({
      q: z
        .string({ error: qMissing })
        .trim()
        .min(1, { error: qMissing })
        // An address spelled in full, 0x and 64 digits, is longer than any other search text.
        .refine((s) => s.length <= SEARCH_MAX_LENGTH || HEX.test(s), { error: qTooLong })
        .openapi({
          param: { name: 'q', in: 'query' },
          // The refine above is invisible to the document: 0x and 64 digits is the longest q.
          maxLength: 2 + 64,
          example: 'PEPE',
          description: `1 to ${SEARCH_MAX_LENGTH} characters, or a full address.`,
        }),
      limit: limitQuery(SEARCH_MAX_LIMIT, 10),
    }),
  },
  responses: { ...ok(SearchResult, 'Matches, best first.'), ...errorResponses },
});

/** `text` as a normalised address when it spells one, `0X` and upper-case digits included. */
function addressOf(text: string): string | null {
  if (!HEX.test(text)) return null;
  try {
    return normalizeAddress(`0x${text.slice(2)}`);
  } catch {
    return null;
  }
}

export function searchRoutes(ctx: ApiContext) {
  return router().openapi(route, async (c) => {
    const { q, limit } = c.req.valid('query');
    const now = nowSec(ctx);
    const stocksAllowed = geoOf(c).stocks;
    const body = await read(ctx, async (scope) => {
      const addresses = await searchTokens(scope.tx, {
        text: q,
        address: addressOf(q),
        excludeQuotes: stocksAllowed ? [] : [...(await scope.stockQuotes())],
        limit,
        nowSec: now,
      });
      return {
        data: await tokenItems(scope, addresses, now, ctx.ipfsGateway),
        exact_symbol: await symbolTaken(scope.tx, q),
        meta: scope.meta,
      };
    });
    return c.json(body, 200);
  });
}
