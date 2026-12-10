/**
 * `GET /v1/health`: how far behind the chain the indexer is. It reads like every route, in a
 * time-limited transaction, so an unreachable or stalled database is a 503 and a load balancer
 * can take the instance out of rotation.
 */
import { createRoute, z } from '@hono/zod-openapi';
import type { ApiContext } from '../context.ts';
import { read } from '../read.ts';
import { router } from '../router.ts';
import { envelope, errorResponses, ok } from '../schemas.ts';

/** Lag beyond which the API reports itself degraded. */
export const DEGRADED_AFTER_SECONDS = 30;

const Health = z
  .object({
    indexed_block: z.number().int(),
    head_block: z.number().int().openapi({ description: 'Chain head the indexer last saw.' }),
    lag_blocks: z.number().int(),
    lag_seconds: z.number().int(),
    status: z.enum(['ok', 'degraded']).openapi({
      description: `degraded when the indexer last wrote more than ${DEGRADED_AFTER_SECONDS} s ago.`,
    }),
  })
  .openapi('Health');

const route = createRoute({
  method: 'get',
  path: '/v1/health',
  tags: ['health'],
  summary: 'Indexer lag and API status',
  responses: { ...ok(envelope(Health), 'Indexer progress.'), ...errorResponses },
});

export function healthRoutes(ctx: ApiContext) {
  return router().openapi(route, async (c) => {
    const { progress, meta } = await read(ctx, async ({ progress, meta }) => ({ progress, meta }));
    return c.json(
      {
        data: {
          indexed_block: progress.cursorBlock,
          head_block: progress.headBlock,
          lag_blocks: Math.max(0, progress.headBlock - progress.cursorBlock),
          lag_seconds: meta.lag_seconds,
          status:
            meta.lag_seconds > DEGRADED_AFTER_SECONDS ? ('degraded' as const) : ('ok' as const),
        },
        meta,
      },
      200,
    );
  });
}
