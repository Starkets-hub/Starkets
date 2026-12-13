/**
 * CORS for the web app. The configured origins may call the API from a browser with GET and
 * POST, and send a JSON body; credentials are never allowed, so no cookie or authorization
 * header ever rides along. Any other origin gets no CORS header at all, and its browser keeps
 * the answer from the page that asked. Mounted before the geo edge, so a region's 451 notice
 * stays readable by the web app.
 */
import type { MiddlewareHandler } from 'hono';

export const CORS_ALLOW_METHODS = 'GET, POST, OPTIONS';
export const CORS_ALLOW_HEADERS = 'Content-Type';
/** How long a browser may reuse a preflight answer. */
export const CORS_MAX_AGE_SECONDS = 600;

export function webCors(origins: readonly string[]): MiddlewareHandler {
  const allowed: ReadonlySet<string> = new Set(origins);
  return async (c, next) => {
    const origin = c.req.header('Origin');
    const admitted = origin !== undefined && allowed.has(origin) ? origin : null;
    if (
      admitted !== null &&
      c.req.method === 'OPTIONS' &&
      c.req.header('Access-Control-Request-Method') !== undefined
    ) {
      c.res = new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': admitted,
          'Access-Control-Allow-Methods': CORS_ALLOW_METHODS,
          'Access-Control-Allow-Headers': CORS_ALLOW_HEADERS,
          'Access-Control-Max-Age': String(CORS_MAX_AGE_SECONDS),
          Vary: 'Origin',
        },
      });
      return;
    }
    await next();
    // Whether the header is there depends on Origin, so no cache may share the answer across it.
    c.res.headers.append('Vary', 'Origin');
    if (admitted !== null) c.res.headers.set('Access-Control-Allow-Origin', admitted);
  };
}
