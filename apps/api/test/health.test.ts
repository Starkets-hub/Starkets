import { blocks, createTestDb, type Db } from '@starkets/db';
import { describe, expect, it } from 'vitest';
import { liveStream } from './stream-support.ts';
import {
  addToken,
  appFor,
  felt,
  freshDb,
  get,
  HOUR,
  meme,
  NOW,
  own,
  Q128,
  setIndexed,
} from './support.ts';

/** The stored hash row of block `n`, as the indexer keeps it for its cursor. */
async function addBlock(db: Db, n: number, timestamp: number): Promise<void> {
  await db.insert(blocks).values({ number: n, hash: felt(n), parentHash: felt(n - 1), timestamp });
}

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

  it('measures liveness once caught up, however old the cursor block is', async () => {
    const db = await freshDb({ updatedAt: NOW - 4 });
    // An idle chain: the head is the cursor, mined an hour ago, and the indexer polls on.
    await setIndexed(db, { cursorBlock: 1000, headBlock: 1000, updatedAt: NOW - 4 });
    await addBlock(db, 1000, NOW - HOUR);
    const { body } = await get(appFor(db), '/v1/health');
    expect(body.data).toMatchObject({ lag_blocks: 0, lag_seconds: 4, status: 'ok' });
  });

  it('measures the age of the indexed block while catching up, however fresh the commits', async () => {
    const db = await freshDb();
    // Ranges commit every second, but the cursor block is three hours old.
    await setIndexed(db, { cursorBlock: 1000, headBlock: 2800, updatedAt: NOW - 1 });
    await addBlock(db, 1000, NOW - 3 * HOUR);
    const app = appFor(db);
    const { body } = await get(app, '/v1/health');
    expect(body.data).toMatchObject({
      lag_blocks: 1800,
      lag_seconds: 3 * HOUR,
      status: 'degraded',
    });
    // Every response's meta says the same.
    expect(body.meta).toEqual({ network: 'sepolia', indexed_block: 1000, lag_seconds: 3 * HOUR });
    expect((await get(app, '/v1/markets')).body.meta).toMatchObject({ lag_seconds: 3 * HOUR });
  });

  it('keeps the larger lag when the indexer has also stopped writing', async () => {
    const db = await freshDb();
    await setIndexed(db, { cursorBlock: 1000, headBlock: 1010, updatedAt: NOW - 600 });
    await addBlock(db, 1000, NOW - 60);
    const { body } = await get(appFor(db), '/v1/health');
    expect(body.data).toMatchObject({ lag_seconds: 600, status: 'degraded' });
  });

  it('falls back to liveness while behind when the cursor block has no stored row', async () => {
    // Before the first range commits, the indexer has stored no block.
    const db = await freshDb({ updatedAt: NOW - 7 });
    const { body } = await get(appFor(db), '/v1/health');
    expect(body.data).toMatchObject({ lag_blocks: 3, lag_seconds: 7, status: 'ok' });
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
