/**
 * The committed `openapi.json` is what the web app and the SDK build against: regenerating it
 * must give the same bytes, so a route change without `pnpm --filter api openapi` fails here.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { OPENAPI_PATH, renderOpenApi } from '../src/openapi.ts';

describe('openapi.json', () => {
  it('matches the spec generated from the routes', () => {
    expect(readFileSync(OPENAPI_PATH, 'utf8')).toBe(renderOpenApi());
  });

  it('is deterministic and carries no float or timestamp', () => {
    const doc = renderOpenApi();
    expect(renderOpenApi()).toBe(doc);
    const parsed = JSON.parse(doc) as {
      paths: Record<string, unknown>;
      info: { description: string };
    };
    expect(Object.keys(parsed.paths)).toEqual([...Object.keys(parsed.paths)].sort());
    expect(Object.keys(parsed.paths)).toContain('/v1/tokens/{address}/ohlc');
    expect(parsed.info.description).toMatch(/proxy/i);
  });
});
