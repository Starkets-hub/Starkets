import { createServer } from 'node:net';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createSessionDb, queryRows } from '../src/index.ts';

/** A port the OS reports free. pglite-socket cannot report the port it bound for port 0. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

describe('createSessionDb (postgres.js)', () => {
  it('runs queries on one connection and reports when that connection drops', async () => {
    const pglite = new PGlite();
    const port = await freePort();
    const server = new PGLiteSocketServer({ db: pglite, port, host: '127.0.0.1' });
    await server.start();
    const session = createSessionDb(`postgres://postgres@127.0.0.1:${port}/postgres`);
    try {
      const [row] = await queryRows<{ one: number }>(session, sql`select 1 as one`);
      expect(row?.one).toBe(1);
      let dropped = false;
      void session.closed.then(() => {
        dropped = true;
      });
      await new Promise((r) => setTimeout(r, 50));
      expect(dropped).toBe(false);

      await server.stop();
      await session.closed;
      expect(dropped).toBe(true);
    } finally {
      await session.close();
      await server.stop();
      await pglite.close();
    }
  });

  it('settles `closed` when closed on purpose too', async () => {
    const pglite = new PGlite();
    const port = await freePort();
    const server = new PGLiteSocketServer({ db: pglite, port, host: '127.0.0.1' });
    await server.start();
    const session = createSessionDb(`postgres://postgres@127.0.0.1:${port}/postgres`);
    try {
      await queryRows(session, sql`select 1`);
      await session.close();
      await session.closed;
    } finally {
      await server.stop();
      await pglite.close();
    }
  });
});
