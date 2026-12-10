import { createServer } from 'node:net';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { describe, expect, it, vi } from 'vitest';
import { createNotifier, type ListenClient, notifierOver } from '../src/index.ts';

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

/** A client that records listeners and replays what a real connection would do. */
function fakeClient() {
  const listeners: { fn: (p: string) => void; onlisten?: () => void }[] = [];
  const client = {
    unlistened: 0,
    ended: 0,
    async listen(_channel: string, fn: (p: string) => void, onlisten?: () => void) {
      const l = onlisten === undefined ? { fn } : { fn, onlisten };
      listeners.push(l);
      l.onlisten?.();
      return {
        unlisten: async () => {
          client.unlistened++;
        },
      };
    },
    async end() {
      client.ended++;
    },
    notify: (p: string) => {
      for (const l of listeners) l.fn(p);
    },
    relisten: () => {
      for (const l of listeners) l.onlisten?.();
    },
  };
  return client;
}

describe('notifierOver', () => {
  it('passes payloads on and reports every listen after the first as a reconnect', async () => {
    const client = fakeClient();
    const notifier = notifierOver(client satisfies ListenClient);
    const payloads: string[] = [];
    const reconnect = vi.fn();
    const unlisten = await notifier.listen('starkets_events', (p) => payloads.push(p), reconnect);

    client.notify('{"block":1,"tokens":[]}');
    expect(payloads).toEqual(['{"block":1,"tokens":[]}']);
    expect(reconnect).not.toHaveBeenCalled();
    client.relisten();
    client.relisten();
    expect(reconnect).toHaveBeenCalledTimes(2);

    await unlisten();
    expect(client.unlistened).toBe(1);
    await notifier.close();
    expect(client.ended).toBe(1);
  });
});

describe('createNotifier (postgres.js)', () => {
  it('reports a reconnect once the listen connection comes back', async () => {
    const pglite = new PGlite();
    const port = await freePort();
    const server = new PGLiteSocketServer({
      db: pglite,
      port,
      host: '127.0.0.1',
      maxConnections: 2,
    });
    await server.start();
    const notifier = createNotifier(`postgres://postgres@127.0.0.1:${port}/postgres`);
    try {
      const reconnect = vi.fn();
      const unlisten = await notifier.listen('starkets_events', () => {}, reconnect);
      expect(reconnect).not.toHaveBeenCalled();

      await server.stop();
      await server.start();
      await vi.waitFor(() => expect(reconnect).toHaveBeenCalledTimes(1), { timeout: 15_000 });
      await unlisten();
    } finally {
      await notifier.close();
      await server.stop();
      await pglite.close();
    }
  });
});
