/**
 * `GET /v1/accounts/{address}`: a profile. Each list is capped, so an account sent many tokens
 * cannot make the request unbounded; created tokens leave hidden ones out, while holdings and
 * claimable fees keep them, since they are the account's own assets. Where the stock tier is
 * closed, every list leaves stock-paired tokens out; Points stay whole, an aggregate that opens
 * no market.
 */
import { createRoute, z } from '@hono/zod-openapi';
import { mulDiv, normalizeAddress } from '@starkets/chain';
import { claimable, createdTokens, holdings, tokenRows } from '@starkets/db/queries';
import { type ApiContext, nowSec } from '../context.ts';
import { geoOf } from '../geo.ts';
import { read } from '../read.ts';
import { router } from '../router.ts';
import {
  Address,
  addressParam,
  Decimal,
  envelope,
  errorResponses,
  ok,
  QuoteRef,
} from '../schemas.ts';
import { MEME_DECIMALS, rayOrNull, units } from '../serialize.ts';
import { quoteRef, TokenItem, tokenItems, tokenPrices } from '../views/token-item.ts';
import { AccountPoints, pointsOf } from './points.ts';

/** Most rows of each list in a profile. */
export const ACCOUNT_LIST_LIMIT = 100;

const Account = z
  .object({
    holdings: z.array(
      z.object({
        token: Address,
        amount: Decimal,
        value_usd: Decimal.nullable(),
      }),
    ),
    created: z.array(TokenItem),
    claimable: z.array(
      z.object({ token: Address, quote: QuoteRef, quote_amount: Decimal, meme_amount: Decimal }),
    ),
    points: AccountPoints,
  })
  .openapi('Account', {
    description: `Holdings largest balance first, created tokens newest first, at most ${ACCOUNT_LIST_LIMIT} of each. Where stock-paired markets are restricted (see \`/v1/geo\`), holdings, created tokens and claimable fees leave stock-paired tokens out.`,
  });

const route = createRoute({
  method: 'get',
  path: '/v1/accounts/{address}',
  tags: ['accounts'],
  summary: 'Holdings, created tokens, claimable fees and Points of an account',
  request: { params: z.object({ address: addressParam('address') }) },
  responses: { ...ok(envelope(Account), 'The profile.'), ...errorResponses },
});

export function accountsRoutes(ctx: ApiContext) {
  return router().openapi(route, async (c) => {
    const account = normalizeAddress(c.req.valid('param').address);
    const now = nowSec(ctx);
    const stocksAllowed = geoOf(c).stocks;
    const body = await read(ctx, async (scope) => {
      const lists = stocksAllowed ? {} : { excludeQuotes: [...(await scope.stockQuotes())] };
      const held = await holdings(scope.tx, account, ACCOUNT_LIST_LIMIT, lists);
      const rows = new Map(
        (
          await tokenRows(
            scope.tx,
            held.map((h) => h.token),
          )
        ).map((r) => [r.address, r]),
      );
      const holdingsOut = [];
      for (const h of held) {
        const row = rows.get(h.token);
        const price = row === undefined ? null : (await tokenPrices(scope, row)).usdRay;
        holdingsOut.push({
          token: h.token,
          amount: units(h.amount, MEME_DECIMALS),
          value_usd: rayOrNull(
            price === null ? null : mulDiv(h.amount, price, 10n ** BigInt(MEME_DECIMALS)),
          ),
        });
      }
      const created = await tokenItems(
        scope,
        await createdTokens(scope.tx, account, ACCOUNT_LIST_LIMIT, lists),
        now,
        ctx.ipfsGateway,
      );
      const owed = await claimable(scope.tx, account, ACCOUNT_LIST_LIMIT, lists);
      return {
        data: {
          holdings: holdingsOut,
          created,
          claimable: owed.map((o) => ({
            token: o.token,
            quote: quoteRef(scope, o.quote),
            quote_amount: units(o.quoteAmount, scope.quote(o.quote)?.decimals ?? 18),
            meme_amount: units(o.memeAmount, MEME_DECIMALS),
          })),
          points: await pointsOf(scope, account),
        },
        meta: scope.meta,
      };
    });
    return c.json(body, 200);
  });
}
