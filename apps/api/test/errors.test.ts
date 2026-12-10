/**
 * Every failure answers `{ error: { code, message } }`, the message one sentence naming the
 * cause and the fix, with no internals.
 */
import { describe, expect, it } from 'vitest';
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
});
