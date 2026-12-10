/**
 * The public read API. Routes are grouped per resource; every group shares the validation hook,
 * and the root turns any error into the `{ error: { code, message } }` body.
 */
import { OpenAPIHono } from '@hono/zod-openapi';
import { type ApiDeps, createContext } from './context.ts';
import { notFound, onError, validationHook } from './errors.ts';
import { healthRoutes } from './routes/health.ts';
import { marketsRoutes } from './routes/markets.ts';
import { tokensRoutes } from './routes/tokens.ts';

export type { ApiDeps } from './context.ts';

export function createApp(deps: ApiDeps) {
  const ctx = createContext(deps);
  const app = new OpenAPIHono({ defaultHook: validationHook });
  app.onError(onError);
  app.notFound(notFound);

  // Request middleware (the geoblocking of Task 11) is added here with `app.use`, before any
  // route, so it sees every request.

  app.route('/', healthRoutes(ctx));
  app.route('/', marketsRoutes(ctx));
  app.route('/', tokensRoutes(ctx));

  // The WebSocket route (Task 12) is mounted here; it needs the node server's upgrade hook,
  // which `main.ts` wires when it starts listening.

  return app;
}

export type App = ReturnType<typeof createApp>;
