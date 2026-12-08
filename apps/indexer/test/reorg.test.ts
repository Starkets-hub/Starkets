import { loadNetwork } from '@starkets/chain';
import { type ClosableDb, queryRows } from '@starkets/db';
import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { createPoller } from '../src/poller.ts';
import { REORG_WINDOW, ReorgTooDeepError } from '../src/reorg.ts';
import { createRpc } from '../src/rpc.ts';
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
  InjectedFailure,
  indexToHead,
  RecordingHandler,
  setupDb,
  snapshot,
} from './harness.ts';

const network = loadNetwork('sepolia', {});
const D = network.deploymentBlock;
const ORPHAN_TOKEN = felt(0x0bad70c3);

const dbs: ClosableDb[] = [];
afterEach(async () => {
  await Promise.all(dbs.splice(0).map((db) => db.close()));
});

async function freshDb(): Promise<ClosableDb> {
  const db = await setupDb();
  dbs.push(db);
  return db;
}

function pollerFor(db: ClosableDb, chain: FakeChain, handler: RecordingHandler) {
  const rpc = createRpc('http://rpc.test', {
    fetch: chain.fetch,
    sleep: async () => {},
    random: () => 0.5,
  });
  return createPoller({ rpc, db, network, handlers: [handler], maxRange: 4, now: () => 1 });
}

/** Indexes `chain` from scratch into a new database and returns the result. */
async function freshIndex(chain: FakeChain) {
  const db = await freshDb();
  await indexToHead(pollerFor(db, chain, new RecordingHandler(network)));
  return snapshot(db);
}

/**
 * Head N = D+7. Blocks above N-3 hold a second launch (of ORPHAN_TOKEN, with its transfer),
 * a sell and a fee collection, all of which a fork at N-3 orphans.
 */
function chainWithOrphanableTail(): FakeChain {
  const chain = new FakeChain(D - 1);
  chain.addBlock();
  chain.addBlock(fixtureTx('launch'));
  chain.addBlock({ events: [transferEvent(SMOKE_TOKEN, account(1), account(2), 3n)] });
  chain.addBlock(fixtureTx('buy'));
  chain.addBlock();
  chain.addBlock({
    sender: account(9),
    events: [
      transferEvent(ORPHAN_TOKEN, felt(0), account(9), 10n ** 27n),
      tokenLaunchedEvent(network, ORPHAN_TOKEN, account(9)),
    ],
  });
  chain.addBlock(fixtureTx('sell'), {
    events: [transferEvent(ORPHAN_TOKEN, account(9), account(8), 1n)],
  });
  chain.addBlock(fixtureTx('collect'));
  return chain;
}

describe('reorg rollback', () => {
  it('after a fork at N-3, the tables equal a fresh index of the new chain', async () => {
    const chain = chainWithOrphanableTail();
    const n = chain.head;
    const db = await freshDb();
    const handler = new RecordingHandler(network);
    const poller = pollerFor(db, chain, handler);
    await indexToHead(poller);
    expect((await snapshot(db)).tokens).toHaveLength(2);

    chain.fork(n - 3);
    chain.addBlock(fixtureTx('claim'));
    chain.addBlock({ events: [transferEvent(SMOKE_TOKEN, account(2), account(7), 2n)] });
    chain.addBlock({
      sender: account(6),
      events: [ekuboSwapEvent(network, SMOKE_TOKEN, network.quotes[0]?.address as string)],
    });
    // A transfer by the orphaned token must no longer be fetched or decoded.
    chain.addBlock({ events: [transferEvent(ORPHAN_TOKEN, account(8), account(9), 1n)] });

    expect(await poller.step()).toEqual({ kind: 'reorg', fork: n - 3 });
    expect(handler.rebuilds).toEqual([n - 3]);
    await indexToHead(poller);

    const after = await snapshot(db);
    expect(after).toEqual(await freshIndex(chain));
    expect(after.tokens).toEqual([{ address: SMOKE_TOKEN, launch_block: D + 1 }]);
  });

  it('waits while the new chain is shorter than the cursor, then rolls back', async () => {
    const chain = chainWithOrphanableTail();
    const n = chain.head;
    const db = await freshDb();
    const poller = pollerFor(db, chain, new RecordingHandler(network));
    await indexToHead(poller);
    const before = await snapshot(db);

    chain.fork(n - 3);
    chain.addBlock(fixtureTx('claim'));
    // Indistinguishable from a lagging node until the chain passes the cursor again.
    expect(await poller.step()).toEqual({ kind: 'behind', head: n - 2 });
    expect(await snapshot(db)).toEqual(before);

    chain.addEmptyBlocks(3);
    expect(await poller.step()).toEqual({ kind: 'reorg', fork: n - 3 });
    await indexToHead(poller);
    expect(await snapshot(db)).toEqual(await freshIndex(chain));
  });

  it('commits nothing when the chain forks between reading events and headers', async () => {
    const chain = new FakeChain(D - 1);
    chain.addBlock(fixtureTx('launch'));
    const db = await freshDb();
    const poller = pollerFor(db, chain, new RecordingHandler(network));
    await indexToHead(poller);
    const base = chain.head;
    // The old chain has no events above `base`, so no event hash can reveal the fork.
    chain.addEmptyBlocks(4);
    chain.afterNext('starknet_getEvents', () => {
      chain.fork(base + 1);
      chain.addBlock({ events: [transferEvent(SMOKE_TOKEN, account(1), account(2), 4n)] });
      chain.addBlock({ events: [transferEvent(SMOKE_TOKEN, account(2), account(3), 1n)] });
      chain.addBlock();
    });

    expect(await poller.step()).toEqual({ kind: 'behind', head: base + 4 });
    // The head moves on, so a missed fork would surface as a too-shallow walk-back.
    chain.addBlock();
    await indexToHead(poller);

    expect(await snapshot(db)).toEqual(await freshIndex(chain));
  });

  it('commits nothing when the chain forks while handlers prepare', async () => {
    const chain = new FakeChain(D - 1);
    chain.addBlock(fixtureTx('launch'));
    let forkArmed = false;
    const handler = new RecordingHandler(network, {
      onPrepare: () => {
        if (!forkArmed) return;
        forkArmed = false;
        chain.fork(base + 1);
        chain.addBlock({ events: [transferEvent(SMOKE_TOKEN, account(1), account(2), 4n)] });
        chain.addBlock();
        chain.addBlock();
      },
    });
    const db = await freshDb();
    const poller = pollerFor(db, chain, handler);
    await indexToHead(poller);
    const base = chain.head;
    chain.addBlock({ events: [transferEvent(SMOKE_TOKEN, account(2), account(3), 1n)] });
    chain.addEmptyBlocks(3);
    forkArmed = true;

    expect(await poller.step()).toEqual({ kind: 'behind', head: base + 4 });
    chain.addBlock();
    await indexToHead(poller);

    expect(await snapshot(db)).toEqual(await freshIndex(chain));
  });

  it('leaves every row and the cursor untouched when a rebuild fails', async () => {
    const chain = chainWithOrphanableTail();
    const n = chain.head;
    const db = await freshDb();
    await indexToHead(pollerFor(db, chain, new RecordingHandler(network)));
    const blockRows = () => queryRows(db, sql`select number, hash from blocks order by number`);
    const before = { ...(await snapshot(db)), blocks: await blockRows() };

    chain.fork(n - 3);
    chain.addEmptyBlocks(4);
    const failing = new RecordingHandler(network, { failRebuild: true });
    await expect(pollerFor(db, chain, failing).step()).rejects.toBeInstanceOf(InjectedFailure);

    expect(failing.rebuilds).toEqual([n - 3]);
    expect({ ...(await snapshot(db)), blocks: await blockRows() }).toEqual(before);
  });

  it(`fails loudly, changing nothing, when no stored block within ${REORG_WINDOW} matches`, async () => {
    const chain = new FakeChain(D - 1);
    chain.addBlock(fixtureTx('launch'));
    chain.addEmptyBlocks(98);
    chain.addBlock(fixtureTx('buy'));
    const cursor = chain.head;
    const db = await freshDb();
    const handler = new RecordingHandler(network);
    const poller = pollerFor(db, chain, handler);
    await indexToHead(poller);
    const before = await snapshot(db);

    chain.fork(cursor - REORG_WINDOW - 6);
    chain.addEmptyBlocks(REORG_WINDOW + 8);

    const err = await poller.step().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ReorgTooDeepError);
    expect(err).toMatchObject({ cursor, window: REORG_WINDOW });
    expect(handler.rebuilds).toEqual([]);
    expect(await snapshot(db)).toEqual(before);
  });
});
