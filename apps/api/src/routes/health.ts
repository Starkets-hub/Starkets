/**
 * `GET /v1/health`: how far behind the chain the indexer is. Any database failure is a 503, so
 * a load balancer can take an instance without a database out of rotation.
 */
import { createRoute, z } from '@hono/zod-openapi';
import { indexerProgress } from '@starkets/db/queries';
import type { ApiContext } from '../context.ts';
import { databaseUnavailable, notIndexed } from '../errors.ts';
import { metaOf } from '../read.ts';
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
    let progress: Awaited<ReturnType<typeof indexerProgress>>;
    try {
      progress = await indexerProgress(ctx.db, ctx.network.name);
    } catch {
      throw databaseUnavailable();
    }
    if (progress === null) throw notIndexed();
    const meta = metaOf(ctx, progress);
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
