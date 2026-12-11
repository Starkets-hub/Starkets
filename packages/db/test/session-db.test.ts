import { connect, createServer, type Socket } from 'node:net';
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

  it('gives up a statement on a connection that went silent, and reports the session closed', async () => {
    const pglite = new PGlite();
    const port = await freePort();
    const server = new PGLiteSocketServer({ db: pglite, port, host: '127.0.0.1' });
    await server.start();
    const proxy = await silenceableProxy(port);
    const session = createSessionDb(`postgres://postgres@127.0.0.1:${proxy.port}/postgres`, {
      queryTimeoutSeconds: 1,
    });
    try {
      await queryRows(session, sql`select 1`);
      // Like a half-open TCP connection: nothing more arrives, and nothing says it closed.
      proxy.silence();
      const started = Date.now();
      const failure = await queryRows(session, sql`select 1`).then(
        () => null,
        (err: unknown) => err,
      );
      // Drizzle wraps the driver's error; its cause is the postgres.js timeout.
      expect((failure as Error).cause).toMatchObject({ code: 'QUERY_TIMEOUT' });
      // 1 s of query_timeout, then postgres.js waits 5 s for the cancel to be answered.
      expect(Date.now() - started).toBeLessThan(9000);
      await session.closed;
    } finally {
      await session.close();
      proxy.close();
      await server.stop();
      await pglite.close();
    }
  }, 20_000);
});

/** A TCP proxy to `target` that can go silent: it then drops every byte, both ways. */
async function silenceableProxy(target: number) {
  let silent = false;
  const sockets = new Set<Socket>();
  const proxy = createServer((client) => {
    const upstream = connect(target, '127.0.0.1');
    sockets.add(client).add(upstream);
    client.on('data', (b) => {
      if (!silent) upstream.write(b);
    });
    upstream.on('data', (b) => {
      if (!silent) client.write(b);
    });
    const end = () => {
      client.destroy();
      upstream.destroy();
    };
    client.on('error', end).on('close', end);
    upstream.on('error', end).on('close', end);
  });
  const port = await freePort();
  await new Promise<void>((resolve) => proxy.listen(port, '127.0.0.1', resolve));
  return {
    port,
    silence: () => {
      silent = true;
    },
    close: () => {
      for (const s of sockets) s.destroy();
      proxy.close();
    },
  };
}
