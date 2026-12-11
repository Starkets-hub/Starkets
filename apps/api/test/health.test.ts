import { createTestDb } from '@starkets/db';
import { describe, expect, it } from 'vitest';
import { liveStream } from './stream-support.ts';
import { addToken, appFor, freshDb, get, meme, NOW, own, Q128, setIndexed } from './support.ts';

describe('GET /v1/health', () => {
  it('reports the indexed block, the head and the lag, ok within 30 s', async () => {
    const db = await freshDb({ updatedAt: NOW - 30 });
    const { status, body } = await get(appFor(db), '/v1/health');
    expect(status).toBe(200);
    expect(body).toEqual({
      data: {
        indexed_block: 1000,
        head_block: 1003,
        lag_blocks: 3,
        lag_seconds: 30,
        status: 'ok',
        // This app serves no live stream.
        stream: null,
      },
      meta: { network: 'sepolia', indexed_block: 1000, lag_seconds: 30 },
    });
  });

  it('is degraded once the indexer last wrote 31 s ago', async () => {
    const db = await freshDb({ updatedAt: NOW - 31 });
    const { status, body } = await get(appFor(db), '/v1/health');
    expect(status).toBe(200);
    expect(body.data).toMatchObject({ lag_seconds: 31, status: 'degraded' });
  });

  it('is 503 with an error body when the database is unreachable', async () => {
    const db = await createTestDb();
    await db.close();
    const { status, body } = await get(appFor(db), '/v1/health');
    expect(status).toBe(503);
    expect(body).toEqual({
      error: {
        code: 'database_unavailable',
        message: expect.stringMatching(/^The database .*; .*\.$/),
      },
    });
  });

  it('is 503 before the indexer has committed anything', async () => {
    const db = own(await createTestDb());
    const { status, body } = await get(appFor(db), '/v1/health');
    expect(status).toBe(503);
    expect(body).toMatchObject({ error: { code: 'not_indexed' } });
  });

  it('reports a stream that does not listen yet, or no longer, as not listening', async () => {
    const db = await freshDb();
    const live = await liveStream({ db });
    await live.stream.close();
    const { status, body } = await get(live.app, '/v1/health');
    expect(status).toBe(200);
    expect(body.data).toMatchObject({ stream: { listening: false, watchdog_reconnects: 0 } });
  });

  it('reports the live stream: sockets, channels, reads, the last notification and passes', async () => {
    const A = meme(1);
    const db = await freshDb();
    await addToken(db, { address: A, sqrtRatio: Q128 });
    const clock = { ms: NOW * 1000 };
    const live = await liveStream({ db, deps: { now: () => clock.ms } });
    const health = async () => (await get(live.app, '/v1/health')).body.data;

    expect(await health()).toMatchObject({
      status: 'ok',
      stream: {
        listening: true,
        watchdog_reconnects: 0,
        connections: 0,
        channels: 0,
        seed_reads: 0,
        last_notification_age_seconds: null,
        last_pass_ms: null,
        pass_p95_ms: null,
      },
    });

    const c = await live.open();
    await c.subscribe(`trades:${A}`);
    await c.subscribe('markets');
    await setIndexed(db, { cursorBlock: 1001, headBlock: 1001, updatedAt: NOW - 5 });
    await live.notify({ block: 1001, tokens: [A] });
    await c.push('markets');
    await live.stream.idle();
    clock.ms += 42_500;

    const data = await health();
    expect(data).toMatchObject({
      // The stream is informational: the indexer's lag alone decides the status.
      status: 'degraded',
      lag_seconds: 47,
      stream: {
        listening: true,
        watchdog_reconnects: 0,
        connections: 1,
        channels: 2,
        seed_reads: 0,
        last_notification_age_seconds: 42,
        // The stream's clock stood still in this test.
        last_pass_ms: 0,
        pass_p95_ms: 0,
      },
    });
  });
});
