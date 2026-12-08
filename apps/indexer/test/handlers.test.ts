/**
 * Replays the Sepolia smoke launch (launch, TradeRouter buy and sell, collect, claim) through
 * the real poller and handlers against the fake chain.
 */
import { fromDecimalString, loadNetwork, mulDiv, RAY } from '@starkets/chain';
import {
  balances,
  type ClosableDb,
  candles,
  claims,
  createTestDb,
  feeCollections,
  pools,
  positions,
  positionTransfers,
  positionUpdates,
  queryRows,
  swaps,
  tokens,
  tradeRouterSwaps,
  transfers,
} from '@starkets/db';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { createHandlers } from '../src/handlers/index.ts';
import { createPoller, type Handler, type PollerOptions } from '../src/poller.ts';
import { staticQuoteUsd } from '../src/prices.ts';
import { createRpc } from '../src/rpc.ts';
import { ekuboSwapped, gradArmed, graduated } from './events.ts';
import { type FakeChain, felt, SMOKE_TOKEN, transferEvent } from './fake-rpc.ts';
import { InjectedFailure, indexToHead } from './harness.ts';
import {
  DEPLOYER,
  SMOKE_BLOCKS,
  SMOKE_POOL_ID,
  SMOKE_POOL_KEY,
  STRK,
  smokeChain,
} from './smoke.ts';
import { dumpTables } from './tables.ts';

const network = loadNetwork('sepolia', {});
const STRK_USD = fromDecimalString('0.0595', RAY);

const dbs: ClosableDb[] = [];
afterEach(async () => {
  await Promise.all(dbs.splice(0).map((db) => db.close()));
});

const rpcFor = (chain: FakeChain) =>
  createRpc('http://rpc.test', { fetch: chain.fetch, sleep: async () => {} });

async function indexChain(
  chain: FakeChain,
  opts: Partial<PollerOptions> = {},
  extra: Handler[] = [],
) {
  const db = await createTestDb();
  dbs.push(db);
  const handlers = createHandlers({ network, quoteUsdRay: staticQuoteUsd(network) });
  const all = [...handlers, ...extra];
  await indexToHead(createPoller({ rpc: rpcFor(chain), db, network, handlers: all, ...opts }));
  return { db, handlers };
}

/** Swaps of SMOKE in chain order. */
const smokeSwaps = (db: ClosableDb) =>
  db
    .select()
    .from(swaps)
    .where(eq(swaps.token, SMOKE_TOKEN))
    .orderBy(asc(swaps.blockNumber), asc(swaps.txIndex), asc(swaps.eventIndex));

describe('smoke launch replay', () => {
  it('records SMOKE with its launch event, its views and its launch pool', async () => {
    const { chain } = smokeChain(network);
    const { db } = await indexChain(chain);

    const [token] = await db.select().from(tokens);
    expect(token).toMatchObject({
      address: SMOKE_TOKEN,
      creator: DEPLOYER,
      quote: STRK,
      name: 'Starkets Smoke',
      symbol: 'SMOKE',
      metadataUri: '',
      payoutWallet: DEPLOYER,
      taxBps: 100,
      creatorWalletBps: 5000,
      guardSeconds: 600,
      positionId: 11418n,
      poolId: SMOKE_POOL_ID,
      memeIsToken0: false,
      initialTick: 9490000n,
      devBuyOut: 13094293777256364258034n,
      viaAgent: false,
      launchBlock: SMOKE_BLOCKS.launch,
      launchedAt: chain.block(SMOKE_BLOCKS.launch).timestamp,
      metadata: null,
      graduatedAt: null,
      gradArmedAt: null,
      flags: [],
    });

    const [pool] = await db.select().from(pools);
    expect(pool).toEqual({
      poolId: SMOKE_POOL_ID,
      token0: STRK,
      token1: SMOKE_TOKEN,
      fee: 3402823669209384634633746074317682114n,
      tickSpacing: 1000n,
      extension: `0x${'0'.repeat(64)}`,
      kind: 'launch',
      // PoolInitialized of the launch transaction.
      initialSqrtRatio: 39135035423061209126218732887066611104191n,
      initialTick: 9490000n,
      createdBlock: SMOKE_BLOCKS.launch,
      // State after the sell, the last swap.
      sqrtRatio: 39134306155719917082824647253109379581231n,
      tick: 9489962n,
      liquidity: 8695082634840783725258078n,
      updatedBlock: SMOKE_BLOCKS.sell,
    });
  });

  it('follows the token from its launch range on, handling every Transfer once', async () => {
    const { chain } = smokeChain(network);
    // Ranges of 5 blocks: the launch shares its range with nothing, the trades come later.
    const { db } = await indexChain(chain, { maxRange: 5 });

    const rows = await db.select({ n: sql<number>`count(*)::int` }).from(transfers);
    // Transfers in the receipts: launch 8, buy 3, sell 5, collect 2, claim 1.
    expect(rows).toEqual([{ n: 19 }]);
  });

  it('stores the dev buy, the TradeRouter buy and the sell, valued in STRK and USD', async () => {
    const { chain } = smokeChain(network);
    const { db } = await indexChain(chain);

    const rows = await smokeSwaps(db);
    expect(rows.map((r) => r.side)).toEqual(['buy', 'buy', 'sell']);
    expect(rows.map((r) => r.blockNumber)).toEqual([
      SMOKE_BLOCKS.launch,
      SMOKE_BLOCKS.buy,
      SMOKE_BLOCKS.sell,
    ]);
    expect(rows.map((r) => r.viaTradeRouter)).toEqual([false, true, true]);
    expect(rows.map((r) => r.trader)).toEqual([DEPLOYER, DEPLOYER, DEPLOYER]);
    expect(rows.map((r) => r.memeAmount)).toEqual([
      13094293777256364258034n,
      6527377367397002726196n,
      // The pool's side of the sell. The trader sold 1000 SMOKE; the TradeRouter kept a 0.3%
      // fee (3 SMOKE), so 997 reached the pool. The 1000 is the TradeRouter row's amount_in.
      997n * 10n ** 18n,
    ]);
    expect(rows.map((r) => r.quoteAmount)).toEqual([
      10n ** 18n,
      498500000000000000n,
      74626727070312525n,
    ]);
    // Price of one SMOKE in STRK from each swap's sqrt_ratio_after (SMOKE is token1).
    expect(rows.map((r) => r.priceQuoteRay)).toEqual([
      75606442039673266481147n,
      75607429085819360540960n,
      75607279829510221892777n,
    ]);
    // At the configured 0.0595 USD per STRK.
    expect(rows.map((r) => r.priceUsdRay)).toEqual(
      rows.map((r) => mulDiv(r.priceQuoteRay, STRK_USD, RAY)),
    );
    expect(rows[2]?.priceUsdRay).toBe(4498633149855858202620n);
    expect(rows.map((r) => r.volumeUsdRay)).toEqual([
      59500000000000000000000000n,
      29660750000000000000000000n,
      4440290260683595237500000n,
    ]);
    expect(rows[2]).toMatchObject({
      sqrtRatioAfter: 39134306155719917082824647253109379581231n,
      tickAfter: 9489962n,
      liquidityAfter: 8695082634840783725258078n,
      poolId: SMOKE_POOL_ID,
    });

    const [sell] = await db
      .select()
      .from(tradeRouterSwaps)
      .where(eq(tradeRouterSwaps.tokenIn, SMOKE_TOKEN));
    expect(sell?.amountIn).toBe(1000n * 10n ** 18n);
  });

  it("keeps the deployer's balance equal to the sum of its transfer deltas", async () => {
    const { chain } = smokeChain(network);
    const { db } = await indexChain(chain);

    const all = await db.select().from(transfers);
    const delta = all.reduce(
      (sum, t) => sum + (t.to === DEPLOYER ? t.amount : 0n) - (t.from === DEPLOYER ? t.amount : 0n),
      0n,
    );
    const [row] = await db
      .select()
      .from(balances)
      .where(and(eq(balances.token, SMOKE_TOKEN), eq(balances.account, DEPLOYER)));
    expect(row?.amount).toBe(delta);
    // Dev buy + buy - sold + two TradeRouter fee shares + claimed meme.
    expect(delta).toBe(
      13094293777256364258034n +
        6527377367397002726196n -
        1000n * 10n ** 18n +
        2n * 1500000000000000000n +
        1993999999999999999n,
    );
  });

  it('never writes a 0x0 balance; mints and burns move only the other side', async () => {
    const { chain } = smokeChain(network);
    const { db } = await indexChain(chain);

    const zero = await queryRows(
      db,
      sql`select count(*)::int as n from balances where account = ${`0x${'0'.repeat(64)}`}`,
    );
    expect(zero).toEqual([{ n: 0 }]);
    // Everything minted is held or burned.
    const [held] = await queryRows<{ s: string }>(
      db,
      sql`select sum(amount)::text as s from balances where token = ${SMOKE_TOKEN}`,
    );
    const [token] = await db.select({ burned: tokens.burned }).from(tokens);
    expect(BigInt(held?.s ?? '0') + (token?.burned ?? 0n)).toBe(10n ** 27n);
    // The launch dust (29) and the collected meme burn.
    expect(token?.burned).toBe(29n + 5982000000000000000n);
  });

  it("closes the 1m candle at the sell's price, in both currencies", async () => {
    const { chain } = smokeChain(network);
    const { db } = await indexChain(chain);

    const [sell] = (await smokeSwaps(db)).slice(-1);
    const latest = (currency: 'quote' | 'usd') =>
      db
        .select()
        .from(candles)
        .where(
          and(
            eq(candles.token, SMOKE_TOKEN),
            eq(candles.interval, '1m'),
            eq(candles.currency, currency),
          ),
        )
        .orderBy(desc(candles.bucketStart))
        .limit(1);
    const [quote] = await latest('quote');
    const [usd] = await latest('usd');
    expect(quote?.closeRay).toBe(sell?.priceQuoteRay);
    expect(usd?.closeRay).toBe(sell?.priceUsdRay);
    // Every interval and currency has a candle for every swap.
    const [count] = await queryRows<{ n: number; trades: number }>(
      db,
      sql`select count(distinct (currency, interval))::int as n, min(t)::int as trades
        from (select currency, interval, sum(trades) as t from candles group by 1, 2) c`,
    );
    expect(count).toEqual({ n: 12, trades: 3 });
  });

  it('values TradeRouter fees in USD from the quote price or the launch token price', async () => {
    const { chain } = smokeChain(network);
    const { db } = await indexChain(chain);

    const rows = await db
      .select()
      .from(tradeRouterSwaps)
      .orderBy(asc(tradeRouterSwaps.blockNumber));
    expect(rows.map((r) => [r.tokenIn, r.fee, r.feeUsdRay])).toEqual([
      // 0.0015 STRK at 0.0595 USD.
      [STRK, 1500000000000000n, 89250000000000000000000n],
      // 3 SMOKE at the sell's USD price, which the same transaction set just before.
      [SMOKE_TOKEN, 3n * 10n ** 18n, 3n * 4498633149855858202620n],
    ]);
  });

  it('records the collected fee split and the claim of the claimable amounts', async () => {
    const { chain } = smokeChain(network);
    const { db } = await indexChain(chain);

    expect(await db.select().from(feeCollections)).toEqual([
      expect.objectContaining({
        token: SMOKE_TOKEN,
        blockNumber: SMOKE_BLOCKS.collect,
        creatorMeme: 1993999999999999999n,
        burnMeme: 5982000000000000000n,
        creatorQuote: 2996999999999999n,
        creatorBuybackQuote: 2997000000000000n,
        protocolQuote: 5994000000000000n,
      }),
    ]);
    // `claim` pays exactly what `collect` credited and nothing was claimed before.
    expect(await db.select().from(claims)).toEqual([
      expect.objectContaining({
        token: SMOKE_TOKEN,
        payoutWallet: DEPLOYER,
        blockNumber: SMOKE_BLOCKS.claim,
        quoteAmount: 2996999999999999n,
        memeAmount: 1993999999999999999n,
      }),
    ]);
  });

  it("records the launch position, its pool and the Launcher as the NFT's owner", async () => {
    const { chain } = smokeChain(network);
    const { db } = await indexChain(chain);

    expect(await db.select().from(positionUpdates)).toEqual([
      expect.objectContaining({
        positionId: 11418n,
        poolId: SMOKE_POOL_ID,
        lowerTick: -88722000n,
        upperTick: 9490000n,
        liquidityDelta: 8695082634840783725258078n,
        blockNumber: SMOKE_BLOCKS.launch,
      }),
    ]);
    expect(await db.select().from(positionTransfers)).toEqual([
      expect.objectContaining({
        positionId: 11418n,
        from: `0x${'0'.repeat(64)}`,
        to: network.launcher,
      }),
    ]);
    expect(await db.select().from(positions)).toEqual([
      {
        positionId: 11418n,
        poolId: SMOKE_POOL_ID,
        owner: network.launcher,
        lowerTick: -88722000n,
        upperTick: 9490000n,
        liquidity: 8695082634840783725258078n,
      },
    ]);
  });

  it('leaves no trace of a range that fails mid-way, and the retry counts every event once', async () => {
    const { chain } = smokeChain(network);
    let handled = 0;
    // Fails the first attempt halfway through the launch transaction.
    const tripwire: Handler = {
      addresses: () => [],
      handle: async () => {
        handled++;
        if (handled === 12) throw new InjectedFailure('mid-range failure');
      },
      rebuild: async () => {},
    };
    const failing = indexChain(chain, {}, [tripwire]);
    await expect(failing).rejects.toBeInstanceOf(InjectedFailure);
    const db = dbs.at(-1) as ClosableDb;
    expect(await db.select().from(tokens)).toEqual([]);

    const handlers = createHandlers({ network, quoteUsdRay: staticQuoteUsd(network) });
    await indexToHead(
      createPoller({ rpc: rpcFor(chain), db, network, handlers: [...handlers, tripwire] }),
    );

    const { db: clean } = await indexChain(chain);
    expect(await dumpTables(db)).toEqual(await dumpTables(clean));
  });
});

describe('rebuild', () => {
  /** Clears every derived table and column, keeping the raw rows. */
  async function deleteDerived(db: ClosableDb): Promise<void> {
    await db.transaction(async (tx) => {
      await tx.delete(balances);
      await tx.delete(candles);
      await tx.delete(positions);
      await tx
        .update(pools)
        .set({ sqrtRatio: null, tick: null, liquidity: null, updatedBlock: null });
      await tx.update(tokens).set({ burned: 0n, gradArmedAt: null, graduatedAt: null });
    });
  }

  async function rebuild(db: ClosableDb, handlers: Handler[], fromBlock: number): Promise<void> {
    await db.transaction(async (tx) => {
      for (const h of handlers) await h.rebuild(tx, fromBlock);
    });
  }

  it('reproduces the derived tables byte for byte from the raw rows, and again', async () => {
    const { chain } = smokeChain(network);
    chain.addBlock({
      events: [
        gradArmed(network, SMOKE_TOKEN, 1_765_100_000n),
        graduated(network, SMOKE_TOKEN, 1_765_100_600n),
      ],
    });
    const { db, handlers } = await indexChain(chain);
    const indexed = await dumpTables(db);
    expect(indexed.candles.length).toBeGreaterThan(0);
    expect(indexed.tokens[0]).toMatchObject({ graduatedAt: 1_765_100_600 });

    await deleteDerived(db);
    await rebuild(db, handlers, SMOKE_BLOCKS.launch);
    expect(await dumpTables(db)).toEqual(indexed);

    await rebuild(db, handlers, SMOKE_BLOCKS.launch);
    expect(await dumpTables(db)).toEqual(indexed);
  });

  it('after a reorg that orphans the sell, equals a fresh index of the new chain', async () => {
    const { chain } = smokeChain(network, 'sell');
    const db = await createTestDb();
    dbs.push(db);
    const handlers = createHandlers({ network, quoteUsdRay: staticQuoteUsd(network) });
    const poller = createPoller({ rpc: rpcFor(chain), db, network, handlers });
    await indexToHead(poller);
    expect(await smokeSwaps(db)).toHaveLength(3);

    const fork = SMOKE_BLOCKS.sell - 1;
    chain.fork(fork);
    chain.addBlock({
      events: [
        transferEvent(SMOKE_TOKEN, DEPLOYER, felt(0xa1), 10n ** 18n),
        ekuboSwapped(network, SMOKE_POOL_KEY, {
          delta0: 2n * 10n ** 17n,
          delta1: -2600n * 10n ** 18n,
          sqrtRatioAfter: 39134000000000000000000000000000000000000n,
          tickAfter: 9489950n,
          liquidityAfter: 8695082634840783725258078n,
        }),
      ],
    });
    chain.addEmptyBlocks(2);
    expect(await poller.step()).toEqual({ kind: 'reorg', fork });
    await indexToHead(poller);

    const { db: fresh } = await indexChain(chain);
    expect(await dumpTables(db)).toEqual(await dumpTables(fresh));
    expect((await smokeSwaps(db)).map((r) => r.side)).toEqual(['buy', 'buy', 'buy']);
  });

  it('after a reorg that orphans the launch, leaves nothing of the token', async () => {
    const { chain } = smokeChain(network, 'buy');
    const db = await createTestDb();
    dbs.push(db);
    const handlers = createHandlers({ network, quoteUsdRay: staticQuoteUsd(network) });
    const poller = createPoller({ rpc: rpcFor(chain), db, network, handlers, maxRange: 10 });
    await indexToHead(poller);

    const fork = SMOKE_BLOCKS.launch - 1;
    chain.fork(fork);
    chain.addEmptyBlocks(SMOKE_BLOCKS.buy - fork + 1);
    expect(await poller.step()).toEqual({ kind: 'reorg', fork });
    await indexToHead(poller);

    const after = await dumpTables(db);
    expect(Object.entries(after).filter(([, rows]) => rows.length > 0)).toEqual([]);
  });
});
