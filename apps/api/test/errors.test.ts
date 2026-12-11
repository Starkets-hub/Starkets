/**
 * Every failure answers `{ error: { code, message } }`, the message one sentence naming the
 * cause and the fix, with no internals.
 */
import { createTestDb, type Db } from '@starkets/db';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { onError, toApiError } from '../src/errors.ts';
import { appFor, freshDb, get, NOW } from './support.ts';

/** One sentence: a cause, a semicolon, a fix, a full stop. */
const SENTENCE = /^[^;.]+; [^;]+\.$/;

describe('errors', () => {
  it('answers an unknown route with the error shape', async () => {
    const app = appFor(await freshDb());
    const { status, body } = await get(app, '/v1/nothing-here');
    expect(status).toBe(404);
    expect(body).toEqual({
      error: { code: 'not_found', message: expect.stringMatching(SENTENCE) },
    });
  });

  it('refuses a malformed address with 400', async () => {
    const app = appFor(await freshDb());
    for (const bad of ['alice', '0x', `0x${'f'.repeat(65)}`, `0x${'f'.repeat(64)}`]) {
      const { status, body } = await get(app, `/v1/tokens/${bad}`);
      expect(status).toBe(400);
      expect(body).toEqual({
        error: { code: 'invalid_parameter', message: expect.stringMatching(SENTENCE) },
      });
      expect((body.error as { message: string }).message).toMatch(/^address /);
    }
  });

  it('refuses unknown enum values, naming the parameter and the allowed values', async () => {
    const app = appFor(await freshDb());
    const { status, body } = await get(app, '/v1/markets?filter=hot');
    expect(status).toBe(400);
    const message = (body.error as { message: string }).message;
    expect(message).toMatch(SENTENCE);
    expect(message).toContain('filter');
    expect(message).toContain('trending');
  });

  it('refuses a limit that is not a whole number from 1, and clamps one above the maximum', async () => {
    const app = appFor(await freshDb());
    for (const bad of ['0', '-1', '2.5', 'ten', '']) {
      const { status, body } = await get(app, `/v1/markets?limit=${bad}`);
      expect(status).toBe(400);
      expect((body.error as { message: string }).message).toMatch(/^limit .*; .*\.$/);
    }
    expect((await get(app, '/v1/markets?limit=1000')).status).toBe(200);
  });

  it('refuses a tampered or foreign cursor with 400, never 500', async () => {
    const app = appFor(await freshDb());
    const valid = Buffer.from(JSON.stringify({ f: 'top', k: ['1', `0x${'1'.repeat(64)}`] }));
    for (const cursor of [
      'not-base64!',
      Buffer.from('{"f":"new"').toString('base64url'),
      Buffer.from(JSON.stringify({ f: 'new', k: ['1;drop table tokens', '0x1'] })).toString(
        'base64url',
      ),
      // A cursor from another list.
      valid.toString('base64url'),
      'x'.repeat(600),
    ]) {
      const { status, body } = await get(app, `/v1/markets?filter=new&cursor=${cursor}`);
      expect(status).toBe(400);
      expect(body).toEqual({
        error: { code: 'invalid_cursor', message: expect.stringMatching(SENTENCE) },
      });
    }
  });

  it('refuses a well-formed cursor whose key is out of its column range with 400', async () => {
    const app = appFor(await freshDb());
    const FELT = `0x${'1'.repeat(64)}`;
    const TOKEN = `0x0${'7'.repeat(63)}`;
    const AT = String(NOW);
    const encode = (f: string, k: string[]) =>
      Buffer.from(JSON.stringify({ f, k })).toString('base64url');
    const cases: [string, string][] = [
      // Beyond int8 either way.
      ['/v1/markets?filter=new', encode('new', ['9999999999999999999', FELT])],
      ['/v1/markets?filter=graduating', encode('graduating', ['-9999999999999999999', FELT])],
      // A float8 overflow, a negative score and a negative volume.
      ['/v1/markets?filter=trending', encode('trending', ['1e+999', FELT, AT])],
      // Float8 underflow and subnormals, which Postgres refuses to cast.
      ['/v1/markets?filter=trending', encode('trending', ['1e-999', FELT, AT])],
      ['/v1/markets?filter=trending', encode('trending', ['1e-400', FELT, AT])],
      ['/v1/markets?filter=trending', encode('trending', ['4.9e-325', FELT, AT])],
      ['/v1/markets?filter=trending', encode('trending', ['-0', FELT, AT])],
      ['/v1/markets?filter=trending', encode('trending', ['NaN', FELT, AT])],
      ['/v1/markets?filter=trending', encode('trending', ['Infinity', FELT, AT])],
      ['/v1/markets?filter=trending', encode('trending', ['-1', FELT, AT])],
      ['/v1/markets?filter=top', encode('top', ['-5', FELT, AT])],
      // A ranking time that is no number of seconds, and one missing.
      ['/v1/markets?filter=top', encode('top', ['5', FELT, '1.5'])],
      ['/v1/markets?filter=trending', encode('trending', ['5', FELT])],
      // A block past the safe integers, a tx index past int4, a negative event index.
      [`/v1/tokens/${TOKEN}/trades`, encode('trades', ['9007199254740993', '0', '0'])],
      [`/v1/tokens/${TOKEN}/trades`, encode('trades', ['1', '9999999999', '0'])],
      [`/v1/tokens/${TOKEN}/trades`, encode('trades', ['1', '0', '-1'])],
    ];
    for (const [path, cursor] of cases) {
      const sep = path.includes('?') ? '&' : '?';
      const { status, body } = await get(app, `${path}${sep}cursor=${cursor}`);
      expect({ path, cursor, status }).toEqual({ path, cursor, status: 400 });
      expect(body).toEqual({
        error: { code: 'invalid_cursor', message: expect.stringMatching(SENTENCE) },
      });
    }
  });

  it('answers 503 database_unavailable on every route when the database is unreachable', async () => {
    const db = await createTestDb();
    await db.close();
    const app = appFor(db);
    const token = `0x0${'7'.repeat(63)}`;
    for (const path of [
      '/v1/health',
      '/v1/markets',
      `/v1/tokens/${token}`,
      `/v1/tokens/${token}/ohlc`,
      '/v1/stocks',
      '/v1/points/leaderboard',
      `/v1/accounts/${token}`,
      '/v1/protocol',
    ]) {
      const { status, body } = await get(app, path);
      expect({ path, status }).toEqual({ path, status: 503 });
      expect(body).toEqual({
        error: { code: 'database_unavailable', message: expect.stringMatching(SENTENCE) },
      });
    }
  });

  it('answers 503 query_timeout when a query runs past the statement timeout', async () => {
    // PGlite does not enforce statement_timeout, so the driver's error is stubbed.
    const timedOut = Object.assign(new Error('canceling statement due to statement timeout'), {
      code: '57014',
    });
    const db = { transaction: () => Promise.reject(timedOut) } as unknown as Db;
    const { status, body } = await get(appFor(db), '/v1/markets');
    expect(status).toBe(503);
    expect(body).toEqual({
      error: { code: 'query_timeout', message: expect.stringMatching(SENTENCE) },
    });
  });

  it('maps every driver connection failure to database_unavailable', () => {
    const withCode = (code: string) => Object.assign(new Error('driver detail'), { code });
    for (const code of [
      'CONNECT_TIMEOUT',
      'CONNECTION_CLOSED',
      'CONNECTION_ENDED',
      'CONNECTION_DESTROYED',
      'ECONNREFUSED',
      'ECONNRESET',
      'ETIMEDOUT',
      'ENOTFOUND',
      'EAI_AGAIN',
      'EHOSTUNREACH',
      'ENETUNREACH',
      'EPIPE',
      '08006',
      '57P01',
    ]) {
      expect([code, toApiError(withCode(code)).code]).toEqual([code, 'database_unavailable']);
    }
    expect(toApiError(new Error('wrapped', { cause: withCode('CONNECT_TIMEOUT') })).code).toBe(
      'database_unavailable',
    );
    expect(toApiError(withCode('57014')).code).toBe('query_timeout');
    expect(toApiError(withCode('42P01')).code).toBe('internal_error');
  });

  it('logs an internal error as its masked message and stack frames, never a password', async () => {
    const app = new Hono();
    app.get('/boom', () => {
      throw new Error('query on postgres://api:hunter2(")@db.test/starkets broke');
    });
    app.onError(onError);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await app.request('/boom');
      expect(res.status).toBe(500);
      expect(error).toHaveBeenCalledTimes(1);
      const args = error.mock.calls[0] as unknown[];
      expect(args).toHaveLength(1);
      const [first, ...frames] = String(args[0]).split('\n');
      expect(first).toBe('internal_error: query on postgres://db.test/*** broke');
      expect(frames.length).toBeGreaterThan(0);
      expect(String(args[0])).not.toContain('hunter2');
    } finally {
      error.mockRestore();
    }
  });

  it('pages from a tiny but valid trending score without failing', async () => {
    const app = appFor(await freshDb());
    const k = ['1e-200', `0x${'1'.repeat(64)}`, String(NOW)];
    const cursor = Buffer.from(JSON.stringify({ f: 'trending', k })).toString('base64url');
    const { status, body } = await get(app, `/v1/markets?filter=trending&cursor=${cursor}`);
    expect(status).toBe(200);
    expect(body.data).toEqual([]);
  });
});
