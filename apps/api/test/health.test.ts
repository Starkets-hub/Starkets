import { createTestDb } from '@starkets/db';
import { describe, expect, it } from 'vitest';
import { appFor, freshDb, get, NOW, own } from './support.ts';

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
});
