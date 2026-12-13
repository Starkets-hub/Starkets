/**
 * The OpenAPI 3.1 document the web app and the SDK build against, generated from the route
 * schemas. Rendering is deterministic: keys are sorted at every level and nothing depends on the
 * clock, so regenerating an unchanged API gives the same bytes.
 */
import { fileURLToPath } from 'node:url';
import { loadNetwork } from '@starkets/chain';
import * as schema from '@starkets/db';
import { drizzle } from 'drizzle-orm/postgres-js';
import { createApp } from './app.ts';
import { parseGeoPolicy } from './config.ts';

export const OPENAPI_PATH = fileURLToPath(new URL('../openapi.json', import.meta.url));

const DESCRIPTION = [
  'Public API of Starkets, a stock-paired launchpad on Starknet: reads, plus one write that pins',
  "a token's launch metadata to IPFS.",
  '',
  'Conventions:',
  '- Every success is `{ data, meta }`; `meta` says how fresh the data is (`indexed_block`,',
  '  `lag_seconds`). Paginated lists add `meta.next_cursor`, an opaque cursor to send back unchanged.',
  '  `/v1/geo` reads no indexed data and answers `{ data }` alone. `POST /v1/metadata` answers',
  '  201 `{ uri, image }`.',
  '- Every error is `{ error: { code, message } }`, the message one sentence naming the cause and the fix.',
  '- Amounts, prices and USD values are exact decimal strings, never JSON numbers: token amounts in',
  '  whole tokens (decimals applied), prices per whole token, at most 27 fractional digits.',
  '- Percentages and ratios are decimal strings too, truncated towards zero at six fractional',
  '  digits: `*_pct` and `pct` fields in percent (12.5 means 12.5%), `graduation_progress` from 0 to 1.',
  '- A USD value is null when its quote asset has no fresh USD price; the request still succeeds.',
  '- Addresses are answered as 0x and 64 lowercase hex digits; any valid spelling is accepted.',
  '- Times are unix seconds.',
  '- Token images are third-party URLs. Load them through your own image proxy: fetching them',
  '  directly reveals visitor IP addresses to their hosts.',
  '- Each request runs with a 5 s database statement timeout.',
  '- Browsers may call the API from the web app origins the server lists (`WEB_ORIGINS`), with',
  '  GET and POST and never with credentials; any other origin gets no CORS header.',
  '',
  'Regions (`GET /v1/geo` says what the region of a request may use):',
  '- The country is read from the `CF-IPCountry` header, and only when the server runs with',
  '  `TRUST_CF_HEADER=true`. Set that only behind Cloudflare with IP Geolocation on, and with the',
  '  origin accepting traffic from Cloudflare alone: through Cloudflare Tunnel, Authenticated',
  '  Origin Pulls (mTLS), or a firewall allowing only Cloudflare IP ranges. Anyone who reaches',
  '  the origin directly can otherwise send any `CF-IPCountry`. A Cloudflare WAF rule blocking',
  '  the sanctioned countries adds a second line. Without the setting every country is unknown.',
  '- A sanctioned country gets 451 `region_unavailable` on every route but `GET /v1/geo`.',
  '- A token is stock-paired when its quote is a listed stock, or a quote any executed',
  '  QuoteRegistry config ever marked as a stock (it stays one if later disabled).',
  '- Where stock-paired markets are restricted, and when the country is unknown, stock routes',
  '  and stock-paired tokens answer 451 `stocks_unavailable`, and lists leave stock-paired',
  '  markets out.',
  '- Every answer carries `Vary: CF-IPCountry` and `Cache-Control: private, no-store`.',
  '',
  'Live updates: `GET /v1/stream` is a WebSocket; its operation describes the protocol.',
  '',
  'Points are a non-transferable loyalty score with no promised value.',
].join('\n');

/** The document object, built from an app whose database is never queried. */
export function buildOpenApiDocument() {
  const app = createApp({
    db: drizzle.mock({ schema }),
    network: loadNetwork('sepolia', {}),
    hermesFetch: () => Promise.reject(new Error('the document build never fetches')),
    ipfsGateway: 'https://ipfs.io/ipfs/',
    geo: parseGeoPolicy({}),
  });
  return app.getOpenAPI31Document({
    openapi: '3.1.0',
    info: { title: 'Starkets API', version: '1.0.0', description: DESCRIPTION },
    tags: [
      { name: 'geo' },
      { name: 'health' },
      { name: 'markets' },
      { name: 'tokens' },
      { name: 'stocks' },
      { name: 'quotes' },
      { name: 'points' },
      { name: 'accounts' },
      { name: 'protocol' },
      { name: 'metadata' },
      { name: 'stream' },
    ],
  });
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (typeof value !== 'object' || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    out[key] = sortKeys((value as Record<string, unknown>)[key]);
  }
  return out;
}

/** The committed file's exact contents. */
export function renderOpenApi(): string {
  return `${JSON.stringify(sortKeys(buildOpenApiDocument()), null, 2)}\n`;
}
