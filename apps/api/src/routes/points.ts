/**
 * `GET /v1/points/leaderboard` and `GET /v1/points/{account}`. Points are a non-transferable
 * loyalty score with no promised value.
 */
import { createRoute, z } from '@hono/zod-openapi';
import { normalizeAddress } from '@starkets/chain';
import { POINTS_KINDS } from '@starkets/db';
import {
  accountPoints,
  accountRank,
  LEADERBOARD_DEFAULT_LIMIT,
  LEADERBOARD_MAX_LIMIT,
  leaderboard,
} from '@starkets/db/queries';
import type { ApiContext } from '../context.ts';
import { type ReadScope, read } from '../read.ts';
import { router } from '../router.ts';
import {
  Address,
  addressParam,
  Decimal,
  enumQuery,
  envelope,
  errorResponses,
  limitQuery,
  ok,
} from '../schemas.ts';

const NO_VALUE = 'Points are a non-transferable loyalty score with no promised value.';

const LeaderboardEntry = z
  .object({ rank: z.number().int(), account: Address, points: Decimal })
  .openapi('PointsLeaderboardEntry');

export const AccountPoints = z
  .object({
    account: Address,
    total: Decimal,
    by_kind: z.object({ trader: Decimal, creator: Decimal, lp: Decimal }),
    rank: z.number().int().nullable().openapi({
      description: 'Place on the all-kinds leaderboard; null without Points.',
    }),
  })
  .openapi('AccountPoints');

const leaderboardRoute = createRoute({
  method: 'get',
  path: '/v1/points/leaderboard',
  tags: ['points'],
  summary: 'Accounts by Points',
  description: `${NO_VALUE} Ties are in account order.`,
  request: {
    query: z.object({
      kind: enumQuery('kind', POINTS_KINDS),
      limit: limitQuery(LEADERBOARD_MAX_LIMIT, LEADERBOARD_DEFAULT_LIMIT),
    }),
  },
  responses: {
    ...ok(envelope(z.array(LeaderboardEntry)), 'Most Points first.'),
    ...errorResponses,
  },
});

const accountRoute = createRoute({
  method: 'get',
  path: '/v1/points/{account}',
  tags: ['points'],
  summary: "One account's Points",
  description: NO_VALUE,
  request: { params: z.object({ account: addressParam('account') }) },
  responses: { ...ok(envelope(AccountPoints), 'Totals by kind.'), ...errorResponses },
});

/** An account's Points as the API shows them, also embedded in `/v1/accounts`. */
export async function pointsOf(
  scope: ReadScope,
  account: string,
): Promise<z.infer<typeof AccountPoints>> {
  const p = await accountPoints(scope.tx, account);
  return {
    account: p.account,
    total: p.total,
    by_kind: { trader: p.trader, creator: p.creator, lp: p.lp },
    rank: await accountRank(scope.tx, account),
  };
}

export function pointsRoutes(ctx: ApiContext) {
  return router()
    .openapi(leaderboardRoute, async (c) => {
      const { kind, limit } = c.req.valid('query');
      const body = await read(ctx, async (scope) => ({
        data: await leaderboard(scope.tx, kind, limit),
        meta: scope.meta,
      }));
      return c.json(body, 200);
    })
    .openapi(accountRoute, async (c) => {
      const account = normalizeAddress(c.req.valid('param').account);
      const body = await read(ctx, async (scope) => ({
        data: await pointsOf(scope, account),
        meta: scope.meta,
      }));
      return c.json(body, 200);
    });
}
