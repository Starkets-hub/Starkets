import { describe, expect, it } from 'vitest';
import { DEFAULT_WEB_ORIGINS } from '../src/config.ts';
import { appFor, freshDb, OPEN_COUNTRY } from './support.ts';

const WEB = 'https://app.starkets.test';
const LOCAL = 'http://localhost:3001';

/** Every CORS header of a response, by lowercase name. */
const corsHeaders = (res: Response): Record<string, string> =>
  Object.fromEntries([...res.headers].filter(([name]) => name.startsWith('access-control-')));

const preflight = (origin: string) => ({
  method: 'OPTIONS',
  headers: {
    Origin: origin,
    'Access-Control-Request-Method': 'POST',
    'Access-Control-Request-Headers': 'content-type',
  },
});

describe('CORS', () => {
  it('CORS answers the configured origin and ignores others', async () => {
    const app = appFor(await freshDb(), { webOrigins: [WEB, LOCAL] });
    const from = (origin: string, country = OPEN_COUNTRY) => ({
      headers: { Origin: origin, 'CF-IPCountry': country },
    });

    for (const origin of [WEB, LOCAL]) {
      const res = await app.request('/v1/search?q=pepe', from(origin));
      expect(res.status).toBe(200);
      expect(corsHeaders(res)).toEqual({ 'access-control-allow-origin': origin });
      expect(res.headers.get('Vary')).toMatch(/Origin/);
      expect(res.headers.get('Vary')).toMatch(/CF-IPCountry/);

      const pre = await app.request('/v1/search', preflight(origin));
      expect(pre.status).toBe(204);
      expect(corsHeaders(pre)).toEqual({
        'access-control-allow-origin': origin,
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'Content-Type',
        'access-control-max-age': '600',
      });
    }

    // Errors carry the header too, so the web app can read them: a validation error, and the
    // notice a sanctioned country gets.
    for (const [path, country, status] of [
      ['/v1/search', OPEN_COUNTRY, 400],
      ['/v1/search?q=pepe', 'IR', 451],
    ] as const) {
      const res = await app.request(path, from(WEB, country));
      expect(res.status).toBe(status);
      expect(corsHeaders(res)).toEqual({ 'access-control-allow-origin': WEB });
    }

    // Any other origin, a near miss included, gets no CORS header at all.
    for (const origin of [
      'https://evil.test',
      `${WEB}/`,
      'http://app.starkets.test',
      'http://localhost:3000',
      'null',
    ]) {
      const res = await app.request('/v1/search?q=pepe', from(origin));
      expect(res.status).toBe(200);
      expect(corsHeaders(res), origin).toEqual({});
      const pre = await app.request('/v1/search', preflight(origin));
      expect(corsHeaders(pre), origin).toEqual({});
      expect(pre.status).not.toBe(204);
    }
    expect(corsHeaders(await app.request('/v1/geo'))).toEqual({});
  });

  it('allows the local web app by default and never credentials', async () => {
    expect(DEFAULT_WEB_ORIGINS).toEqual([LOCAL]);
    const app = appFor(await freshDb());
    const res = await app.request('/v1/geo', { headers: { Origin: LOCAL } });
    expect(corsHeaders(res)).toEqual({ 'access-control-allow-origin': LOCAL });
    const pre = await app.request('/v1/geo', preflight(LOCAL));
    expect(pre.headers.get('access-control-allow-credentials')).toBeNull();
    expect(corsHeaders(await app.request('/v1/geo', { headers: { Origin: WEB } }))).toEqual({});
    // Port 3000 is the API's own default port, not the web app's.
    const api = await app.request('/v1/geo', { headers: { Origin: 'http://localhost:3000' } });
    expect(corsHeaders(api)).toEqual({});
  });
});
