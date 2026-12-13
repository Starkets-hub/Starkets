/**
 * Pool-priced quotes on the handler side: every swap is valued from the latest reference swap at
 * or before it in chain order, whatever the range cuts, restarts, retries and reorgs.
 */
import {
  mulDiv,
  NETWORK_CONFIGS,
  type Network,
  type PoolKey,
  type QuoteConfig,
  RAY,
  resolveNetwork,
} from '@starkets/chain';
import {
  balances,
  type ClosableDb,
  createTestDb,
  indexerState,
  pools,
  swaps,
  ZERO_FELT,
} from '@starkets/db';
import { holders } from '@starkets/db/queries';
import { poolQuotes, poolQuoteUsdRay } from '@starkets/market';
import { asc, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { createHandlers } from '../src/handlers/index.ts';
import { createPoller, type Handler } from '../src/poller.ts';
import { PoolPriceBook } from '../src/pool-price-book.ts';
import { createQuoteUsd, UnpricedQuoteError } from '../src/prices.ts';
import { seedPricingPools } from '../src/reference-pools.ts';
import { createRpc } from '../src/rpc.ts';
import { ekuboSwapped, i129, poolInitialized, tokenLaunched, u256 } from './events.ts';
import { FakeChain, felt, type TxInput, transferEvent } from './fake-rpc.ts';
import { indexToHead } from './harness.ts';
import { LaunchViews, poolFee } from './launches.ts';
import { DEPLOYER, SMOKE_LAUNCH, STRK } from './smoke.ts';
import { dumpTables } from './tables.ts';

const sepolia = NETWORK_CONFIGS.sepolia;
const USDC = '0x0512feac6339ff7889822cb5aa2a86c848e9d392bb0e3e237c008674feed8343';
const Q128 = 2n ** 128n;

// STRK sorts below USDC, so STRK is token0 of its reference pool.
const REF_KEY: PoolKey = {
  token0: STRK,
  token1: USDC,
  fee: 170141183460469235273462165868118016n,
  tickSpacing: 1000n,
  extension: ZERO_FELT,
};
/** Sepolia with STRK priced from a STRK/USDC reference pool. */
const network: Network = resolveNetwork(
  {
    ...sepolia,
    quotes: sepolia.quotes.map(
      (q): QuoteConfig =>
        q.symbol === 'STRK' ? { ...q, usd: { source: 'pool', poolKey: REF_KEY } } : q,
    ),
  },
  {},
);
const [strkPool] = poolQuotes(network);
if (strkPool === undefined) throw new Error('STRK is not pool-priced');
const strkUsd = (sqrt: bigint) => poolQuoteUsdRay(strkPool, sqrt);

// $0.0625 and $0.04 per STRK.
const S1 = Q128 / 4_000_000n;
const S2 = Q128 / 5_000_000n;

const MEME = `0x01${'ab'.repeat(31)}`;
const LAUNCH = { ...SMOKE_LAUNCH, token: MEME, memeIsToken0: true, positionId: 9n, devBuyOut: 0n };
const LAUNCH_KEY: PoolKey = {
  token0: MEME,
  token1: STRK,
  fee: poolFee(LAUNCH.taxBps),
  tickSpacing: 1000n,
  extension: ZERO_FELT,
};

const refSwap = (sqrt: bigint): TxInput => ({
  sender: null,
  events: [
    ekuboSwapped(network, REF_KEY, {
      delta0: 10n ** 18n,
      delta1: -(10n ** 4n),
      sqrtRatioAfter: sqrt,
      tickAfter: -30_000_000n,
      liquidityAfter: 10n ** 20n,
    }),
  ],
});
// One whole meme costs a quarter STRK after every launch swap.
const launchSwap = (memeOut: bigint): TxInput => ({
  events: [
    ekuboSwapped(network, LAUNCH_KEY, {
      delta0: -memeOut,
      delta1: memeOut / 4n,
      sqrtRatioAfter: Q128 / 2n,
      tickAfter: -1_386_295n,
      liquidityAfter: 10n ** 24n,
    }),
  ],
});

/** Reference swap S1, then the launch. */
function launchChain(): FakeChain {
  const chain = new FakeChain(network.deploymentBlock - 1);
  new LaunchViews(chain, network).add({
    spec: LAUNCH,
    name: 'Meme',
    symbol: 'MEME',
    metadataUri: '',
    payoutWallet: DEPLOYER,
    poolKey: LAUNCH_KEY,
    bounds: { lower: 0n, upper: 88722000n },
  });
  chain.addBlock(refSwap(S1));
  chain.addBlock({
    events: [poolInitialized(network, LAUNCH_KEY, 0n, Q128), tokenLaunched(network, LAUNCH)],
  });
  return chain;
}

/** Launch swaps around reference swap S2, then one more block with a launch swap. */
function addSwapBlocks(chain: FakeChain): FakeChain {
  chain.addBlock(launchSwap(1n), refSwap(S2), launchSwap(2n));
  chain.addBlock(launchSwap(3n));
  return chain;
}

const pricedChain = () => addSwapBlocks(launchChain());

const dbs: ClosableDb[] = [];
afterEach(async () => {
  await Promise.all(dbs.splice(0).map((db) => db.close()));
});

async function freshDb(): Promise<ClosableDb> {
  const db = await createTestDb();
  dbs.push(db);
  return db;
}

/** A poller with its own price book, loaded from `db` as a starting process would. */
async function startIndexer(
  db: ClosableDb,
  chain: FakeChain,
  maxRange = 2000,
  extra: Handler[] = [],
  seedAt: number | null = null,
) {
  if (seedAt !== null) {
    const rpc = createRpc('http://rpc.test', { fetch: chain.fetch, sleep: async () => {} });
    await seedPricingPools(db, rpc, network, seedAt);
  }
  const book = new PoolPriceBook(network);
  await book.load(db);
  const quoteUsdRay = createQuoteUsd(network, book);
  const handlers = [...createHandlers({ network, quoteUsdRay, poolPrices: book }), ...extra];
  const rpc = createRpc('http://rpc.test', { fetch: chain.fetch, sleep: async () => {} });
  return createPoller({ rpc, db, network, handlers, maxRange });
}

async function indexed(chain: FakeChain, maxRange = 2000): Promise<ClosableDb> {
  const db = await freshDb();
  await indexToHead(await startIndexer(db, chain, maxRange));
  return db;
}

/** USD prices of the launch swaps, by meme amount. */
async function launchPricesUsd(db: ClosableDb): Promise<Map<bigint, bigint>> {
  const rows = await db
    .select()
    .from(swaps)
    .where(eq(swaps.token, MEME))
    .orderBy(asc(swaps.blockNumber), asc(swaps.txIndex));
  return new Map(rows.map((r) => [r.memeAmount, r.priceUsdRay]));
}

const memeUsd = (sqrt: bigint) => mulDiv(RAY / 4n, strkUsd(sqrt), RAY);

describe('pool-priced quotes in the handlers', () => {
  it('values each swap from the latest reference swap at or before it', async () => {
    const db = await indexed(pricedChain());
    expect(await launchPricesUsd(db)).toEqual(
      new Map([
        [1n, memeUsd(S1)],
        [2n, memeUsd(S2)],
        [3n, memeUsd(S2)],
      ]),
    );
  });

  it('stores the same tables whatever the range size', async () => {
    const whole = await dumpTables(await indexed(pricedChain(), 1000));
    expect(await dumpTables(await indexed(pricedChain(), 1))).toEqual(whole);
  });

  it('picks up the latest reference price from the database after a restart', async () => {
    const straight = await dumpTables(await indexed(pricedChain()));

    const chain = launchChain();
    const db = await freshDb();
    await indexToHead(await startIndexer(db, chain));
    // A fresh process, as after a restart: the new swaps are priced from the stored S1 and S2.
    addSwapBlocks(chain);
    await indexToHead(await startIndexer(db, chain));
    expect(await dumpTables(db)).toEqual(straight);
  });

  it('reloads the prices after a reorg, as if the dropped blocks had never been seen', async () => {
    const chain = pricedChain();
    const db = await freshDb();
    // One block per range, so S2 is committed in the book before the reorg drops it.
    const poller = await startIndexer(db, chain, 1);
    await indexToHead(poller);
    // Drop the block holding reference swap S2; the new block's swap is priced from S1. The
    // new chain must outgrow the old one before the poller sees the fork.
    chain.fork(chain.head - 2);
    chain.addBlock(launchSwap(4n));
    chain.addEmptyBlocks(2);
    await indexToHead(poller);

    expect(await launchPricesUsd(db)).toEqual(new Map([[4n, memeUsd(S1)]]));
    const forked = pricedChain();
    forked.fork(forked.head - 2);
    forked.addBlock(launchSwap(4n));
    forked.addEmptyBlocks(2);
    expect(await dumpTables(db)).toEqual(await dumpTables(await indexed(forked)));
  });

  describe('a reference pool initialised before indexing', () => {
    // Ekubo Core reports this state for the reference pool at every block: $0.08 per STRK.
    const S0 = Q128 / 3_535_534n;

    /** The launch, then reference swap S2 at seed + 5 and a launch swap after it. */
    function seededChain(): FakeChain {
      const chain = new FakeChain(network.deploymentBlock - 1);
      chain.onCall(network.ekubo.core, 'get_pool_price', () => [
        ...u256(S0),
        ...i129(-30_000_000n),
      ]);
      new LaunchViews(chain, network).add({
        spec: LAUNCH,
        name: 'Meme',
        symbol: 'MEME',
        metadataUri: '',
        payoutWallet: DEPLOYER,
        poolKey: LAUNCH_KEY,
        bounds: { lower: 0n, upper: 88722000n },
      });
      chain.addBlock({
        events: [poolInitialized(network, LAUNCH_KEY, 0n, Q128), tokenLaunched(network, LAUNCH)],
      });
      chain.addEmptyBlocks(3);
      chain.addBlock(refSwap(S2));
      chain.addBlock(launchSwap(1n));
      return chain;
    }
    /** `chain` forked at seed + 2, with a launch swap at seed + 3, outgrowing the old head. */
    function refork(chain: FakeChain, seed: number): FakeChain {
      chain.fork(seed + 2);
      chain.addBlock(launchSwap(4n));
      chain.addEmptyBlocks(4);
      return chain;
    }

    it('keeps the seed when a reorg drops the first swap after it', async () => {
      const chain = seededChain();
      const seed = network.deploymentBlock - 1;
      const db = await freshDb();
      // One block per range, so S2 is committed in the book before the reorg drops it.
      const poller = await startIndexer(db, chain, 1, [], seed);
      await indexToHead(poller);
      expect(await launchPricesUsd(db)).toEqual(new Map([[1n, memeUsd(S2)]]));

      refork(chain, seed);
      await indexToHead(poller);
      expect(await launchPricesUsd(db)).toEqual(new Map([[4n, memeUsd(S0)]]));

      const straight = await freshDb();
      await indexToHead(await startIndexer(straight, refork(seededChain(), seed), 2000, [], seed));
      expect(await dumpTables(db)).toEqual(await dumpTables(straight));
    });

    it('seeds the pool again at the fork when a reorg drops the seed block itself', async () => {
      const chain = seededChain();
      const db = await freshDb();
      // A first run indexes the launch and two empty blocks with no reference pool state; the
      // pool is first seeded by the next start, at its cursor.
      const first = await startIndexer(db, chain, 1);
      for (let i = 0; i < 3; i++) await first.step();
      const [state] = await db.select().from(indexerState);
      const seed = state?.cursorBlock as number;
      const poller = await startIndexer(db, chain, 1, [], seed);
      await indexToHead(poller);
      expect(await launchPricesUsd(db)).toEqual(new Map([[1n, memeUsd(S2)]]));

      // The fork is below the seed block, so the rollback drops the seeded state with it.
      const fork = seed - 1;
      chain.fork(fork);
      chain.addBlock(launchSwap(4n));
      chain.addEmptyBlocks(6);
      await indexToHead(poller);

      expect(await launchPricesUsd(db)).toEqual(new Map([[4n, memeUsd(S0)]]));
      const [pool] = await db.select().from(pools).where(eq(pools.poolId, strkPool.poolId));
      expect(pool).toMatchObject({ sqrtRatio: S0, createdBlock: fork, updatedBlock: fork });
    });
  });

  it('forgets the reference swaps of a failed attempt when the range is retried', async () => {
    const chain = pricedChain();
    const db = await freshDb();
    // Fails the first attempt at the swap block once reference swap S2 has been handled: the
    // second launch swap follows S2 in that block.
    let armed = true;
    const tripwire: Handler = {
      addresses: () => [],
      async handle(_tx, ev) {
        if (armed && ev.kind === 'EkuboSwapped' && ev.delta.amount0 === -2n) {
          armed = false;
          throw new Error('injected failure');
        }
      },
      async rebuild() {},
    };
    const poller = await startIndexer(db, chain, 1, [tripwire]);
    await expect(indexToHead(poller)).rejects.toThrow('injected failure');
    // Before the retry the chain drops S2: the retried range must not see it any more.
    chain.fork(chain.head - 2);
    chain.addBlock(launchSwap(1n), launchSwap(2n));
    await indexToHead(poller);

    expect(await launchPricesUsd(db)).toEqual(
      new Map([
        [1n, memeUsd(S1)],
        [2n, memeUsd(S1)],
      ]),
    );
  });

  it('fails the range rather than store a value when the quote has no price at all', async () => {
    // The launch chain without reference swap S1: the pool has no swap and no stored state.
    const bare = new FakeChain(network.deploymentBlock - 1);
    new LaunchViews(bare, network).add({
      spec: LAUNCH,
      name: 'Meme',
      symbol: 'MEME',
      metadataUri: '',
      payoutWallet: DEPLOYER,
      poolKey: LAUNCH_KEY,
      bounds: { lower: 0n, upper: 88722000n },
    });
    bare.addBlock({
      events: [poolInitialized(network, LAUNCH_KEY, 0n, Q128), tokenLaunched(network, LAUNCH)],
    });
    bare.addBlock(launchSwap(1n));

    const db = await freshDb();
    const poller = await startIndexer(db, bare, 1);
    await expect(indexToHead(poller)).rejects.toThrow(UnpricedQuoteError);
    const [state] = await db.select().from(indexerState);
    expect(state?.cursorBlock).toBe(bare.head - 1);
    expect(await launchPricesUsd(db)).toEqual(new Map());
  });

  it('never counts a reference pool or the tokens it trades as holders', async () => {
    const chain = launchChain();
    const trader = felt(0x7a);
    // A reference swap with the ERC20 transfers in and out of Ekubo Core that come with it,
    // and a launch swap paying out meme to the same trader.
    chain.addBlock({
      ...refSwap(S2),
      events: [
        transferEvent(STRK, trader, network.ekubo.core, 10n ** 18n),
        transferEvent(USDC, network.ekubo.core, trader, 10n ** 4n),
        ...refSwap(S2).events,
      ],
    });
    chain.addBlock({
      events: [
        transferEvent(MEME, ZERO_FELT, network.ekubo.core, 100n),
        transferEvent(MEME, network.ekubo.core, trader, 5n),
        ...launchSwap(5n).events,
      ],
    });
    const db = await indexed(chain);
    for (const token of [STRK, USDC]) expect(await holders(db, token, 100)).toEqual([]);
    const held = await db.select({ token: balances.token }).from(balances);
    expect(new Set(held.map((b) => b.token))).toEqual(new Set([MEME]));
    expect(await holders(db, MEME, 100)).toEqual([
      { account: network.ekubo.core, amount: 95n },
      { account: trader, amount: 5n },
    ]);
  });

  it('refuses handlers for pool-priced quotes without a price book to feed', () => {
    const book = new PoolPriceBook(network);
    expect(() => createHandlers({ network, quoteUsdRay: createQuoteUsd(network, book) })).toThrow(
      /price book/,
    );
  });

  it('refuses to price before the book is loaded', () => {
    const book = new PoolPriceBook(network);
    expect(() => createQuoteUsd(network, book)(STRK, 1)).toThrow(/load/);
  });
});
