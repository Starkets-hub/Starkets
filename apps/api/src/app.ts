/**
 * The public API: reads, plus one write that pins launch metadata to IPFS. Routes are grouped
 * per resource; every group shares the validation hook, and the root turns any error into the
 * `{ error: { code, message } }` body.
 */
import { OpenAPIHono } from '@hono/zod-openapi';
import { DEFAULT_MAX_UPLOADS_IN_FLIGHT, DEFAULT_WEB_ORIGINS } from './config.ts';
import { type ApiDeps, createContext } from './context.ts';
import { webCors } from './cors.ts';
import { notFound, onError, validationHook } from './errors.ts';
import { geoEdge } from './geo.ts';
import { accountsRoutes } from './routes/accounts.ts';
import { geoRoutes } from './routes/geo.ts';
import { healthRoutes } from './routes/health.ts';
import { marketsRoutes } from './routes/markets.ts';
import { metadataRoutes } from './routes/metadata.ts';
import { pointsRoutes } from './routes/points.ts';
import { protocolRoutes } from './routes/protocol.ts';
import { quotesRoutes } from './routes/quotes.ts';
import { searchRoutes } from './routes/search.ts';
import { stocksRoutes } from './routes/stocks.ts';
import { tokensRoutes } from './routes/tokens.ts';
import { PoolKey } from './schemas.ts';
import { liveStream, streamRoutes } from './stream.ts';

export type { ApiDeps } from './context.ts';

export function createApp(deps: ApiDeps) {
  const ctx = createContext(deps);
  const app = new OpenAPIHono({ defaultHook: validationHook });
  const live = deps.stream === undefined ? null : liveStream(app, ctx, deps.stream);
  app.onError(onError);
  app.notFound(notFound);

  // Before any route, so they see every request, unknown paths included; CORS first, so every
  // answer to the web app, the geo edge's own included, carries its header.
  app.use(webCors(deps.webOrigins ?? DEFAULT_WEB_ORIGINS));
  app.use(geoEdge(deps.geo));

  // Shared components first, so a route that describes one of its fields gets its own
  // description beside the reference rather than overwriting the component's.
  app.openAPIRegistry.register('PoolKey', PoolKey);

  app.route('/', geoRoutes());
  app.route('/', healthRoutes(ctx, live?.stream ?? null));
  app.route('/', marketsRoutes(ctx));
  app.route('/', searchRoutes(ctx));
  app.route('/', tokensRoutes(ctx));
  app.route('/', stocksRoutes(ctx));
  app.route('/', quotesRoutes(ctx));
  app.route('/', pointsRoutes(ctx));
  app.route('/', accountsRoutes(ctx));
  app.route('/', protocolRoutes(ctx));
  app.route(
    '/',
    metadataRoutes({
      pinner: deps.pinner ?? null,
      trustCfHeader: deps.geo.trustCfHeader,
      nowMs: ctx.nowMs,
      maxInFlight: deps.maxUploadsInFlight ?? DEFAULT_MAX_UPLOADS_IN_FLIGHT,
      ...(deps.uploadBodyDeadlineMs === undefined
        ? {}
        : { bodyDeadlineMs: deps.uploadBodyDeadlineMs }),
    }),
  );
  // Behind the geo edge too: a sanctioned country is refused before the upgrade.
  app.route('/', streamRoutes(live?.upgrade ?? null));

  // `main.ts` starts the stream and hooks it into the node server's upgrades.
  return Object.assign(app, { stream: live?.stream ?? null });
}

export type App = ReturnType<typeof createApp>;
