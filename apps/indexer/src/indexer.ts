/**
 * The indexer process, with every outside dependency injected: the database handles, the RPC
 * client, the metadata fetcher, timers, the clock, logs and the signal source. `main.ts` passes
 * the real ones; tests pass stand-ins, so no test touches the network.
 *
 * Startup, in order:
 * 1. take the single-writer lock (`writer-lock.ts`); another indexer holding it ends the
 *    process with code 1 before anything is read or written;
 * 2. log the startup warnings (`startup-checks.ts`);
 * 3. seed the FeeRouter state and the pools that price quotes at the indexed cursor, then load
 *    the pool price book: both are idempotent, so a restart seeds only what is missing;
 * 4. run, on one shared `AbortSignal`: the poller (with a stall watch), the metadata worker and
 *    the Points scheduler.
 *
 * Shutdown: the first SIGINT or SIGTERM aborts the shared signal. The RPC client cuts short a
 * request or backoff in flight; a range transaction already open runs to its commit or rollback,
 * since it does no network I/O. Once the poller, the metadata worker and the scheduler have all
 * stopped, the database is closed, then the lock session, and the exit code is 0. A second
 * signal exits at once with code 1: Postgres rolls back whatever transaction was open.
 *
 * A fatal poller error (even one that coincides with a signal), a startup failure or the loss
 * of the writer lock stops everything the same way, with exit code 1; the process should be restarted from the committed cursor. The
 * lock is watched from the moment it is taken until every task has stopped: a loss during
 * startup aborts the seeding reads at once, and a loss while stopping still exits 1.
 */
import { setTimeout as delay } from 'node:timers/promises';
import { NETWORK_CONFIGS } from '@starkets/chain';
import { type ClosableDb, reasonOf } from '@starkets/db';
import type { IndexerConfig } from './config.ts';
import { readIndexedCursor } from './cursor.ts';
import { createHandlers } from './handlers/index.ts';
import { seedProtocolConfig } from './handlers/protocol-config.ts';
import { createImpersonationCheck } from './impersonation.ts';
import { createMetadataWorker } from './metadata-worker.ts';
import { runPointsEpochs } from './points.ts';
import { runPointsScheduler } from './points-scheduler.ts';
import { isAbortOf, runPoller } from './poller.ts';
import { PoolPriceBook } from './pool-price-book.ts';
import { createQuoteUsd } from './prices.ts';
import { seedPricingPools } from './reference-pools.ts';
import type { Rpc, RpcOptions } from './rpc.ts';
import type { PinnedFetch, ResolveHost } from './safe-fetch.ts';
import { createStallWatch } from './stall.ts';
import { calendarWarning, unpricedQuoteWarnings } from './startup-checks.ts';
import {
  acquireWriterLock,
  type LockSession,
  type WriterLock,
  WriterLockHeldError,
  type WriterLockOptions,
} from './writer-lock.ts';

/** Where shutdown signals come from: `process` in production, an emitter in tests. */
export interface SignalSource {
  on(signal: 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
}

export interface IndexerLog {
  info(line: string): void;
  warn(line: string): void;
  error(line: string): void;
}

/** A sleep that rejects when `signal` aborts. */
export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

export interface IndexerDeps {
  config: IndexerConfig;
  /** The query pool. Closed by `runIndexer`. */
  db: ClosableDb;
  /** The dedicated lock connection. Closed by `runIndexer`, after `db`. */
  lockSession: LockSession & { close(): Promise<void> };
  /** Production: `createRpc(config.network.rpcUrl, options)`. */
  createRpc: (options: Pick<RpcOptions, 'signal' | 'onRetry'>) => Rpc;
  /** Production: `pinnedHttpsFetch`; never the global `fetch`. */
  fetchPinned: PinnedFetch;
  /** Production: `dnsResolveHost`. */
  resolveHost: ResolveHost;
  signals: SignalSource;
  /** Ends the process at once; called on a second signal. */
  exit: (code: number) => void;
  /** Milliseconds since the epoch. Default `Date.now`. */
  clock?: () => number;
  /** Shared by the poller, the metadata worker, the scheduler and the lock watch. */
  sleep?: Sleep;
  /** Test seam for a Points run; default `runPointsEpochs`. */
  runPointsEpochs?: typeof runPointsEpochs;
  /** How often the lock is checked, and how long a check may go unanswered. */
  lockOptions?: Omit<WriterLockOptions, 'sleep'>;
  log?: IndexerLog;
}

const consoleLog: IndexerLog = {
  info: (line) => console.log(line),
  warn: (line) => console.warn(line),
  error: (line) => console.error(line),
};

const defaultSleep: Sleep = (ms, signal) =>
  delay(ms, undefined, signal === undefined ? {} : { signal });

/** Where crashes are reported from: `process` in production, an emitter in tests. */
export interface CrashSource {
  on(event: 'unhandledRejection' | 'uncaughtException', listener: (err: unknown) => void): unknown;
}

/**
 * Ends the process on a rejection or exception nothing handled, with one sanitized line and
 * code 1: a restart resumes from the committed cursor, which beats running on in a state nobody
 * planned for. Postgres rolls back whatever transaction was open.
 */
export function installCrashHandlers(
  source: CrashSource,
  error: (line: string) => void,
  exit: (code: number) => void,
): void {
  source.on('unhandledRejection', (err) => {
    error(`Unhandled rejection (${reasonOf(err)}); exiting.`);
    exit(1);
  });
  source.on('uncaughtException', (err) => {
    error(`Uncaught exception (${reasonOf(err)}); exiting.`);
    exit(1);
  });
}

/** Runs the indexer until a signal, a fatal error or the loss of the lock; resolves to the exit code. */
export async function runIndexer(deps: IndexerDeps): Promise<number> {
  const { config, db, lockSession } = deps;
  const { network } = config;
  const log = deps.log ?? consoleLog;
  const clock = deps.clock ?? Date.now;
  const controller = new AbortController();
  const { signal } = controller;

  let signals = 0;
  const onSignal = (name: string) => () => {
    signals += 1;
    if (signals === 1) {
      log.info(`${name} received; stopping after the current range (send it again to force).`);
      controller.abort(new Error(`${name} received`));
    } else {
      log.error(`${name} received again; exiting now.`);
      deps.exit(1);
    }
  };
  deps.signals.on('SIGINT', onSignal('SIGINT'));
  deps.signals.on('SIGTERM', onSignal('SIGTERM'));

  const sleep: Sleep = deps.sleep ?? defaultSleep;
  const pointsRun = deps.runPointsEpochs ?? runPointsEpochs;

  let lock: WriterLock | null = null;
  let lostReason: string | null = null;
  /** Set when indexing failed for a reason other than a signal or a lost lock. */
  let failed = false;
  const tasks: Promise<unknown>[] = [];

  /** Startup, then indexing until the shared signal aborts or the poller fails. */
  async function run(): Promise<void> {
    try {
      lock = await acquireWriterLock(lockSession, {
        ...deps.lockOptions,
        sleep: (ms, s) => sleep(ms, s),
      });
    } catch (err) {
      if (err instanceof WriterLockHeldError) log.error(err.message);
      else log.error(`Cannot take the writer lock (${reasonOf(err)}); the indexer will not start.`);
      failed = true;
      return;
    }
    // From here on a lost lock stops everything at once, during startup too: the shared
    // signal cuts short any RPC read or backoff, and nothing more is seeded or indexed.
    void lock.lost.then((reason) => {
      lostReason ??= reason;
      controller.abort(new Error(`writer lock lost: ${reason}`));
    });
    log.info(`Starkets indexer (${network.name}) holds the writer lock.`);

    const calendar = calendarWarning(new Date(clock()));
    if (calendar !== null) log.warn(calendar);

    const rpc = deps.createRpc({
      signal,
      onRetry: ({ method, attempt, delayMs, reason }) => {
        // The first retry and every tenth after it: an outage is visible without flooding.
        if (attempt === 1 || attempt % 10 === 0) {
          log.warn(
            `RPC ${method} failed (${reasonOf(reason)}); retry ${attempt} in ${Math.round(delayMs / 1000)} s.`,
          );
        }
      },
    });

    const cursor = (await readIndexedCursor(db, network)).block;
    // The FeeRouter exists from the deployment block on, so a fresh database reads it there.
    if (await seedProtocolConfig(db, rpc, network, Math.max(cursor, network.deploymentBlock))) {
      log.info('Seeded the FeeRouter state.');
    }
    const seeded = await seedPricingPools(db, rpc, network, cursor);
    if (seeded.length > 0)
      log.info(`Seeded ${seeded.length} of the pools that price quotes, at block ${cursor}.`);
    const book = new PoolPriceBook(network);
    await book.load(db);
    for (const warning of unpricedQuoteWarnings(book)) log.warn(warning);

    const handlers = createHandlers({
      network,
      quoteUsdRay: createQuoteUsd(network, book),
      poolPrices: book,
      // Every listed stock, enrolled or not, is a name a launch may not pass for.
      onTokenLaunched: createImpersonationCheck(NETWORK_CONFIGS[network.name].stocks),
    });
    const worker = createMetadataWorker({
      db,
      fetchPinned: deps.fetchPinned,
      resolveHost: deps.resolveHost,
      gateway: config.ipfsGateway,
      clock,
      sleep: (ms, s) => sleep(ms, s).catch(() => {}),
      onError: (err) => log.error(`Metadata pass failed (${reasonOf(err)}); trying again.`),
    });

    log.info(`Indexing ${network.name} from block ${cursor + 1}.`);
    const poller = runPoller({
      rpc,
      db,
      network,
      handlers,
      pollMs: config.pollIntervalMs,
      signal,
      sleep,
      onStep: createStallWatch({ clock, log: (line) => log.warn(line) }),
    });
    tasks.push(
      poller,
      worker.run(signal),
      runPointsScheduler({
        run: () => pointsRun(db, network, Math.floor(clock() / 1000), signal),
        intervalMs: config.pointsIntervalMs,
        signal,
        sleep,
        log: (line) => log.info(line),
        error: (line) => log.error(line),
      }),
    );
    await poller;
  }

  try {
    await run();
  } catch (err) {
    // An abort cuts short a startup read or a range's RPC reads; a lost lock is reported below.
    // Any other error fails, even one that coincides with a shutdown signal.
    if (!isAbortOf(err, signal)) {
      log.error(`Indexing stopped on an error (${reasonOf(err)}); exiting.`);
      failed = true;
    }
  }
  if (!signal.aborted) controller.abort(new Error('indexer stopping'));
  // A range transaction in flight commits or rolls back before the database closes, and the
  // lock stays watched until nothing of this process can write any more.
  await Promise.allSettled(tasks);
  (lock as WriterLock | null)?.stop();
  // Read after the wait: a lock lost at any point before it was let go counts.
  const lost = lostReason as string | null;
  if (lost !== null) log.error(`Writer lock lost (${lost}); stopping indexing.`);
  await db
    .close()
    .catch((err: unknown) => log.error(`Closing the database failed (${reasonOf(err)}).`));
  // Last: the lock is freed only once nothing of this process can write any more.
  await lockSession
    .close()
    .catch((err: unknown) => log.error(`Closing the lock connection failed (${reasonOf(err)}).`));
  if (failed || lost !== null) return 1;
  log.info('Indexer stopped.');
  return 0;
}
