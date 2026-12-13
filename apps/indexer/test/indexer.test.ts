/**
 * The indexer process end to end, on PGlite and a fake chain: the lock, the startup order, the
 * shared shutdown signal and the exit codes. Timers, the signal source, the RPC transport and the
 * metadata fetcher are stand-ins, so nothing here touches the network.
 */
import { EventEmitter } from 'node:events';
import {
  NETWORK_CONFIGS,
  type Network,
  type PoolKey,
  poolId,
  type QuoteConfig,
  resolveNetwork,
  selectorOf,
} from '@starkets/chain';
import {
  type ClosableDb,
  createTestDb,
  type Db,
  indexerState,
  pools,
  protocolConfig,
  ZERO_FELT,
} from '@starkets/db';
import { eq, sql } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type IndexerConfig, parseIndexerConfig } from '../src/config.ts';
import { CursorConflictError } from '../src/cursor.ts';
import {
  type IndexerDeps,
  type IndexerLog,
  installCrashHandlers,
  runIndexer,
  type Sleep,
} from '../src/indexer.ts';
import { createRpc } from '../src/rpc.ts';
import { WRITER_LOCK_CHECK_TIMEOUT_MS } from '../src/writer-lock.ts';
import { i129, u256 } from './events.ts';
import { FakeChain, felt } from './fake-rpc.ts';

const sepolia = NETWORK_CONFIGS.sepolia;
const STRK = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';
const USDC = '0x0512feac6339ff7889822cb5aa2a86c848e9d392bb0e3e237c008674feed8343';
const REF_KEY: PoolKey = {
  token0: STRK,
  token1: USDC,
  fee: 170141183460469235273462165868118016n,
  tickSpacing: 1000n,
  extension: ZERO_FELT,
};
const REF_ID = poolId(REF_KEY);
/** Sepolia with STRK priced from a STRK/USDC pool, so startup has a pool to seed. */
const pooled: Network = resolveNetwork(
  {
    ...sepolia,
    quotes: sepolia.quotes.map(
      (q): QuoteConfig =>
        q.symbol === 'STRK' ? { ...q, usd: { source: 'pool', poolKey: REF_KEY } } : q,
    ),
  },
  {},
);
const SQRT = 2n ** 128n / 4_000_000n;
/** 2026-12-11: the calendar covers this year and the next. */
const NOW_MS = Date.UTC(2026, 11, 11, 12);

const dbs: ClosableDb[] = [];
afterEach(async () => {
  await Promise.all(dbs.splice(0).map((db) => db.close().catch(() => {})));
});

/** A sleep that waits one turn of the event loop and rejects when its signal aborts. */
function tickingSleep() {
  let inFlight = 0;
  const sleep: Sleep = (_ms, signal) =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      inFlight += 1;
      const done = () => {
        inFlight -= 1;
        signal?.removeEventListener('abort', onAbort);
      };
      const t = setImmediate(() => {
        done();
        resolve();
      });
      const onAbort = () => {
        clearImmediate(t);
        done();
        reject(signal?.reason);
      };
      signal?.addEventListener('abort', onAbort);
    });
  return { sleep, inFlight: () => inFlight };
}

interface Harness {
  run: Promise<number>;
  chain: FakeChain;
  db: ClosableDb;
  signals: EventEmitter;
  exit: ReturnType<typeof vi.fn>;
  events: string[];
  lines: string[];
  /** RPC methods in the order served; `starknet_call` as `call:<selector>`. */
  methods: string[];
  dropLock: () => void;
  sleepsInFlight: () => number;
}

interface HarnessOptions {
  network?: Network;
  /** Sqrt ratio Ekubo reports for the reference pool; 0 is uninitialised. */
  poolSqrt?: bigint;
  lockDb?: Db;
  clockMs?: number;
  /** Runs inside every database transaction, once it is open, before its work. */
  onTransaction?: () => Promise<void> | void;
  /** A database to reuse, as a restarted process would. */
  db?: ClosableDb;
  /** Leave the database open when the indexer closes it, for a restart on it. */
  keepOpen?: boolean;
  /**
   * Holds every request for this `starknet_call` selector unanswered until its signal aborts,
   * calling `onHeld` when it arrives: an RPC that hangs mid-startup.
   */
  hold?: { selector: string; onHeld: () => void };
  runPointsEpochs?: IndexerDeps['runPointsEpochs'];
}

async function start(options: HarnessOptions = {}): Promise<Harness> {
  const network = options.network ?? resolveNetwork(sepolia, {});
  const chain = new FakeChain(network.deploymentBlock - 1);
  chain.addEmptyBlocks(5);
  chain.onCall(network.feeRouter, 'treasury', () => [felt(0x71)]);
  chain.onCall(network.feeRouter, 'growth', () => [felt(0x91)]);
  chain.onCall(network.feeRouter, 'stage', () => [felt(1)]);
  chain.onCall(network.feeRouter, 'treasury_inflow_usdc', () => [...u256(0n)]);
  chain.onCall(network.feeRouter, 'platform_token', () => [ZERO_FELT]);
  const sqrt = options.poolSqrt ?? SQRT;
  chain.onCall(network.ekubo.core, 'get_pool_price', () => [
    ...u256(sqrt),
    ...i129(sqrt === 0n ? 0n : -30_403_000n),
  ]);
  const methods: string[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    const req = JSON.parse(String(init.body)) as {
      method: string;
      params: { request?: { entry_point_selector: string } };
    };
    methods.push(
      req.method === 'starknet_call'
        ? `call:${req.params.request?.entry_point_selector}`
        : req.method,
    );
    if (
      options.hold !== undefined &&
      req.params.request?.entry_point_selector === options.hold.selector
    ) {
      options.hold.onHeld();
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    }
    return chain.fetch(url, init);
  };

  const events: string[] = [];
  const lines: string[] = [];
  const log: IndexerLog = {
    info: (l) => lines.push(l),
    warn: (l) => lines.push(`warn: ${l}`),
    error: (l) => lines.push(`error: ${l}`),
  };

  const given = options.db;
  const db: ClosableDb =
    given === undefined ? await createTestDb() : Object.assign(Object.create(given), {});
  if (given === undefined) dbs.push(db);
  const realClose = db.close.bind(db);
  db.close = async () => {
    events.push(`db close (sleeps in flight: ${ticking.inFlight()})`);
    if (options.keepOpen !== true) await realClose();
  };
  if (options.onTransaction !== undefined) {
    const hook = options.onTransaction;
    const transaction = db.transaction.bind(db);
    vi.spyOn(db, 'transaction').mockImplementation(async (fn, config) => {
      try {
        return await transaction(async (tx) => {
          // A statement first, so the transaction is open on the database when the hook runs.
          await tx.execute(sql`select 1`);
          events.push('tx open');
          await hook();
          return fn(tx);
        }, config);
      } finally {
        events.push('tx end');
      }
    });
  }

  const lockDb = options.lockDb ?? (await createTestDb());
  if (options.lockDb === undefined) dbs.push(lockDb as ClosableDb);
  let dropLock: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    dropLock = resolve;
  });

  const config: IndexerConfig = {
    ...parseIndexerConfig({ DATABASE_URL: 'postgres://indexer@db.test/starkets' }),
    network,
  };
  const signals = new EventEmitter();
  signals.on('SIGTERM', () => events.push('signal'));
  signals.on('SIGINT', () => events.push('signal'));
  const exit = vi.fn();
  const ticking = tickingSleep();

  const run = runIndexer({
    config,
    db,
    lockSession: {
      db: lockDb,
      closed,
      close: async () => {
        events.push('lock close');
      },
    },
    createRpc: (o) => createRpc('http://rpc.test', { ...o, fetch, sleep: ticking.sleep }),
    fetchPinned: async () => {
      throw new Error('no network in tests');
    },
    resolveHost: async () => {
      throw new Error('no network in tests');
    },
    ...(options.runPointsEpochs === undefined ? {} : { runPointsEpochs: options.runPointsEpochs }),
    signals,
    exit,
    clock: () => options.clockMs ?? NOW_MS,
    sleep: ticking.sleep,
    log,
  });
  return {
    run,
    chain,
    db,
    signals,
    exit,
    events,
    lines,
    methods,
    dropLock,
    sleepsInFlight: ticking.inFlight,
  };
}

async function cursorOf(db: Db): Promise<number | undefined> {
  const [row] = await db.select({ cursor: indexerState.cursorBlock }).from(indexerState);
  return row?.cursor;
}

describe('runIndexer', () => {
  it('seeds the FeeRouter state and the pricing pools before the poller reads a range', async () => {
    const h = await start({ network: pooled });
    await vi.waitFor(async () => expect(await cursorOf(h.db)).toBe(h.chain.head));
    const [pool] = await h.db.select().from(pools).where(eq(pools.poolId, REF_ID));
    const [config] = await h.db.select().from(protocolConfig);
    h.signals.emit('SIGTERM');
    expect(await h.run).toBe(0);

    // Seeded at the cursor before the first range: the block below the deployment.
    expect(pool?.sqrtRatio).toBe(SQRT);
    expect(pool?.createdBlock).toBe(pooled.deploymentBlock - 1);
    // The FeeRouter is read where it exists: the deployment block.
    expect(config?.updatedBlock).toBe(pooled.deploymentBlock);
    const firstEvents = h.methods.indexOf('starknet_getEvents');
    const seedCall = h.methods.indexOf(`call:${selectorOf('get_pool_price')}`);
    const feeCall = h.methods.indexOf(`call:${selectorOf('treasury')}`);
    expect(firstEvents).toBeGreaterThan(-1);
    expect(seedCall).toBeGreaterThan(-1);
    expect(feeCall).toBeGreaterThan(-1);
    expect(seedCall).toBeLessThan(firstEvents);
    expect(feeCall).toBeLessThan(firstEvents);
    expect(h.lines).toContain(
      `Seeded 1 of the pools that price quotes, at block ${pooled.deploymentBlock - 1}.`,
    );
  });

  it('seeds nothing again on restart', async () => {
    const first = await start({ network: pooled, keepOpen: true });
    await vi.waitFor(async () => expect(await cursorOf(first.db)).toBe(first.chain.head));
    first.signals.emit('SIGTERM');
    expect(await first.run).toBe(0);

    const second = await start({ network: pooled, db: first.db });
    await vi.waitFor(() =>
      expect(second.lines.some((l) => l.startsWith('Indexing sepolia from block'))).toBe(true),
    );
    second.signals.emit('SIGTERM');
    expect(await second.run).toBe(0);
    expect(second.methods).not.toContain(`call:${selectorOf('get_pool_price')}`);
    expect(second.methods).not.toContain(`call:${selectorOf('treasury')}`);
    expect(second.lines.some((l) => l.startsWith('Seeded'))).toBe(false);
    expect(second.lines).toContain(`Indexing sepolia from block ${first.chain.head + 1}.`);
  });

  it('warns at startup about a calendar gap and a quote without a price', async () => {
    const h = await start({ network: pooled, poolSqrt: 0n, clockMs: Date.UTC(2027, 5, 1) });
    await vi.waitFor(() =>
      expect(h.lines.some((l) => l.startsWith('Indexing sepolia from block'))).toBe(true),
    );
    h.signals.emit('SIGTERM');
    await h.run;
    expect(h.lines).toContain(
      'warn: The NYSE holiday calendar does not cover 2028, so market hours there treat only weekends as closed; extend the holiday tables in @starkets/market.',
    );
    expect(h.lines).toContain(
      `warn: STRK has no USD price yet: its pool ${REF_ID} has no stored state or swap, so indexing halts at the first range that values STRK until that pool is initialised.`,
    );
  });

  it('lets the range transaction in flight commit on a signal, then closes the database, then the lock', async () => {
    let signalled = false;
    let emit: () => void = () => {};
    const h = await start({
      onTransaction: () => {
        if (signalled) return;
        signalled = true;
        emit();
      },
    });
    emit = () => h.signals.emit('SIGTERM');
    expect(await h.run).toBe(0);
    expect(h.exit).not.toHaveBeenCalled();
    expect(h.events).toEqual([
      'tx open',
      'signal',
      'tx end',
      'db close (sleeps in flight: 0)',
      'lock close',
    ]);
    expect(h.lines).toContain(
      'SIGTERM received; stopping after the current range (send it again to force).',
    );
    expect(h.lines.at(-1)).toBe('Indexer stopped.');
  });

  it('commits the range it was in, so the cursor stands at its end', async () => {
    let emit: () => void = () => {};
    let once = false;
    const h = await start({
      onTransaction: () => {
        if (once) return;
        once = true;
        emit();
      },
    });
    emit = () => h.signals.emit('SIGINT');
    let cursorAtClose: number | undefined;
    const close = h.db.close;
    h.db.close = async () => {
      cursorAtClose = await cursorOf(h.db);
      await close();
    };
    expect(await h.run).toBe(0);
    expect(cursorAtClose).toBe(h.chain.head);
  });

  it('exits 1 when a range fails with a cursor conflict as SIGTERM arrives', async () => {
    let emit: () => void = () => {};
    let once = false;
    const network = resolveNetwork(sepolia, {});
    const h = await start({
      network,
      onTransaction: () => {
        if (once) return;
        once = true;
        // The signal lands while the range is in flight, and the range then fails on its own.
        emit();
        throw new CursorConflictError(network, {
          block: network.deploymentBlock - 1,
          hash: null,
          stored: false,
        });
      },
    });
    emit = () => h.signals.emit('SIGTERM');
    expect(await h.run).toBe(1);
    expect(h.lines).toContain(
      `error: Indexing stopped on an error (Another writer advanced the sepolia indexer cursor from block ${network.deploymentBlock - 1}; this indexer stops.); exiting.`,
    );
    expect(h.lines).not.toContain('Indexer stopped.');
  });

  it('exits 1 when a range fails on its own as SIGTERM arrives', async () => {
    let emit: () => void = () => {};
    let once = false;
    const h = await start({
      onTransaction: () => {
        if (once) return;
        once = true;
        emit();
        throw new Error('disk full');
      },
    });
    emit = () => h.signals.emit('SIGTERM');
    expect(await h.run).toBe(1);
    expect(h.lines).toContain('error: Indexing stopped on an error (disk full); exiting.');
  });

  it('exits 0 when SIGTERM cuts short an RPC read, which rejects with the abort', async () => {
    let held = false;
    const h = await start({
      network: pooled,
      hold: {
        selector: selectorOf('get_pool_price'),
        onHeld: () => {
          held = true;
        },
      },
    });
    await vi.waitFor(() => expect(held).toBe(true));
    h.signals.emit('SIGTERM');
    expect(await h.run).toBe(0);
    expect(h.lines.at(-1)).toBe('Indexer stopped.');
  });

  it('exits at once with code 1 on a second signal', async () => {
    let release: () => void = () => {};
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let emit: () => void = () => {};
    const h = await start({
      onTransaction: async () => {
        emit();
        await blocked;
      },
    });
    emit = () => {
      h.signals.emit('SIGINT');
      h.signals.emit('SIGINT');
    };
    await vi.waitFor(() => expect(h.exit).toHaveBeenCalledWith(1));
    expect(h.lines).toContain('error: SIGINT received again; exiting now.');
    release();
    await h.run;
  });

  it('refuses to start while another indexer holds the lock, reading and writing nothing', async () => {
    const heldElsewhere = { execute: async () => [{ ok: false }] } as unknown as Db;
    const h = await start({ lockDb: heldElsewhere });
    expect(await h.run).toBe(1);
    expect(h.lines).toEqual([
      'error: Another Starkets indexer holds the writer lock on this database, so this one will not start; stop the other indexer first.',
    ]);
    expect(h.methods).toEqual([]);
    expect(h.events).toEqual(['db close (sleeps in flight: 0)', 'lock close']);
  });

  it('stops indexing and exits 1 when the lock connection drops', async () => {
    const h = await start();
    await vi.waitFor(async () => expect(await cursorOf(h.db)).toBe(h.chain.head));
    h.dropLock();
    expect(await h.run).toBe(1);
    expect(h.lines).toContain(
      'error: Writer lock lost (the lock connection closed); stopping indexing.',
    );
    expect(h.events).toEqual(['db close (sleeps in flight: 0)', 'lock close']);
  });

  it('stops indexing and exits 1 when the lock connection goes silent', async () => {
    let calls = 0;
    // Takes the lock, then never answers again: a half-open connection.
    const silent = {
      execute: () => {
        calls += 1;
        return calls === 1 ? Promise.resolve([{ ok: true }]) : new Promise(() => {});
      },
    } as unknown as Db;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const h = await start({ lockDb: silent });
      await vi.waitFor(() => expect(calls).toBe(2));
      await vi.advanceTimersByTimeAsync(WRITER_LOCK_CHECK_TIMEOUT_MS);
      vi.useRealTimers();
      expect(await h.run).toBe(1);
      expect(h.lines).toContain(
        'error: Writer lock lost (the lock connection failed: the lock check got no answer within 10 s); stopping indexing.',
      );
      expect(h.events).toEqual(['db close (sleeps in flight: 0)', 'lock close']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops at once when the lock is lost during startup seeding, before any range is read', async () => {
    let drop: () => void = () => {};
    const h = await start({
      network: pooled,
      hold: { selector: selectorOf('get_pool_price'), onHeld: () => drop() },
    });
    drop = h.dropLock;
    expect(await h.run).toBe(1);
    // The aborted seeding read is the lock loss itself, so no failure line of its own follows.
    expect(h.lines).toEqual([
      'Starkets indexer (sepolia) holds the writer lock.',
      'Seeded the FeeRouter state.',
      'error: Writer lock lost (the lock connection closed); stopping indexing.',
    ]);
    expect(h.methods).not.toContain('starknet_getEvents');
    expect(h.events).toEqual(['db close (sleeps in flight: 0)', 'lock close']);
  });

  it('keeps watching the lock until every task has stopped, and exits 1 if it goes meanwhile', async () => {
    let finish: () => void = () => {};
    let running = false;
    const h = await start({
      // A Points run that outlives the abort, as an epoch transaction in flight does.
      runPointsEpochs: () =>
        new Promise<number>((resolve) => {
          running = true;
          finish = () => resolve(0);
        }),
    });
    await vi.waitFor(() => expect(running).toBe(true));
    await vi.waitFor(async () => expect(await cursorOf(h.db)).toBe(h.chain.head));
    h.signals.emit('SIGTERM');
    // The poller stops; the Points run is still in flight when the lock goes.
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    h.dropLock();
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    finish();
    expect(await h.run).toBe(1);
    expect(h.lines).toContain(
      'error: Writer lock lost (the lock connection closed); stopping indexing.',
    );
    expect(h.lines).not.toContain('Indexer stopped.');
  });

  it('waits for the range transaction in flight before closing, also when the lock is lost', async () => {
    let drop: () => void = () => {};
    let once = false;
    const h = await start({
      onTransaction: async () => {
        if (once) return;
        once = true;
        drop();
        // Long enough for the loss to be handled while this transaction is still open.
        for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
      },
    });
    drop = h.dropLock;
    expect(await h.run).toBe(1);
    expect(h.events).toEqual(['tx open', 'tx end', 'db close (sleeps in flight: 0)', 'lock close']);
  });

  it('exits 1 when the poller fails', async () => {
    const h = await start();
    await vi.waitFor(async () => expect(await cursorOf(h.db)).toBe(h.chain.head));
    h.chain.fail({ rpcError: { code: -32602, message: 'Invalid params' } }, 1000);
    expect(await h.run).toBe(1);
    expect(h.lines.at(-1)).toMatch(
      /^error: Indexing stopped on an error \(.*Invalid params\); exiting\.$/,
    );
  });
});

describe('installCrashHandlers', () => {
  it('logs one sanitized line and exits 1 on an unhandled rejection or exception', () => {
    const source = new EventEmitter();
    const lines: string[] = [];
    const exit = vi.fn();
    installCrashHandlers(source, (line) => lines.push(line), exit);

    source.emit('unhandledRejection', new Error('boom at https://rpc.example.com/v2/hunter2'));
    source.emit('uncaughtException', new Error('bad\nstack line'));
    expect(lines).toEqual([
      'Unhandled rejection (boom at https://rpc.example.com/***); exiting.',
      'Uncaught exception (bad stack line); exiting.',
    ]);
    expect(exit.mock.calls).toEqual([[1], [1]]);
  });
});
