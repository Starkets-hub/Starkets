/**
 * The geoblocking edge (spec 7), in two tiers:
 * - site: a sanctioned country gets 451 `region_unavailable` on every route but `GET /v1/geo`,
 *   decided before any route matches, so the answer never says whether a token exists;
 * - stocks: where stock-paired markets are restricted, and wherever the country is unknown,
 *   stock routes and stock-paired tokens answer 451 `stocks_unavailable` once their route has
 *   matched, and lists leave stock-paired markets out.
 * The country comes only from Cloudflare's `CF-IPCountry`, and only when the policy trusts it.
 * Every answer depends on it, so every answer is marked private and varying by that header.
 *
 * `geoTier` and `GeoPolicy` are what a WebSocket upgrade needs to decide the same tiers.
 */
import type { Context, MiddlewareHandler } from 'hono';
import { COUNTRY_CODE, type GeoPolicy, UNKNOWN_COUNTRIES } from './config.ts';
import { regionUnavailable, respondError, stocksUnavailable } from './errors.ts';

export type { GeoPolicy } from './config.ts';

/** What a request may use. `site` and `stocks` are true when allowed. */
export interface GeoTier {
  /** ISO 3166-1 alpha-2, or null when unknown or not trusted. */
  country: string | null;
  site: boolean;
  stocks: boolean;
}

declare module 'hono' {
  interface ContextVariableMap {
    geo: GeoTier;
  }
}

export const COUNTRY_HEADER = 'CF-IPCountry';

/** The one route a sanctioned country may reach, so the web app can show why. */
export const GEO_PATH = '/v1/geo';

/** An unknown country: the site stays open, stocks are closed (fail closed). */
const UNKNOWN: GeoTier = { country: null, site: true, stocks: false };

/** The tiers of a request with `headers` under `policy`. */
export function geoTier(headers: Pick<Headers, 'get'>, policy: GeoPolicy): GeoTier {
  const country = policy.trustCfHeader ? countryOf(headers.get(COUNTRY_HEADER)) : null;
  if (country === null) return UNKNOWN;
  const site = !policy.siteBlocked.has(country);
  return { country, site, stocks: site && !policy.stocksBlocked.has(country) };
}

/** The header's country, trimmed and uppercased; null for `XX`, `T1` and anything malformed. */
function countryOf(raw: string | null): string | null {
  if (raw === null) return null;
  const code = raw.trim().toUpperCase();
  return COUNTRY_CODE.test(code) && !UNKNOWN_COUNTRIES.has(code) ? code : null;
}

/** No shared cache may serve one region's answer to another. */
function privateToRegion(headers: Headers): void {
  headers.append('Vary', COUNTRY_HEADER);
  headers.set('Cache-Control', 'private, no-store');
}

/**
 * The edge, mounted before every route: it decides the request's tier, answers the site tier
 * itself and marks every answer, errors included, private to the region.
 */
export function geoEdge(policy: GeoPolicy): MiddlewareHandler {
  return async (c, next) => {
    const tier = geoTier(c.req.raw.headers, policy);
    c.set('geo', tier);
    if (tier.site || (c.req.method === 'GET' && c.req.path === GEO_PATH)) await next();
    else c.res = respondError(c, regionUnavailable());
    privateToRegion(c.res.headers);
  };
}

/** The request's tier; an app without the edge is treated as an unknown country. */
export function geoOf(c: Context): GeoTier {
  return (c.get('geo') as GeoTier | undefined) ?? UNKNOWN;
}

/** Route middleware for stock routes: 451 once the route has matched, before validation. */
export const stocksTier: MiddlewareHandler = async (c, next) => {
  if (!geoOf(c).stocks) throw stocksUnavailable();
  await next();
};
