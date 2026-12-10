/**
 * Every failure answers `{ error: { code, message } }`, the message one sentence naming the
 * cause and the fix, with no internals.
 */
import { describe, expect, it } from 'vitest';
import { appFor, freshDb, get } from './support.ts';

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
});
