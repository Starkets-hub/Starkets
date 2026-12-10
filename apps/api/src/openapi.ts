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

export const OPENAPI_PATH = fileURLToPath(new URL('../openapi.json', import.meta.url));

const DESCRIPTION = [
  'Public read API of Starkets, a stock-paired launchpad on Starknet.',
  '',
  'Conventions:',
  '- Every success is `{ data, meta }`; `meta` says how fresh the data is (`indexed_block`,',
  '  `lag_seconds`). Paginated lists add `meta.next_cursor`, an opaque cursor to send back unchanged.',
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
  });
  return app.getOpenAPI31Document({
    openapi: '3.1.0',
    info: { title: 'Starkets API', version: '1.0.0', description: DESCRIPTION },
    tags: [
      { name: 'health' },
      { name: 'markets' },
      { name: 'tokens' },
      { name: 'stocks' },
      { name: 'points' },
      { name: 'accounts' },
      { name: 'protocol' },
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
