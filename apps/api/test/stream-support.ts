/**
 * A live stream over a real WebSocket server on an ephemeral localhost port, with PGlite's own
 * `LISTEN`/`NOTIFY` as the notifier and a manual clock for the heartbeat. Nothing leaves the
 * machine.
 */
import type { AddressInfo } from 'node:net';
import type { PGlite } from '@electric-sql/pglite';
import { serve } from '@hono/node-server';
import type { ClosableDb, Db, Notifier } from '@starkets/db';
import { NOTIFY_CHANNEL, notifyPayload } from '@starkets/indexer/testing';
import { sql } from 'drizzle-orm';
import { afterEach } from 'vitest';
import WebSocket from 'ws';
import type { ApiDeps } from '../src/app.ts';
import type { StreamDeps, StreamTimers } from '../src/stream.ts';
import { appFor, freshDb, OPEN_COUNTRY } from './support.ts';

/** Timers that only fire when a test advances the clock. */
export class ManualTimers implements StreamTimers {
  private clock = 0;

  now(): number {
    return this.clock;
  }
  private seq = 0;
  private readonly tasks = new Map<number, { at: number; every: number | null; fn: () => void }>();

  setTimeout(fn: () => void, ms: number): unknown {
    this.tasks.set(++this.seq, { at: this.clock + ms, every: null, fn });
    return this.seq;
  }

  setInterval(fn: () => void, ms: number): unknown {
    this.tasks.set(++this.seq, { at: this.clock + ms, every: ms, fn });
    return this.seq;
  }

  clearTimeout(handle: unknown): void {
    this.tasks.delete(handle as number);
  }

  clearInterval(handle: unknown): void {
    this.tasks.delete(handle as number);
  }

  /** Timers not yet fired or cleared, intervals included. */
  get active(): number {
    return this.tasks.size;
  }

  /** Moves the clock on by `ms`, firing every timer due on the way, in time order. */
  advance(ms: number): void {
    const end = this.clock + ms;
    for (;;) {
      let due: [number, { at: number; every: number | null; fn: () => void }] | undefined;
      for (const entry of this.tasks) {
        if (entry[1].at <= end && (due === undefined || entry[1].at < due[1].at)) due = entry;
      }
      if (due === undefined) break;
      const [id, task] = due;
      this.clock = task.at;
      if (task.every === null) this.tasks.delete(id);
      else task.at += task.every;
      task.fn();
    }
    this.clock = end;
  }
}

/** PGlite `LISTEN`, and a way to play the listen connection dropping and coming back. */
export function pgliteNotifier(client: PGlite) {
  /** One entry per listen, as a real connection reports to each listener, however alike. */
  const reconnects = new Set<{ onReconnect: () => void }>();
  const notifier = {
    listening: 0,
    /** Calls of `reconnect`. */
    reconnects: 0,
    async listen(channel: string, onPayload: (p: string) => void, onReconnect: () => void) {
      const stop = await client.listen(channel, onPayload);
      const entry = { onReconnect };
      reconnects.add(entry);
      notifier.listening++;
      return async () => {
        reconnects.delete(entry);
        notifier.listening--;
        await stop();
      };
    },
    /** Plays the listen connection coming back: every listener hears of it, synchronously. */
    async reconnect() {
      notifier.reconnects++;
      for (const r of [...reconnects]) r.onReconnect();
    },
  } satisfies Notifier & Record<string, unknown>;
  return notifier;
}

export type Message = Record<string, unknown> & {
  channel?: string;
  op?: string;
  data?: unknown;
  error?: { code: string; message: string };
};

const isReply = (m: Message) =>
  m.error !== undefined || m.op === 'subscribed' || m.op === 'unsubscribed';

/** A WebSocket client that keeps every message and lets a test wait for the next one it wants. */
export class Client {
  readonly ws: WebSocket;
  readonly inbox: Message[] = [];
  readonly closed: Promise<{ code: number; reason: string }>;
  private readonly waiters = new Set<() => void>();

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on('message', (data) => {
      this.inbox.push(JSON.parse(data.toString()) as Message);
      for (const w of [...this.waiters]) w();
    });
    this.closed = new Promise((resolve) => {
      ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() }));
    });
  }

  send(frame: unknown): void {
    this.ws.send(typeof frame === 'string' ? frame : JSON.stringify(frame));
  }

  /** Removes and returns the first message matching `match`, waiting for it if need be. */
  next(match: (m: Message) => boolean = () => true, timeoutMs = 5000): Promise<Message> {
    return new Promise((resolve, reject) => {
      const check = () => {
        const i = this.inbox.findIndex(match);
        if (i === -1) return false;
        const [m] = this.inbox.splice(i, 1);
        this.waiters.delete(check);
        clearTimeout(timer);
        resolve(m as Message);
        return true;
      };
      const timer = setTimeout(() => {
        this.waiters.delete(check);
        reject(new Error(`no matching message within ${timeoutMs} ms`));
      }, timeoutMs);
      if (!check()) this.waiters.add(check);
    });
  }

  /** The next push on `channel`: data or a resync. */
  push(channel: string, timeoutMs?: number): Promise<Message> {
    return this.next((m) => m.channel === channel && !isReply(m), timeoutMs);
  }

  /** Sends `frame` and waits for its reply: an acknowledgement or an error. */
  request(frame: unknown): Promise<Message> {
    this.send(frame);
    return this.next(isReply);
  }

  subscribe(channel: string): Promise<Message> {
    return this.request({ op: 'subscribe', channel });
  }

  unsubscribe(channel: string): Promise<Message> {
    return this.request({ op: 'unsubscribe', channel });
  }

  /** Messages kept so far on `channel`. */
  on(channel: string): Message[] {
    return this.inbox.filter((m) => m.channel === channel);
  }

  close(): void {
    this.ws.close();
  }
}

/** The status of a refused upgrade, or the open socket. */
export function connect(
  url: string,
  country: string | null = OPEN_COUNTRY,
): Promise<{ client: Client } | { status: number }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: country === null ? {} : { 'CF-IPCountry': country } });
    const client = new Client(ws);
    ws.once('open', () => resolve({ client }));
    ws.once('unexpected-response', (_req, res) => {
      resolve({ status: res.statusCode ?? 0 });
      res.resume();
      ws.terminate();
    });
    ws.once('error', (err) => reject(err));
  });
}

export type Live = Awaited<ReturnType<typeof liveStream>>;
const running: { stop(): Promise<void> }[] = [];

/**
 * Waits for the stream to finish its fan-out, then for one reply: every message the server sent
 * before it has then arrived.
 */
export async function settle(live: Live, client: Client): Promise<void> {
  await live.stream.idle();
  await client.unsubscribe(`trades:0x${'0'.repeat(63)}1`);
}
afterEach(async () => {
  for (const live of running.splice(0)) await live.stop();
});

/** A started app with a live stream, serving on an ephemeral localhost port. */
export async function liveStream(
  options: {
    db?: ClosableDb;
    deps?: Partial<ApiDeps>;
    timers?: ManualTimers;
    stream?: Partial<StreamDeps>;
  } = {},
) {
  const db = options.db ?? (await freshDb());
  const pglite = (db as unknown as { $client: PGlite }).$client;
  const notifier = pgliteNotifier(pglite);
  const timers = options.timers ?? new ManualTimers();
  // The listen watchdog reads the database on the clock: only the tests about it turn it on.
  const app = appFor(db, {
    ...options.deps,
    stream: { notifier, timers, listenWatchdogMs: null, ...options.stream },
  });
  const stream = app.stream;
  if (stream === null) throw new Error('the app was built without its stream');
  await stream.start();
  const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
  stream.injectWebSocket(server);
  await new Promise<void>((resolve) => {
    if (server.listening) resolve();
    else server.once('listening', () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  const url = `ws://127.0.0.1:${port}/v1/stream`;
  const clients: Client[] = [];

  const live = {
    db,
    app,
    stream,
    notifier,
    timers,
    url,
    port,
    /** An open client from `country`, failing the test when the upgrade is refused. */
    async open(country: string | null = OPEN_COUNTRY): Promise<Client> {
      const result = await connect(url, country);
      if (!('client' in result)) throw new Error(`upgrade refused with ${result.status}`);
      clients.push(result.client);
      return result.client;
    },
    /** Commits `payloads` as the indexer does: in one transaction, delivered at its commit. */
    async notify(...payloads: { block: number; tokens: string[] | null }[]): Promise<void> {
      await (db as Db).transaction(async (tx) => {
        for (const p of payloads) {
          await tx.execute(
            sql`select pg_notify(${NOTIFY_CHANNEL}, ${notifyPayload(p.block, p.tokens)})`,
          );
        }
      });
    },
    async stop(): Promise<void> {
      for (const c of clients) c.ws.terminate();
      await stream.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  running.push(live);
  return live;
}
