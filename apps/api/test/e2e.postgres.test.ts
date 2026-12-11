/**
 * Smoke test against a real PostgreSQL 17 in a throwaway Docker container, through the
 * production driver (postgres.js). It runs only with `E2E_POSTGRES=1` and needs the local image
 * `postgres:17-alpine` (never pulled); see `docker-postgres.ts`.
 *
 * The real indexer process (`runIndexer`) indexes the Sepolia smoke launch from a fake chain into
 * that database, and the real API serves it over HTTP and WebSocket on 127.0.0.1. The stream's
 * listen connection goes through a local TCP proxy, so the test can cut it, refuse it or make it
 * silent. Nothing leaves the machine.
 *
 * The steps run in order and share one database, indexer and API:
 * 1. the migrate script, twice, on the empty database;
 * 2. a real chain NOTIFY from the poller reaching `trades:` and `markets` subscribers;
 * 3. moderation notices on their own channel reaching `markets` subscribers;
 * 4. a rollback the poller announces giving `resync`;
 * 5. the listen backend terminated, blocks committed while it is down, then a rollback above the
 *    last block heard: `resync` both times;
 * 6. the listen backend terminated silently: the listen watchdog reconnects for real;
 * 7. the writer lock refusing a second session and a second indexer process;
 * 8. the lock session terminated: the indexer exits 1.
 */
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { serve } from '@hono/node-server';
import { loadNetwork } from '@starkets/chain';
import {
  type ClosableDb,
  type ClosableNotifier,
  createDb,
  createNotifier,
  createSessionDb,
  queryRows,
} from '@starkets/db';
import {
  acquireWriterLock,
  addAt,
  applyModeration,
  createRpc,
  type FakeChain,
  felt,
  fixtureTx,
  i129,
  parseIndexerConfig,
  runIndexer,
  SMOKE_BLOCKS,
  SMOKE_TOKEN,
  smokeChain,
  u256,
  WRITER_LOCK_KEY,
  WriterLockHeldError,
} from '@starkets/indexer/testing';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import { parseGeoPolicy } from '../src/config.ts';
import { startPostgres, type ThrowawayPostgres, unavailableReason } from './docker-postgres.ts';
import { type Client, connect, type Message } from './stream-support.ts';
import { OPEN_COUNTRY } from './support.ts';
import { TcpProxy } from './tcp-proxy.ts';

const ENABLED = process.env.E2E_POSTGRES === '1';
/** Why the opt-in suite cannot run here (no Docker, or no local image); null when it can. */
const UNAVAILABLE = ENABLED ? await unavailableReason() : null;
// Straight to stderr: the runner hides console output of a file whose tests are all skipped.
if (UNAVAILABLE !== null) process.stderr.write(`${UNAVAILABLE}\n`);
const MIGRATE_SCRIPT = fileURLToPath(
  new URL('../../../packages/db/src/migrate.ts', import.meta.url),
);
const INDEXER_MAIN = fileURLToPath(new URL('../../indexer/src/main.ts', import.meta.url));
/** Short, so the silent-listen step ends within a minute; long enough not to fire elsewhere. */
const WATCHDOG_MS = 20_000;
/**
 * Step time limits, above each step's own worst case so a slow machine fails on the wait that
 * says what was missing rather than on the step's clock. A step's waits are bounded each: most
 * by 30 s, the watchdog's reconnect by `WATCHDOG_MS` plus two 5 s checks.
 */
const STEP_MS = 90_000;
const RECONNECT_STEP_MS = 120_000;
const SILENT_STEP_MS = WATCHDOG_MS + 60_000;
/** Longest any one close may take in teardown before it is given up, so removal always runs. */
const CLOSE_MS = 15_000;
const KEY_HIGH = (WRITER_LOCK_KEY >> 32n).toString();
const KEY_LOW = (WRITER_LOCK_KEY & 0xffff_ffffn).toString();
const LOCK_REFUSED =
  'Another Starkets indexer holds the writer lock on this database, so this one will not start; stop the other indexer first.';
const TRADES = `trades:${SMOKE_TOKEN}`;

const run = promisify(execFile);

/** Runs `script` with Node and `env` added; resolves to its exit code and output. */
async function node(
  script: string,
  env: Record<string, string>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await run(process.execPath, [script], {
      env: { ...process.env, ...env },
      timeout: 60_000,
      windowsHide: true,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? -1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

describe.skipIf(!ENABLED || UNAVAILABLE !== null)('real PostgreSQL (E2E_POSTGRES=1)', () => {
  let pg: ThrowawayPostgres | null = null;
  let admin: ClosableDb;
  let proxy: TcpProxy | null = null;
  let chain: FakeChain;
  let indexer: { run: Promise<number>; signals: EventEmitter; lines: string[] } | null = null;
  let api: {
    db: ClosableDb;
    notifier: ClosableNotifier;
    app: ReturnType<typeof createApp>;
    close(): Promise<void>;
  } | null = null;
  let client: Client;
  const warnings: string[] = [];
  /** Channels whose listen the driver re-established since the last `clear`. */
  const relistened = new Set<string>();

  /** The stream, which the app always has here. */
  const stream = () => {
    const s = api?.app.stream;
    if (s === undefined || s === null) throw new Error('no stream');
    return s;
  };

  async function cursor(): Promise<number | null> {
    const [row] = await queryRows<{ block: string }>(
      admin,
      sql`select cursor_block::text as block from indexer_state`,
    );
    return row === undefined ? null : Number(row.block);
  }

  async function untilCursor(block: number): Promise<void> {
    await vi.waitFor(async () => expect(await cursor()).toBe(block), {
      timeout: 30_000,
      interval: 100,
    });
  }

  /** Every message the client got so far is dropped, once the stream has nothing left to send. */
  async function drain(): Promise<void> {
    await stream().idle();
    await client.unsubscribe(`trades:0x${'0'.repeat(63)}1`);
    client.inbox.splice(0);
  }

  /** The backend of the stream's listen connection: the one whose last statement was a LISTEN. */
  async function listenBackend(): Promise<number> {
    const rows = await queryRows<{ pid: number }>(
      admin,
      sql`select pid from pg_stat_activity
        where datname = current_database() and pid <> pg_backend_pid() and query ilike 'listen %'`,
    );
    expect(rows).toHaveLength(1);
    return Number(rows[0]?.pid);
  }

  async function terminate(pid: number): Promise<void> {
    const [row] = await queryRows<{ ok: boolean }>(
      admin,
      sql`select pg_terminate_backend(${pid}::int) as ok`,
    );
    expect(row?.ok).toBe(true);
  }

  async function lockHolder(): Promise<number[]> {
    const rows = await queryRows<{ pid: number }>(
      admin,
      sql`select pid from pg_locks
        where locktype = 'advisory' and granted and objsubid = 1
          and classid = ${KEY_HIGH}::int8::oid and objid = ${KEY_LOW}::int8::oid`,
    );
    return rows.map((r) => Number(r.pid));
  }

  async function health(): Promise<Record<string, unknown>> {
    const res = await (api as NonNullable<typeof api>).app.request('/v1/health', {
      headers: { 'CF-IPCountry': OPEN_COUNTRY },
    });
    expect(res.status).toBe(200);
    return ((await res.json()) as { data: Record<string, unknown> }).data;
  }

  beforeAll(async () => {
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    });
    pg = await startPostgres();
    admin = createDb(pg.url, { max: 2 });
  }, 180_000);

  afterAll(
    async () => {
      /** `work`, given up after `CLOSE_MS`: a close that hangs must not keep the container. */
      const bounded = (work: () => Promise<unknown>) =>
        Promise.race([
          work().catch(() => {}),
          new Promise((resolve) => setTimeout(resolve, CLOSE_MS)),
        ]);
      try {
        client?.ws.terminate();
        if (api !== null) await bounded(() => (api as NonNullable<typeof api>).close());
        if (indexer !== null) {
          const running = indexer;
          running.signals.emit('SIGTERM');
          await bounded(() => running.run);
        }
        await bounded(() => admin?.close() ?? Promise.resolve());
        await bounded(() => proxy?.close() ?? Promise.resolve());
      } finally {
        await pg?.remove();
        vi.restoreAllMocks();
      }
    },
    6 * CLOSE_MS + 60_000,
  );

  it(
    'migrates an empty database with the migrate script, and again as a no-op',
    async () => {
      const url = (pg as ThrowawayPostgres).url;
      for (let i = 0; i < 2; i++) {
        const result = await node(MIGRATE_SCRIPT, { DATABASE_URL: url });
        expect(result).toMatchObject({ code: 0, stdout: 'Migrations applied.\n' });
      }
      const tables = await queryRows<{ name: string }>(
        admin,
        sql`select table_name as name from information_schema.tables where table_schema = 'public'`,
      );
      expect(tables.map((t) => t.name)).toEqual(
        expect.arrayContaining(['indexer_state', 'tokens', 'swaps', 'transfers', 'moderation']),
      );
      const [version] = await queryRows<{ v: string }>(admin, sql`select version() as v`);
      expect(version?.v).toMatch(/^PostgreSQL 17\./);
    },
    STEP_MS,
  );

  it(
    'indexes the smoke launch with the real indexer and serves it through the API',
    async () => {
      const url = (pg as ThrowawayPostgres).url;
      const config = parseIndexerConfig({ DATABASE_URL: url, INDEXER_POLL_INTERVAL_MS: '100' });
      const network = config.network;
      chain = smokeChain(network, 'launch').chain;
      // Startup reads the FeeRouter state and any quote pool, as on the real chain.
      chain.onCall(network.feeRouter, 'treasury', () => [felt(0x71)]);
      chain.onCall(network.feeRouter, 'growth', () => [felt(0x91)]);
      chain.onCall(network.feeRouter, 'stage', () => [felt(1)]);
      chain.onCall(network.feeRouter, 'treasury_inflow_usdc', () => [...u256(0n)]);
      chain.onCall(network.feeRouter, 'platform_token', () => [felt(0)]);
      chain.onCall(network.ekubo.core, 'get_pool_price', () => [...u256(0n), ...i129(0n)]);

      const lockSession = createSessionDb(url, { queryTimeoutSeconds: config.lockTimeoutSeconds });
      const signals = new EventEmitter();
      const lines: string[] = [];
      indexer = {
        signals,
        lines,
        run: runIndexer({
          config,
          db: createDb(url, { queryTimeoutSeconds: config.queryTimeoutSeconds }),
          lockSession: {
            db: lockSession,
            closed: lockSession.closed,
            close: () => lockSession.close(),
          },
          lockOptions: { checkMs: 500, checkTimeoutMs: (config.lockTimeoutSeconds + 5) * 1000 },
          createRpc: (o) =>
            createRpc('http://rpc.test', { ...o, fetch: chain.fetch, sleep: async () => {} }),
          fetchPinned: async () => {
            throw new Error('no network in this test');
          },
          resolveHost: async () => {
            throw new Error('no network in this test');
          },
          // Points are covered by their own tests; here they would only add load.
          runPointsEpochs: async () => 0,
          signals,
          exit: () => {
            throw new Error('the indexer asked to exit at once');
          },
          log: {
            info: (l) => lines.push(l),
            warn: (l) => lines.push(`warn: ${l}`),
            error: (l) => lines.push(`error: ${l}`),
          },
        }),
      };
      await untilCursor(SMOKE_BLOCKS.launch);
      expect(await lockHolder()).toHaveLength(1);

      // The API: its queries straight to Postgres, its listen connection through the proxy.
      proxy = new TcpProxy('127.0.0.1', (pg as ThrowawayPostgres).port);
      const proxyPort = await proxy.start();
      const listenUrl = new URL(url);
      listenUrl.port = String(proxyPort);
      const db = createDb(url, { connectTimeoutSeconds: 5 });
      const notifier = createNotifier(listenUrl.toString(), { connectTimeoutSeconds: 5 });
      // Records which channels reported a relisten: the driver retries each channel on its own
      // jittered backoff, so the two can come back seconds apart, each with its resync.
      const watched: ClosableNotifier = {
        listen: (channel, onPayload, onReconnect) =>
          notifier.listen(channel, onPayload, () => {
            relistened.add(channel);
            onReconnect();
          }),
        reconnect: () => notifier.reconnect(),
        close: () => notifier.close(),
      };
      const app = createApp({
        db,
        network: loadNetwork('sepolia', {}),
        hermesFetch: async () => {
          throw new Error('no network in this test');
        },
        ipfsGateway: 'https://ipfs.io/ipfs/',
        geo: parseGeoPolicy({ TRUST_CF_HEADER: 'true' }),
        stream: { notifier: watched, listenWatchdogMs: WATCHDOG_MS },
      });
      const live = app.stream;
      if (live === null) throw new Error('no stream');
      const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
      live.injectWebSocket(server);
      await new Promise<void>((resolve) => {
        if (server.listening) resolve();
        else server.once('listening', () => resolve());
      });
      api = {
        db,
        notifier,
        app,
        async close() {
          await live.close();
          await new Promise<void>((resolve) => server.close(() => resolve()));
          // Silent connections end only once the proxy lets go of them.
          await proxy?.close();
          await notifier.close();
          await db.close();
        },
      };
      await live.start();

      expect(await health()).toMatchObject({
        indexed_block: SMOKE_BLOCKS.launch,
        stream: { listening: true, watchdog_reconnects: 0 },
      });
      const res = await app.request(`/v1/tokens/${SMOKE_TOKEN}`, {
        headers: { 'CF-IPCountry': OPEN_COUNTRY },
      });
      expect(res.status).toBe(200);

      const { port } = server.address() as AddressInfo;
      const opened = await connect(`ws://127.0.0.1:${port}/v1/stream`);
      if (!('client' in opened)) throw new Error(`upgrade refused with ${opened.status}`);
      client = opened.client;
      expect(await client.subscribe(TRADES)).toMatchObject({ op: 'subscribed' });
      expect(await client.subscribe('markets')).toMatchObject({ op: 'subscribed' });
    },
    STEP_MS,
  );

  it(
    'delivers the poller NOTIFY of a committed range to trades and markets subscribers',
    async () => {
      addAt(chain, SMOKE_BLOCKS.buy, fixtureTx('buy'));
      const trades = await client.push(TRADES, 30_000);
      expect(trades.data).toEqual([expect.objectContaining({ block_number: SMOKE_BLOCKS.buy })]);
      const markets = await client.push('markets', 30_000);
      expect(markets.data).toEqual([expect.objectContaining({ token: SMOKE_TOKEN })]);
      await untilCursor(SMOKE_BLOCKS.buy);
      await drain();
    },
    STEP_MS,
  );

  it(
    'delivers moderation notices on their own channel to markets subscribers',
    async () => {
      const now = Math.floor(Date.now() / 1000);
      await applyModeration(admin, { token: SMOKE_TOKEN, action: 'hidden', reason: 'e2e' }, now);
      expect(await client.push('markets', 30_000)).toEqual({
        channel: 'markets',
        op: 'removed',
        tokens: [SMOKE_TOKEN],
      });
      await applyModeration(admin, { token: SMOKE_TOKEN, action: 'clear', reason: 'e2e' }, now);
      const item = await client.push('markets', 30_000);
      expect(item.data).toEqual([expect.objectContaining({ token: SMOKE_TOKEN })]);
      // A moderation notice carries no block: the chain position heard is unchanged.
      expect(stream().stats.heard).toBe(SMOKE_BLOCKS.buy);
      await drain();
    },
    STEP_MS,
  );

  it(
    'resyncs subscribers on a rollback the poller announces',
    async () => {
      const fork = SMOKE_BLOCKS.buy - 7;
      chain.fork(fork);
      addAt(chain, SMOKE_BLOCKS.buy, fixtureTx('buy'));
      chain.addEmptyBlocks(1);
      expect(await client.push(TRADES, 30_000)).toEqual({ channel: TRADES, op: 'resync' });
      expect(await client.push('markets', 30_000)).toEqual({ channel: 'markets', op: 'resync' });
      expect(indexer?.lines.some((l) => l.includes('error'))).toBe(false);
      await untilCursor(SMOKE_BLOCKS.buy + 1);
      await drain();
    },
    STEP_MS,
  );

  it(
    'resyncs after the listen backend is terminated, and again on a rollback above the last block heard',
    async () => {
      const heardBefore = SMOKE_BLOCKS.buy + 1;
      await vi.waitFor(() => expect(stream().stats.heard).toBe(heardBefore), { timeout: 10_000 });
      const watchdogBefore = stream().stats.watchdogReconnects;

      // The listen connection is cut, and cannot come back while two blocks commit.
      relistened.clear();
      (proxy as TcpProxy).refusing = true;
      await terminate(await listenBackend());
      addAt(chain, SMOKE_BLOCKS.sell, fixtureTx('sell'));
      await untilCursor(SMOKE_BLOCKS.sell);
      addAt(chain, SMOKE_BLOCKS.collect, fixtureTx('collect'));
      await untilCursor(SMOKE_BLOCKS.collect);
      (proxy as TcpProxy).refusing = false;

      // The driver listens again: the notifications in between were lost, so everyone resyncs.
      expect(await client.push(TRADES, 30_000)).toEqual({ channel: TRADES, op: 'resync' });
      await vi.waitFor(() => expect(relistened.size).toBe(2), { timeout: 30_000, interval: 50 });
      await drain();
      // Nothing more comes on its own: the next resync can only be the rollback's.
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      await stream().idle();
      expect(client.on(TRADES)).toEqual([]);

      // A rollback to a block above the last one heard before the loss still resyncs.
      expect(SMOKE_BLOCKS.sell).toBeGreaterThan(heardBefore);
      chain.fork(SMOKE_BLOCKS.sell);
      addAt(chain, SMOKE_BLOCKS.collect, fixtureTx('collect'));
      chain.addEmptyBlocks(1);
      expect(await client.push(TRADES, 30_000)).toEqual({ channel: TRADES, op: 'resync' });
      await untilCursor(SMOKE_BLOCKS.collect + 1);
      await drain();
      // The driver's own relisten did this, not the watchdog.
      expect(stream().stats.watchdogReconnects).toBe(watchdogBefore);
    },
    RECONNECT_STEP_MS,
  );

  it(
    'reconnects through the listen watchdog when the listen connection dies silently',
    async () => {
      await vi.waitFor(() => expect(stream().stats.heard).toBe(SMOKE_BLOCKS.collect + 1), {
        timeout: 10_000,
      });
      const before = stream().stats.watchdogReconnects;
      // The backend ends, and the client is never told: its socket stays open and silent.
      const silenced = await listenBackend();
      (proxy as TcpProxy).silenceAll();
      await terminate(silenced);
      addAt(chain, SMOKE_BLOCKS.claim, fixtureTx('claim'));
      await untilCursor(SMOKE_BLOCKS.claim);

      expect(await client.push(TRADES, WATCHDOG_MS + 30_000)).toEqual({
        channel: TRADES,
        op: 'resync',
      });
      expect(warnings).toContainEqual(
        `stream: the indexer committed block ${SMOKE_BLOCKS.claim}, but no notification came for ${WATCHDOG_MS / 1000} s; reconnecting the listen connection.`,
      );
      await vi.waitFor(() => expect(stream().stats.watchdogReconnects).toBe(before + 1));
      expect(await health()).toMatchObject({
        stream: { listening: true, watchdog_reconnects: before + 1 },
      });
      expect(await listenBackend()).not.toBe(silenced);
      await drain();

      // The new connection delivers on both channels.
      const now = Math.floor(Date.now() / 1000);
      await applyModeration(admin, { token: SMOKE_TOKEN, action: 'flagged', reason: 'e2e' }, now);
      const flagged: Message = await client.push('markets', 30_000);
      expect(flagged.data).toEqual([expect.objectContaining({ token: SMOKE_TOKEN })]);
      chain.addEmptyBlocks(1);
      await vi.waitFor(() => expect(stream().stats.heard).toBe(SMOKE_BLOCKS.claim + 1), {
        timeout: 30_000,
      });
    },
    SILENT_STEP_MS,
  );

  it(
    'refuses a second writer: another session, and another indexer process',
    async () => {
      const url = (pg as ThrowawayPostgres).url;
      const holders = await lockHolder();
      expect(holders).toHaveLength(1);

      const other = createSessionDb(url);
      try {
        await expect(acquireWriterLock({ db: other, closed: other.closed })).rejects.toBeInstanceOf(
          WriterLockHeldError,
        );
        const [row] = await queryRows<{ ok: boolean }>(
          other,
          sql`select pg_try_advisory_lock(${WRITER_LOCK_KEY.toString()}::int8) as ok`,
        );
        expect(row?.ok).toBe(false);
      } finally {
        await other.close();
      }

      const second = await node(INDEXER_MAIN, {
        DATABASE_URL: url,
        STARKETS_NETWORK: 'sepolia',
        // Never reached: the lock is refused before any RPC request.
        STARKNET_RPC_URL: 'http://127.0.0.1:9/',
      });
      expect(second.code).toBe(1);
      expect(second.stderr.trim()).toBe(LOCK_REFUSED);
      expect(await lockHolder()).toEqual(holders);
    },
    STEP_MS,
  );

  it(
    'exits 1 once the lock session is terminated, and frees the lock',
    async () => {
      const [holder] = await lockHolder();
      await terminate(holder as number);
      const running = indexer as NonNullable<typeof indexer>;
      await expect(running.run).resolves.toBe(1);
      expect(running.lines).toContainEqual(expect.stringMatching(/^error: Writer lock lost \(/));
      indexer = null;
      await vi.waitFor(async () => expect(await lockHolder()).toEqual([]), { timeout: 10_000 });
    },
    STEP_MS,
  );
});
