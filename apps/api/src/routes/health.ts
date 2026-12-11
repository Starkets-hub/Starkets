/**
 * `GET /v1/health`: how far behind the chain the indexer is. It reads like every route, in a
 * time-limited transaction, so an unreachable or stalled database is a 503 and a load balancer
 * can take the instance out of rotation.
 *
 * It also reports this process's live stream, for operators: informational figures that never
 * change the status or the HTTP code.
 */
import { createRoute, z } from '@hono/zod-openapi';
import type { ApiContext } from '../context.ts';
import { read } from '../read.ts';
import { router } from '../router.ts';
import { envelope, errorResponses, ok } from '../schemas.ts';
import { PASS_WINDOW, type Stream } from '../stream.ts';

/** Lag beyond which the API reports itself degraded. */
export const DEGRADED_AFTER_SECONDS = 30;

const count = (description: string) => z.number().int().openapi({ description });

const StreamHealth = z
  .object({
    listening: z.boolean().openapi({
      description:
        "Whether the stream's LISTEN for the indexer's notifications is in place. false until the first listen succeeds (the API retries it every 5 s while the database refuses it) and once the stream has stopped at shutdown; while false no push is sent.",
    }),
    watchdog_reconnects: count(
      'Listen reconnects the listen watchdog made since the process started: each one followed blocks the indexer committed with no notification reaching this process. A count that keeps rising means notifications do not get through; see `DATABASE_LISTEN_URL`.',
    ),
    connections: count('WebSocket connections this process serves.'),
    channels: count('Channels with at least one subscriber.'),
    seed_reads: count('Subscription reads running now, each holding one read slot.'),
    last_notification_age_seconds: z.number().int().nullable().openapi({
      description:
        "Seconds since the indexer's last block notification reached this process; null before the first. It grows while the chain is idle; when it grows while `lag_seconds` stays small, notifications are not getting through, and the listen watchdog reconnects.",
    }),
    last_pass_ms: z.number().int().nullable().openapi({
      description:
        'Milliseconds the last fan-out pass took (one read for every channel a notification touched, and the sends); null before the first.',
    }),
    pass_p95_ms: z
      .number()
      .int()
      .nullable()
      .openapi({
        description: `95th percentile of the last ${PASS_WINDOW} pass durations, in milliseconds; null before the first pass.`,
      }),
  })
  .openapi('StreamHealth');

const Health = z
  .object({
    indexed_block: z.number().int(),
    head_block: z.number().int().openapi({ description: 'Chain head the indexer last saw.' }),
    lag_blocks: z.number().int(),
    lag_seconds: z.number().int(),
    status: z.enum(['ok', 'degraded']).openapi({
      description: `degraded when \`lag_seconds\` is above ${DEGRADED_AFTER_SECONDS}: the indexer last wrote longer ago than that, or it is catching up on a block older than that.`,
    }),
    stream: StreamHealth.nullable().openapi({
      description:
        'The live stream (`GET /v1/stream`) of the process that answered. Informational only: it never changes `status` or the HTTP code. Null when the process serves no stream.',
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

/** The stream's figures as the health body shows them, at `nowMs`. */
function streamHealth(stream: Stream, nowMs: number): z.infer<typeof StreamHealth> {
  const stats = stream.stats;
  const ms = (value: number | null) => (value === null ? null : Math.round(value));
  return {
    listening: stats.listening,
    watchdog_reconnects: stats.watchdogReconnects,
    connections: stats.sockets,
    channels: stats.channels,
    seed_reads: stats.seedReads,
    last_notification_age_seconds:
      stats.heardAt === null ? null : Math.max(0, Math.floor((nowMs - stats.heardAt) / 1000)),
    last_pass_ms: ms(stats.lastPassMs),
    pass_p95_ms: ms(stats.passP95Ms),
  };
}

export function healthRoutes(ctx: ApiContext, stream: Stream | null = null) {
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
          stream: stream === null ? null : streamHealth(stream, ctx.nowMs()),
        },
        meta,
      },
      200,
    );
  });
}
