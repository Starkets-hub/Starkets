/**
 * The public read API. Routes are grouped per resource; every group shares the validation hook,
 * and the root turns any error into the `{ error: { code, message } }` body.
 */
import { OpenAPIHono } from '@hono/zod-openapi';
import { type ApiDeps, createContext } from './context.ts';
import { notFound, onError, validationHook } from './errors.ts';
import { geoEdge } from './geo.ts';
import { accountsRoutes } from './routes/accounts.ts';
import { geoRoutes } from './routes/geo.ts';
import { healthRoutes } from './routes/health.ts';
import { marketsRoutes } from './routes/markets.ts';
import { pointsRoutes } from './routes/points.ts';
import { protocolRoutes } from './routes/protocol.ts';
import { stocksRoutes } from './routes/stocks.ts';
import { tokensRoutes } from './routes/tokens.ts';

export type { ApiDeps } from './context.ts';

export function createApp(deps: ApiDeps) {
  const ctx = createContext(deps);
  const app = new OpenAPIHono({ defaultHook: validationHook });
  app.onError(onError);
  app.notFound(notFound);

  // Before any route, so it sees every request, unknown paths included.
  app.use(geoEdge(deps.geo));

  app.route('/', geoRoutes());
  app.route('/', healthRoutes(ctx));
  app.route('/', marketsRoutes(ctx));
  app.route('/', tokensRoutes(ctx));
  app.route('/', stocksRoutes(ctx));
  app.route('/', pointsRoutes(ctx));
  app.route('/', accountsRoutes(ctx));
  app.route('/', protocolRoutes(ctx));

  // The WebSocket route (Task 12) is mounted here; it needs the node server's upgrade hook,
  // which `main.ts` wires when it starts listening.

  return app;
}

export type App = ReturnType<typeof createApp>;
