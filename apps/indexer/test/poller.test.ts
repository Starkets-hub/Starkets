import type { PGlite } from '@electric-sql/pglite';
import { loadNetwork } from '@starkets/chain';
import { type ClosableDb, queryRows } from '@starkets/db';
import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CursorConflictError } from '../src/cursor.ts';
import {
  type BlockRange,
  createPoller,
  NOTIFY_CHANNEL,
  NOTIFY_SAFE_BYTES,
  notifyPayload,
  type PollerOptions,
  runPoller,
  SENDER_KINDS,
} from '../src/poller.ts';
import { createRpc, RpcError } from '../src/rpc.ts';
import {
  ekuboSwapEvent,
  FakeChain,
  felt,
  fixtureTx,
  SMOKE_TOKEN,
  tokenLaunchedEvent,
  transferEvent,
} from './fake-rpc.ts';
import {
  account,
  expectedEvents,
  type HandledRecord,
  InjectedFailure,
  indexToHead,
  RecordingHandler,
  setupDb,
  snapshot,
} from './harness.ts';

const network = loadNetwork('sepolia', {});
const D = network.deploymentBlock;
const RPC_URL = 'http://rpc.test';
const NOW = 1_800_000_000;

const dbs: ClosableDb[] = [];
afterEach(async () => {
  await Promise.all(dbs.splice(0).map((db) => db.close()));
});

async function freshDb(): Promise<ClosableDb> {
  const db = await setupDb();
  dbs.push(db);
  return db;
}

function rpcFor(chain: FakeChain) {
  return createRpc(RPC_URL, { fetch: chain.fetch, sleep: async () => {}, random: () => 0.5 });
}

function pollerFor(
  db: ClosableDb,
  chain: FakeChain,
  handler: RecordingHandler,
  opts: Partial<PollerOptions> = {},
) {
  return createPoller({
    rpc: rpcFor(chain),
    db,
    network,
    handlers: [handler],
    maxRange: 4,
    now: () => NOW,
    ...opts,
  });
}

/**
 * The Sepolia smoke launch and its trades on a chain starting below the deployment block.
 * With `maxRange` 4 it indexes in exactly three ranges: [D, D+3], [D+4, D+7], [D+8, D+11].
 */
function smokeChain(): FakeChain {
  const chain = new FakeChain(D - 1);
  chain.addBlock();
  chain.addBlock(fixtureTx('launch'), {
    events: [transferEvent(SMOKE_TOKEN, account(1), account(2), 5n)],
  });
  chain.addBlock();
  chain.addBlock({ events: [transferEvent(SMOKE_TOKEN, account(2), account(3), 1n)] });
  chain.addBlock(fixtureTx('buy'));
  chain.addBlock(fixtureTx('sell'));
  chain.addBlock();
  chain.addBlock(fixtureTx('collect'));
  chain.addBlock();
  chain.addBlock(fixtureTx('claim'));
  chain.addEmptyBlocks(2);
  return chain;
}

describe('poller', () => {
  it('indexes 3 ranges, handling every event exactly once and in chain order', async () => {
    const chain = smokeChain();
    const db = await freshDb();
    const handler = new RecordingHandler(network);

    const results = await indexToHead(pollerFor(db, chain, handler, { chunkSize: 2 }));

    expect(results).toEqual([
      { kind: 'range', from: D, to: D + 3, events: 14 },
      { kind: 'range', from: D + 4, to: D + 7, events: 16 },
      { kind: 'range', from: D + 8, to: D + 11, events: 2 },
      { kind: 'idle', head: D + 11 },
    ]);
    expect(handler.log).toEqual(expectedEvents(chain, network, [SMOKE_TOKEN]));
    const [state] = await queryRows(
      db,
      sql`select cursor_block, cursor_hash, head_block, updated_at from indexer_state`,
    );
    expect(state).toEqual({
      cursor_block: D + 11,
      cursor_hash: chain.block(D + 11).hash,
      head_block: D + 11,
      updated_at: NOW,
    });
  });

  it('hands handlers the block, transaction and position of each event', async () => {
    const chain = smokeChain();
    const db = await freshDb();
    await indexToHead(pollerFor(db, chain, new RecordingHandler(network)));

    const rows = await queryRows<{ block_hash: string; ts: number; tx_hash: string }>(
      db,
      sql`select distinct block_number, block_hash, ts, tx_hash from handled_events
        where block_number = ${D + 4}`,
    );
    const block = chain.block(D + 4);
    expect(rows).toEqual([
      {
        block_number: D + 4,
        block_hash: block.hash,
        ts: block.timestamp,
        tx_hash: block.txs[0]?.hash,
      },
    ]);
  });

  it('merges one stream per address batch into chain order', async () => {
    const chain = smokeChain();
    const db = await freshDb();
    const handler = new RecordingHandler(network);

    await indexToHead(pollerFor(db, chain, handler, { maxAddressesPerFilter: 1 }));

    expect(handler.log).toEqual(expectedEvents(chain, network, [SMOKE_TOKEN]));
    for (const f of chain.eventFilters) expect(f.address).toHaveLength(1);
  });

  it('leaves no trace of a range that fails mid-way, and a restart completes it exactly', async () => {
    const chain = new FakeChain(D - 1);
    chain.addBlock();
    chain.addBlock(fixtureTx('launch'));
    chain.addEmptyBlocks(3);
    chain.addBlock(fixtureTx('buy')); // the only events in range [D+4, D+7]
    chain.addEmptyBlocks(2);
    chain.addBlock(fixtureTx('sell'));
    chain.addBlock(fixtureTx('collect'));
    chain.addBlock(fixtureTx('claim'));
    const inRange2 = expectedEvents(chain, network, [SMOKE_TOKEN]).filter(
      (e) => e.blockNumber >= D + 4 && e.blockNumber <= D + 7,
    );
    expect(inRange2).toHaveLength(5);

    const db = await freshDb();
    expect((await pollerFor(db, chain, new RecordingHandler(network)).step()).kind).toBe('range');
    const afterRange1 = await snapshot(db);

    const failing = new RecordingHandler(network, { failAfter: 2 });
    await expect(pollerFor(db, chain, failing).step()).rejects.toBeInstanceOf(InjectedFailure);
    expect(failing.log).toHaveLength(2);
    expect(await snapshot(db)).toEqual(afterRange1);

    const restarted = new RecordingHandler(network);
    await indexToHead(pollerFor(db, chain, restarted));
    expect(restarted.log.slice(0, 5)).toEqual(inRange2);

    const clean = await freshDb();
    await indexToHead(pollerFor(clean, chain, new RecordingHandler(network)));
    expect(await snapshot(db)).toEqual(await snapshot(clean));
  });

  it('backs off on HTTP 429 with growing delays and still indexes everything', async () => {
    const chain = smokeChain();
    chain.fail({ status: 429 }, 2);
    const delays: number[] = [];
    const rpc = createRpc(RPC_URL, {
      fetch: chain.fetch,
      random: () => 0.5,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });
    const db = await freshDb();
    const handler = new RecordingHandler(network);

    await indexToHead(
      createPoller({ rpc, db, network, handlers: [handler], maxRange: 4, now: () => NOW }),
    );

    expect(delays).toHaveLength(2);
    expect(delays[0]).toBeGreaterThan(0);
    expect(delays[1]).toBeGreaterThan(delays[0] as number);
    expect(handler.log).toEqual(expectedEvents(chain, network, [SMOKE_TOKEN]));
  });

  it("handles a launched token's Transfer events from its launch range onwards", async () => {
    const chain = new FakeChain(D - 1);
    chain.addBlock();
    // The launch receipt mints the token (event 0) before TokenLaunched (event 19).
    chain.addBlock(fixtureTx('launch'), {
      events: [transferEvent(SMOKE_TOKEN, account(1), account(2), 5n)],
    });
    chain.addBlock({ events: [transferEvent(SMOKE_TOKEN, account(2), account(3), 1n)] });
    chain.addBlock();
    const db = await freshDb();
    const handler = new RecordingHandler(network);

    await indexToHead(pollerFor(db, chain, handler, { maxRange: 2 }));

    const transfers = handler.log.filter((e) => e.kind === 'Transfer');
    expect(transfers.map((e) => [e.blockNumber, e.txIndex, e.eventIndex])).toEqual([
      [D + 1, 0, 0],
      [D + 1, 0, 2],
      [D + 1, 0, 7],
      [D + 1, 0, 8],
      [D + 1, 0, 9],
      [D + 1, 0, 13],
      [D + 1, 0, 17],
      [D + 1, 0, 18],
      [D + 1, 1, 0],
      [D + 2, 0, 0],
    ]);
    expect(handler.log).toEqual(expectedEvents(chain, network, [SMOKE_TOKEN]));
    // The launch range was re-fetched for the new token alone, from the launch block.
    expect(chain.eventFilters).toContainEqual(
      expect.objectContaining({
        from_block: { block_number: D + 1 },
        to_block: { block_number: D + 1 },
        address: [SMOKE_TOKEN],
      }),
    );
  });

  it('restores followed tokens from the database after a restart', async () => {
    const chain = new FakeChain(D - 1);
    chain.addBlock(fixtureTx('launch'));
    const db = await freshDb();
    await indexToHead(pollerFor(db, chain, new RecordingHandler(network)));

    chain.addBlock({ events: [transferEvent(SMOKE_TOKEN, account(4), account(5), 9n)] });
    const restarted = new RecordingHandler(network);
    await indexToHead(pollerFor(db, chain, restarted));

    expect(restarted.log).toEqual([
      { blockNumber: D + 1, txIndex: 0, eventIndex: 0, kind: 'Transfer', trader: null },
    ]);
  });

  it('resolves the trader once per transaction with a swap, and only for swaps', async () => {
    expect([...SENDER_KINDS]).toEqual(['EkuboSwapped']);
    const token = felt(0x70c3);
    const quote = network.quotes[0]?.address as string;
    const chain = new FakeChain(D - 1);
    chain.addBlock({
      sender: account(3),
      events: [tokenLaunchedEvent(network, token, account(3))],
    });
    chain.addBlock(
      { sender: account(1), events: [ekuboSwapEvent(network, token, quote)] },
      {
        sender: account(2),
        events: [ekuboSwapEvent(network, token, quote), ekuboSwapEvent(network, token, quote)],
      },
      { sender: null, events: [ekuboSwapEvent(network, token, quote)] },
    );
    const db = await freshDb();
    const handler = new RecordingHandler(network);

    await indexToHead(pollerFor(db, chain, handler));

    expect(handler.log.map((e) => [e.kind, e.trader])).toEqual([
      ['TokenLaunched', null],
      ['EkuboSwapped', account(1)],
      ['EkuboSwapped', account(2)],
      ['EkuboSwapped', account(2)],
      ['EkuboSwapped', null],
    ]);
    expect(chain.calls.get('starknet_getTransactionByHash')).toBe(3);
  });

  it('looks up no trader for a swap in a pool of a token it does not follow', async () => {
    const quote = network.quotes[0]?.address as string;
    const chain = new FakeChain(D - 1);
    chain.addBlock({ sender: account(4), events: [ekuboSwapEvent(network, felt(0x1234), quote)] });
    const db = await freshDb();
    const handler = new RecordingHandler(network);

    await indexToHead(pollerFor(db, chain, handler));

    expect(handler.log.map((e) => [e.kind, e.trader])).toEqual([['EkuboSwapped', null]]);
    expect(chain.calls.get('starknet_getTransactionByHash')).toBeUndefined();
  });

  it('handles an event once when the launch re-read overlaps a followed address', async () => {
    const chain = new FakeChain(D - 1);
    chain.addBlock(fixtureTx('launch'));
    const db = await freshDb();
    // A handler that already follows the token makes the re-read return the same events.
    const handler = new RecordingHandler(network, { extra: [SMOKE_TOKEN] });

    await indexToHead(pollerFor(db, chain, handler));

    expect(handler.log).toEqual(expectedEvents(chain, network, [SMOKE_TOKEN]));
  });

  it('stops promptly when aborted during a retry backoff inside a step', async () => {
    const chain = smokeChain();
    chain.fail({ status: 503 }, 1_000);
    const controller = new AbortController();
    const rpc = createRpc(RPC_URL, {
      fetch: chain.fetch,
      signal: controller.signal,
      maxBackoffMs: 60_000,
    });
    const db = await freshDb();
    const handler = new RecordingHandler(network);
    setTimeout(() => controller.abort(), 50);
    const started = Date.now();

    await runPoller({ rpc, db, network, handlers: [handler], signal: controller.signal });

    expect(Date.now() - started).toBeLessThan(5_000);
    expect(handler.log).toEqual([]);
    expect((await snapshot(db)).state).toEqual([]);
  });

  it('records head and update time on idle polls, before and after the first range', async () => {
    const chain = new FakeChain(D - 1);
    const db = await freshDb();
    let now = 1_000;
    const poller = pollerFor(db, chain, new RecordingHandler(network), { now: () => now });
    const state = () =>
      queryRows(
        db,
        sql`select cursor_block, cursor_hash, head_block, updated_at from indexer_state`,
      );

    expect(await poller.step()).toEqual({ kind: 'idle', head: D - 1 });
    expect(await state()).toEqual([
      { cursor_block: D - 1, cursor_hash: null, head_block: D - 1, updated_at: 1_000 },
    ]);

    chain.addBlock();
    now = 2_000;
    expect((await poller.step()).kind).toBe('range');
    now = 3_000;
    expect(await poller.step()).toEqual({ kind: 'idle', head: D });
    expect(await state()).toEqual([
      { cursor_block: D, cursor_hash: chain.block(D).hash, head_block: D, updated_at: 3_000 },
    ]);
  });

  it('waits without committing while the node serving events lags the reported head', async () => {
    const chain = smokeChain();
    chain.reportHeadAhead(2);
    const db = await freshDb();
    const handler = new RecordingHandler(network);
    const poller = pollerFor(db, chain, handler, { maxRange: 100 });

    expect(await poller.step()).toEqual({ kind: 'behind', head: D + 13 });
    expect(handler.log).toEqual([]);
    expect((await snapshot(db)).state).toEqual([]);

    chain.reportHeadAhead(0);
    await indexToHead(poller);
    expect(handler.log).toEqual(expectedEvents(chain, network, [SMOKE_TOKEN]));
  });

  it('fails loudly on a JSON-RPC error instead of skipping the range', async () => {
    const chain = smokeChain();
    const db = await freshDb();
    const poller = pollerFor(db, chain, new RecordingHandler(network), { chunkSize: 5_000 });

    await expect(poller.step()).rejects.toMatchObject({ name: 'RpcError', code: 31 });
    await expect(poller.step()).rejects.toBeInstanceOf(RpcError);
    expect((await snapshot(db)).handled).toEqual([]);
  });

  it('notifies listeners of each committed range and the tokens it touched', async () => {
    const chain = smokeChain();
    const db = await freshDb();
    const client = (db as unknown as { $client: PGlite }).$client;
    const payloads: unknown[] = [];
    await client.listen(NOTIFY_CHANNEL, (p) => payloads.push(JSON.parse(p)));

    await indexToHead(pollerFor(db, chain, new RecordingHandler(network)));

    await vi.waitFor(() => expect(payloads).toHaveLength(3));
    expect(payloads).toEqual([
      { block: D + 3, tokens: [SMOKE_TOKEN] },
      { block: D + 7, tokens: [SMOKE_TOKEN] },
      { block: D + 11, tokens: [SMOKE_TOKEN] },
    ]);
  });

  it('runs until its signal aborts, sleeping between idle polls', async () => {
    const chain = smokeChain();
    const db = await freshDb();
    const handler = new RecordingHandler(network);
    const controller = new AbortController();
    const sleeps: number[] = [];

    await runPoller({
      rpc: rpcFor(chain),
      db,
      network,
      handlers: [handler],
      maxRange: 4,
      pollMs: 250,
      signal: controller.signal,
      sleep: async (ms) => {
        sleeps.push(ms);
        controller.abort();
      },
    });

    expect(sleeps).toEqual([250]);
    expect(handler.log).toEqual(expectedEvents(chain, network, [SMOKE_TOKEN]));
  });

  it('reports every step it completes to onStep, before pausing', async () => {
    const chain = smokeChain();
    const db = await freshDb();
    const controller = new AbortController();
    const seen: string[] = [];

    await runPoller({
      rpc: rpcFor(chain),
      db,
      network,
      handlers: [new RecordingHandler(network)],
      maxRange: 4,
      signal: controller.signal,
      onStep: (r) => seen.push(r.kind),
      sleep: async () => {
        seen.push('sleep');
        controller.abort();
      },
    });

    expect(seen).toEqual(['range', 'range', 'range', 'idle', 'sleep']);
  });
});

describe('prepare', () => {
  it('runs outside the transaction, with the range and its events, before the range end is re-read', async () => {
    const chain = smokeChain();
    const db = await freshDb();
    let inTransaction = false;
    const transaction = db.transaction.bind(db);
    vi.spyOn(db, 'transaction').mockImplementation(async (fn, config) => {
      inTransaction = true;
      try {
        return await transaction(fn, config);
      } finally {
        inTransaction = false;
      }
    });
    const headerReads = () => chain.calls.get('starknet_getBlockWithTxHashes') ?? 0;
    const prepared: {
      range: BlockRange;
      events: HandledRecord[];
      inTransaction: boolean;
      headerReads: number;
    }[] = [];
    const handler = new RecordingHandler(network, {
      onPrepare: (events, _rpc, range) => {
        prepared.push({
          range,
          events: events.map(({ ev, meta }) => ({
            blockNumber: meta.blockNumber,
            txIndex: meta.txIndex,
            eventIndex: meta.eventIndex,
            kind: ev.kind,
            trader: meta.trader,
          })),
          inTransaction,
          headerReads: headerReads(),
        });
      },
    });

    expect(await pollerFor(db, chain, handler).step()).toMatchObject({ kind: 'range' });

    expect(prepared).toHaveLength(1);
    const [p] = prepared as [(typeof prepared)[0]];
    expect(p.inTransaction).toBe(false);
    expect(p.range).toEqual({ from: D, to: D + 3 });
    // Exactly one header read follows prepare: the re-read of the range end.
    expect(headerReads() - p.headerReads).toBe(1);
    // prepare sees every event the handlers then handle, with the same metadata.
    expect(p.events).toEqual(handler.log);
    expect(p.events.some((e) => e.kind === 'EkuboSwapped' && e.trader !== null)).toBe(true);
  });
});

describe('notifyPayload', () => {
  it('lists the touched tokens', () => {
    expect(JSON.parse(notifyPayload(42, [felt(2), felt(1)]))).toEqual({
      block: 42,
      tokens: [felt(1), felt(2)],
    });
  });

  it('falls back to "many, refetch" rather than exceed the safe NOTIFY size', () => {
    const many = Array.from({ length: 200 }, (_, i) => felt(i + 1));
    const payload = notifyPayload(42, many);
    expect(JSON.parse(payload)).toEqual({ block: 42, tokens: null });

    const fits = Math.floor(NOTIFY_SAFE_BYTES / (felt(1).length + 3)) - 1;
    const largest = notifyPayload(42, many.slice(0, fits));
    expect(JSON.parse(largest).tokens).toHaveLength(fits);
    expect(Buffer.byteLength(largest)).toBeLessThanOrEqual(NOTIFY_SAFE_BYTES);
  });
});

describe('cursor compare-and-set', () => {
  /**
   * `db` for a rival poller whose every transaction first lets `other` take one full step:
   * the rival has read the cursor and the chain, and another writer commits before it does.
   */
  function racedBy(db: ClosableDb, other: () => Promise<unknown>): ClosableDb {
    return new Proxy(db, {
      get(target, key, receiver) {
        if (key !== 'transaction') return Reflect.get(target, key, receiver);
        const transaction: ClosableDb['transaction'] = async (fn, config) => {
          await other();
          return target.transaction(fn, config);
        };
        return transaction;
      },
    });
  }

  async function singleWriter(chain: FakeChain) {
    const db = await freshDb();
    await indexToHead(pollerFor(db, chain, new RecordingHandler(network)));
    return snapshot(db);
  }

  it.each([
    ['the first range, where the cursor row is inserted', 0],
    ['a later range, where the cursor row is updated', 1],
  ])('lets one of two writers commit %s; the other stops', async (_, before) => {
    const chain = smokeChain();
    const db = await freshDb();
    const a = pollerFor(db, chain, new RecordingHandler(network));
    for (let i = 0; i < before; i++) await a.step();
    const rivalHandler = new RecordingHandler(network);
    const rival = pollerFor(
      racedBy(db, () => a.step()),
      chain,
      rivalHandler,
    );

    const attempt = rival.step();
    await expect(attempt).rejects.toBeInstanceOf(CursorConflictError);
    await expect(attempt).rejects.toThrow(
      /^Another writer advanced the sepolia indexer cursor from block \d+; this indexer stops\.$/,
    );
    expect(rivalHandler.log).toEqual([]);

    await indexToHead(a);
    expect(await snapshot(db)).toEqual(await singleWriter(chain));
  });

  it('lets one of two writers roll back a reorg; the other stops', async () => {
    const chain = smokeChain();
    const db = await freshDb();
    const a = pollerFor(db, chain, new RecordingHandler(network));
    await indexToHead(a);
    chain.fork(D + 5);
    chain.addEmptyBlocks(8);
    const rivalHandler = new RecordingHandler(network);
    const rival = pollerFor(
      racedBy(db, () => a.step()),
      chain,
      rivalHandler,
    );

    await expect(rival.step()).rejects.toBeInstanceOf(CursorConflictError);
    expect(rivalHandler.rebuilds).toEqual([]);

    await indexToHead(a);
    expect(await snapshot(db)).toEqual(await singleWriter(chain));
  });
});
