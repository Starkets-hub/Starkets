/**
 * `GET /v1/geo`: the visitor's country and what it may use. It answers in every region, the
 * sanctioned ones included, and reads no indexed data, so the web app can always show why a
 * page is closed.
 */
import { createRoute, z } from '@hono/zod-openapi';
import { GEO_PATH, geoOf } from '../geo.ts';
import { router } from '../router.ts';
import { internalErrorResponse, ok } from '../schemas.ts';

const Geo = z
  .object({
    country: z.string().nullable().openapi({
      description:
        'ISO 3166-1 alpha-2 code from `CF-IPCountry`; null when unknown or when the server does not trust the header.',
      example: 'SG',
    }),
    site_allowed: z.boolean().openapi({
      description: 'False in a sanctioned country: every other route answers 451.',
    }),
    stocks_allowed: z.boolean().openapi({
      description:
        'False where stock-paired markets are restricted, and when the country is unknown: stock routes and stock-paired tokens answer 451, and lists leave stock-paired markets out.',
    }),
  })
  .openapi('Geo');

const route = createRoute({
  method: 'get',
  path: GEO_PATH,
  tags: ['geo'],
  summary: 'The region of the request and what it may use',
  description:
    'Answers in every region. It reads no indexed data, so its body is `{ data }` without `meta`.',
  responses: {
    ...ok(z.object({ data: Geo }), 'The country and its tiers.'),
    ...internalErrorResponse,
  },
});

export function geoRoutes() {
  return router().openapi(route, (c) => {
    const tier = geoOf(c);
    return c.json(
      {
        data: { country: tier.country, site_allowed: tier.site, stocks_allowed: tier.stocks },
      },
      200,
    );
  });
}
