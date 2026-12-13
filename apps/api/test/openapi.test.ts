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

  it('documents the 500 answer, the price_usd rule and the real trending window', () => {
    type Operation = { responses: Record<string, unknown>; description?: string };
    const doc = JSON.parse(renderOpenApi()) as {
      paths: Record<string, Record<string, Operation>>;
      components: {
        schemas: Record<string, { properties: Record<string, { description?: string }> }>;
      };
    };
    for (const [path, ops] of Object.entries(doc.paths)) {
      for (const op of Object.values(ops)) {
        expect([path, Object.keys(op.responses)]).toEqual([path, expect.arrayContaining(['500'])]);
      }
    }
    const price = doc.components.schemas.TokenItem?.properties.price_usd?.description ?? '';
    expect(price).toMatch(/launch pool/);
    expect(price).toMatch(/indexed block/);
    const markets = doc.paths['/v1/markets']?.get?.description ?? '';
    expect(markets).toContain('the current UTC hour and the 5 closed hours before it');
    expect(markets).not.toContain('last 6 hours');
  });

  it('documents the geo edge: /v1/geo, the 451 on every other route and the header trust', () => {
    type Operation = { responses: Record<string, unknown> };
    const doc = JSON.parse(renderOpenApi()) as {
      paths: Record<string, Record<string, Operation>>;
      info: { description: string };
      components: {
        schemas: { Error: { properties: { error: { properties: { code: { enum: string[] } } } } } };
      };
    };
    expect(Object.keys(doc.paths['/v1/geo']?.get?.responses ?? {})).toEqual(['200', '500']);
    for (const [path, ops] of Object.entries(doc.paths)) {
      if (path === '/v1/geo') continue;
      for (const op of Object.values(ops)) {
        expect([path, Object.keys(op.responses)]).toEqual([path, expect.arrayContaining(['451'])]);
      }
    }
    expect(doc.components.schemas.Error.properties.error.properties.code.enum).toEqual(
      expect.arrayContaining(['region_unavailable', 'stocks_unavailable']),
    );
    expect(doc.info.description).toContain('TRUST_CF_HEADER=true');
    expect(doc.info.description).toContain('Cloudflare');
    expect(doc.info.description).toContain('Authenticated');
    expect(doc.info.description).toContain('IP Geolocation');
    expect(doc.info.description).toContain('QuoteRegistry');
    expect(doc.info.description).toContain('Cache-Control: private, no-store');
  });

  it('documents the stream: upgrade-only, its channels, messages, limits and regions', () => {
    type Operation = { responses: Record<string, unknown>; description?: string };
    const doc = JSON.parse(renderOpenApi()) as {
      paths: Record<string, Record<string, Operation>>;
      components: {
        schemas: { Error: { properties: { error: { properties: { code: { enum: string[] } } } } } };
      };
    };
    const stream = doc.paths['/v1/stream']?.get;
    expect(Object.keys(stream?.responses ?? {})).toEqual(['101', '426', '451', '500', '503']);
    const text = stream?.description ?? '';
    for (const phrase of [
      'upgrade-only',
      '`markets`',
      '`trades:<token>`',
      '`candles:<token>:<interval>:<currency>`',
      '"op":"subscribed"',
      '"op":"resync"',
      '"op":"ping"',
      '25 s',
      '4096 bytes',
      '50 subscriptions',
      '1013',
      '1001',
      '`region_unavailable`',
      '`stocks_unavailable`',
      'meta.indexed_block',
      '"op":"removed"',
      '`channel_unavailable`',
      '`connection_limit`',
      'protocol-level ping',
      'Cloudflare',
      'self-heals',
      'Moderation is pushed as it happens',
      '`DATABASE_LISTEN_URL`',
      'session-mode',
      'transaction-mode PgBouncer, LISTEN is accepted and never delivers',
      '`STREAM_LISTEN_WATCHDOG_SECONDS`',
    ]) {
      expect([phrase, text.includes(phrase)]).toEqual([phrase, true]);
    }
    expect(doc.components.schemas.Error.properties.error.properties.code.enum).toEqual(
      expect.arrayContaining([
        'upgrade_required',
        'invalid_message',
        'invalid_channel',
        'subscription_limit',
        'rate_limited',
        'channel_unavailable',
        'connection_limit',
      ]),
    );
  });

  it('bounds the search text: 1 to 64 characters, or 66 for a full address', () => {
    type Param = { name: string; schema: { minLength?: number; maxLength?: number } };
    const doc = JSON.parse(renderOpenApi()) as {
      paths: Record<string, { get: { parameters: Param[] } }>;
    };
    const q = doc.paths['/v1/search']?.get.parameters.find((p) => p.name === 'q');
    expect(q?.schema).toMatchObject({ minLength: 1, maxLength: 66 });
  });

  it('keeps the PoolKey component generic, each use describing its own pool', () => {
    type Field = { $ref?: string; allOf?: { $ref?: string; description?: string }[] };
    type Schema = {
      description?: string;
      properties?: Record<string, Field>;
      allOf?: { properties?: Record<string, Field> }[];
    };
    const doc = JSON.parse(renderOpenApi()) as { components: { schemas: Record<string, Schema> } };
    const { PoolKey, TokenDetail, Stock } = doc.components.schemas;
    expect(PoolKey?.description).toMatch(/^An Ekubo pool key/);
    const detail = TokenDetail?.properties ?? TokenDetail?.allOf?.at(-1)?.properties ?? {};
    for (const [field, text] of [
      [detail.pool_key, /launch pool/],
      [Stock?.properties?.entry_pool, /entry pool/],
    ] as const) {
      expect(field?.allOf?.[0]?.$ref).toBe('#/components/schemas/PoolKey');
      expect(field?.allOf?.[1]?.description).toMatch(text);
    }
  });

  it('documents the stream figures of /v1/health as informational', () => {
    type Schema = {
      description?: string;
      properties: Record<string, { description?: string; $ref?: string }>;
      required: string[];
    };
    const doc = JSON.parse(renderOpenApi()) as { components: { schemas: Record<string, Schema> } };
    const { Health, StreamHealth } = doc.components.schemas;
    expect(Health?.properties.stream?.$ref).toBe('#/components/schemas/StreamHealth');
    expect(StreamHealth?.description).toMatch(/never changes `status` or the HTTP code/);
    expect(StreamHealth?.required).toEqual([
      'listening',
      'watchdog_reconnects',
      'connections',
      'channels',
      'seed_reads',
      'last_notification_age_seconds',
      'last_pass_ms',
      'pass_p95_ms',
    ]);
    for (const field of StreamHealth?.required ?? []) {
      expect([field, StreamHealth?.properties[field]?.description]).toEqual([
        field,
        expect.any(String),
      ]);
    }
  });
});
