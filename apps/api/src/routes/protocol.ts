/**
 * `GET /v1/protocol`: the FeeRouter stage, the treasury inflow toward stage 2 and running fee
 * totals, for the transparency page.
 */
import { createRoute, z } from '@hono/zod-openapi';
import { mulDiv } from '@starkets/chain';
import { protocolConfigRow, protocolTotals } from '@starkets/db/queries';
import type { ApiContext } from '../context.ts';
import { notIndexed } from '../errors.ts';
import { read } from '../read.ts';
import { router } from '../router.ts';
import { Address, Decimal, envelope, errorResponses, ok } from '../schemas.ts';
import { ray, rayOrNull, units } from '../serialize.ts';

const USDC_DECIMALS = 6;
/** Every launch token, the platform token included, has 18 decimals. */
const TOKEN_DECIMALS = 18;

const Protocol = z
  .object({
    stage: z.number().int().openapi({ description: '1 (build) or 2 (flywheel); one-way.' }),
    treasury_inflow_usdc: Decimal,
    stage_threshold_usdc: Decimal,
    platform_token: Address.nullable(),
    totals: z.object({
      protocol_quote_usd: Decimal.nullable().openapi({
        description:
          "Protocol share of every fee collection, valued at each quote's current USD price; null while a quote has no price.",
      }),
      burned_platform_token: Decimal,
      instant_fees_usd: Decimal.openapi({
        description: 'Instant Trading fees, valued when each trade happened.',
      }),
    }),
  })
  .openapi('Protocol');

const route = createRoute({
  method: 'get',
  path: '/v1/protocol',
  tags: ['protocol'],
  summary: 'Fee split stage and protocol totals',
  responses: { ...ok(envelope(Protocol), 'Protocol state.'), ...errorResponses },
});

export function protocolRoutes(ctx: ApiContext) {
  return router().openapi(route, async (c) => {
    const body = await read(ctx, async (scope) => {
      const config = await protocolConfigRow(scope.tx, ctx.network.name);
      if (config === null) throw notIndexed();
      const totals = await protocolTotals(scope.tx, config.platformToken);
      let protocolUsd: bigint | null = 0n;
      for (const { quote, amount } of totals.protocolQuote) {
        const asset = scope.quote(quote);
        const price = await scope.quoteUsd(quote);
        if (asset === undefined || price === null || protocolUsd === null) {
          protocolUsd = null;
          continue;
        }
        protocolUsd += mulDiv(amount, price, 10n ** BigInt(asset.decimals));
      }
      return {
        data: {
          stage: config.stage,
          treasury_inflow_usdc: units(config.treasuryInflowUsdc, USDC_DECIMALS),
          stage_threshold_usdc: units(config.stageThresholdUsdc, USDC_DECIMALS),
          platform_token: config.platformToken,
          totals: {
            protocol_quote_usd: rayOrNull(protocolUsd),
            burned_platform_token: units(totals.burnedPlatformToken, TOKEN_DECIMALS),
            instant_fees_usd: ray(totals.instantFeesUsdRay),
          },
        },
        meta: scope.meta,
      };
    });
    return c.json(body, 200);
  });
}
