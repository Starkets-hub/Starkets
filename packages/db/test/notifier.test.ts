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
function fakeClient(refuse = false) {
  const listeners: { fn: (p: string) => void; onlisten?: () => void }[] = [];
  const client = {
    unlistened: 0,
    ended: 0,
    channels: [] as string[],
    async listen(channel: string, fn: (p: string) => void, onlisten?: () => void) {
      if (refuse) throw new Error('connection refused');
      client.channels.push(channel);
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
    const notifier = notifierOver(() => client satisfies ListenClient);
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

describe('notifierOver reconnect', () => {
  it('listens again on a new connection, drops the old one, then reports a reconnect', async () => {
    const clients = [fakeClient(), fakeClient()];
    let opened = 0;
    const notifier = notifierOver(() => clients[opened++] as ReturnType<typeof fakeClient>);
    const [first, second] = clients as [
      ReturnType<typeof fakeClient>,
      ReturnType<typeof fakeClient>,
    ];
    const events: string[] = [];
    const unlistenChain = await notifier.listen(
      'starkets_events',
      (p) => events.push(`chain ${p}`),
      () => events.push('chain reconnect'),
    );
    await notifier.listen(
      'starkets_moderation',
      (p) => events.push(`moderation ${p}`),
      () => events.push('moderation reconnect'),
    );
    first.notify('1');
    expect(events).toEqual(['chain 1', 'moderation 1']);

    await notifier.reconnect();
    expect(opened).toBe(2);
    expect(second.channels).toEqual(['starkets_events', 'starkets_moderation']);
    expect(first.ended).toBe(1);
    expect(events.slice(2)).toEqual(['chain reconnect', 'moderation reconnect']);

    // Only the current connection is heard; a late payload of the old one is dropped.
    first.notify('stale');
    second.notify('2');
    expect(events.slice(4)).toEqual(['chain 2', 'moderation 2']);
    // A later drop of the new connection is a reconnect as before.
    second.relisten();
    expect(events.slice(6)).toEqual(['chain reconnect', 'moderation reconnect']);

    await unlistenChain();
    expect([first.unlistened, second.unlistened]).toEqual([0, 1]);
    await notifier.close();
    expect(second.ended).toBe(1);
  });

  it('stops a listen asked to stop mid-reconnect on the new connection too, leaking none', async () => {
    let open: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let entered: () => void = () => {};
    const listening = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const first = fakeClient();
    const second = fakeClient();
    const slowListen = second.listen.bind(second);
    second.listen = async (channel, fn, onlisten) => {
      entered();
      await gate;
      return slowListen(channel, fn, onlisten);
    };
    const clients = [first, second];
    let opened = 0;
    const notifier = notifierOver(() => clients[opened++] as ReturnType<typeof fakeClient>);
    const unlisten = await notifier.listen('starkets_events', () => {}, vi.fn());

    // Shutdown stops the listen while a reconnect is still listening on the new connection.
    const reconnecting = notifier.reconnect();
    await listening;
    const stopping = unlisten();
    open();
    await reconnecting;
    await stopping;
    expect(second.channels).toEqual(['starkets_events']);
    expect(second.unlistened).toBe(1);
    await notifier.close();
    expect([first.ended, second.ended]).toEqual([1, 1]);
  });

  it('keeps the old connection when the new one cannot listen, and reports nothing', async () => {
    const clients = [fakeClient(), fakeClient(true)];
    let opened = 0;
    const notifier = notifierOver(() => clients[opened++] as ReturnType<typeof fakeClient>);
    const [first, refused] = clients as [
      ReturnType<typeof fakeClient>,
      ReturnType<typeof fakeClient>,
    ];
    const payloads: string[] = [];
    const reconnect = vi.fn();
    await notifier.listen('starkets_events', (p) => payloads.push(p), reconnect);

    await expect(notifier.reconnect()).rejects.toThrow('connection refused');
    expect(refused.ended).toBe(1);
    expect(first.ended).toBe(0);
    expect(reconnect).not.toHaveBeenCalled();
    first.notify('still here');
    expect(payloads).toEqual(['still here']);
    await notifier.close();
    expect(first.ended).toBe(1);
  });

  it('bounds close by the end timeout when an old connection never finishes ending', async () => {
    const stuck = fakeClient();
    const endOptions: unknown[] = [];
    // A half-open connection: its end never settles.
    stuck.end = (options?: unknown) => {
      endOptions.push(options);
      return new Promise<void>(() => {});
    };
    const fresh = fakeClient();
    const clients = [stuck, fresh];
    let opened = 0;
    const notifier = notifierOver(() => clients[opened++] as ReturnType<typeof fakeClient>, {
      endTimeoutMs: 50,
    });
    await notifier.listen('starkets_events', () => {}, vi.fn());
    await notifier.reconnect();

    const started = Date.now();
    await notifier.close();
    expect(Date.now() - started).toBeLessThan(2_000);
    // The driver is asked to destroy the connection at the same bound, rounded up to seconds.
    expect(endOptions).toEqual([{ timeout: 1 }]);
    expect(fresh.ended).toBe(1);
  });

  it('bounds close when the current connection never finishes ending', async () => {
    const stuck = fakeClient();
    stuck.end = () => new Promise<void>(() => {});
    const notifier = notifierOver(() => stuck, { endTimeoutMs: 50 });
    await notifier.listen('starkets_events', () => {}, vi.fn());
    const started = Date.now();
    await notifier.close();
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('bounds close by one end timeout in all when an UNLISTEN hangs and so does the end', async () => {
    const stuck = fakeClient();
    stuck.end = () => new Promise<void>(() => {});
    const listen = stuck.listen;
    stuck.listen = async (...args: Parameters<typeof listen>) => {
      await listen(...args);
      return { unlisten: () => new Promise<void>(() => {}) };
    };
    const notifier = notifierOver(() => stuck, { endTimeoutMs: 1_000 });
    const unlisten = await notifier.listen('starkets_events', () => {}, vi.fn());
    void unlisten();
    const started = Date.now();
    await notifier.close();
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(900);
    expect(took).toBeLessThan(1_800);
  });

  it('ends a connection whose reconnect is still listening when close is asked', async () => {
    const first = fakeClient();
    const next = fakeClient();
    next.listen = () => new Promise<never>(() => {});
    const clients = [first, next];
    let opened = 0;
    const notifier = notifierOver(() => clients[opened++] as ReturnType<typeof fakeClient>, {
      endTimeoutMs: 50,
    });
    await notifier.listen('starkets_events', () => {}, vi.fn());
    void notifier.reconnect();
    await notifier.close();
    expect([first.ended, next.ended]).toEqual([1, 1]);
  });
});

describe('createNotifier (postgres.js)', () => {
  it('reconnects on demand over a new connection and reports it once', async () => {
    const pglite = new PGlite();
    const port = await freePort();
    const server = new PGLiteSocketServer({
      db: pglite,
      port,
      host: '127.0.0.1',
      // Room for the old and the new connection while they overlap.
      maxConnections: 4,
    });
    await server.start();
    const notifier = createNotifier(`postgres://postgres@127.0.0.1:${port}/postgres`);
    try {
      const reconnect = vi.fn();
      await notifier.listen('starkets_events', () => {}, reconnect);
      const open = () => server.getStats().activeConnections;
      expect(open()).toBe(1);
      await notifier.reconnect();
      expect(reconnect).toHaveBeenCalledTimes(1);
      // The old connection is closed: one listen connection is left.
      await vi.waitFor(() => expect(open()).toBe(1));
      await notifier.reconnect();
      expect(reconnect).toHaveBeenCalledTimes(2);
      await vi.waitFor(() => expect(open()).toBe(1));
    } finally {
      await notifier.close();
      await server.stop();
      await pglite.close();
    }
  });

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
