/**
 * Handler rules beyond the smoke replay: swaps without a sender, quote reference pools, exact
 * values at the extremes, the launch extension point and a launch the chain contradicts.
 */
import {
  loadNetwork,
  NETWORK_CONFIGS,
  type Network,
  normalizeAddress,
  type PoolKey,
  priceRayFromSqrtRatio,
  RAY,
  resolveNetwork,
  selectorOf,
  toDecimalString,
} from '@starkets/chain';
import {
  balances,
  type ClosableDb,
  candles,
  createTestDb,
  type DbTx,
  pools,
  positionUpdates,
  swaps,
  tokens,
  tradeRouterSwaps,
  ZERO_FELT,
} from '@starkets/db';
import { eq, gt } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { createHandlers, type HandlerDeps } from '../src/handlers/index.ts';
import { createPoller } from '../src/poller.ts';
import { PoolPriceBook } from '../src/pool-price-book.ts';
import { staticQuoteUsd } from '../src/prices.ts';
import { createRpc } from '../src/rpc.ts';
import {
  ekuboSwapped,
  poolInitialized,
  positionUpdated,
  tokenLaunched,
  tradeRouterSwapped,
} from './events.ts';
import { FakeChain, felt, SMOKE_TOKEN, transferEvent } from './fake-rpc.ts';
import { indexToHead } from './harness.ts';
import { LaunchViews, poolFee } from './launches.ts';
import {
  addAt,
  DEPLOYER,
  SMOKE_BLOCKS,
  SMOKE_LAUNCH,
  SMOKE_POOL_KEY,
  smokeChain,
} from './smoke.ts';

const sepolia = loadNetwork('sepolia', {});
const USDC = normalizeAddress('0x0512feAc6339Ff7889822cb5aA2a86C848e9D392bB0E3E237C008674feeD8343');
const STRK = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';
const U128_MAX = 2n ** 128n - 1n;

const dbs: ClosableDb[] = [];
afterEach(async () => {
  await Promise.all(dbs.splice(0).map((db) => db.close()));
});

async function indexChain(
  chain: FakeChain,
  network: Network,
  deps: Partial<HandlerDeps> = {},
): Promise<ClosableDb> {
  const db = await createTestDb();
  dbs.push(db);
  // The static source prices nothing from pools; the book only satisfies the Ekubo handler.
  const poolPrices = new PoolPriceBook(network);
  const handlers = createHandlers({
    network,
    quoteUsdRay: staticQuoteUsd(network),
    poolPrices,
    ...deps,
  });
  const rpc = createRpc('http://rpc.test', { fetch: chain.fetch, sleep: async () => {} });
  await indexToHead(createPoller({ rpc, db, network, handlers }));
  return db;
}

describe('swap traders', () => {
  it('stores a swap whose transaction has no sender with the zero address as trader', async () => {
    const { chain } = smokeChain(sepolia, 'launch');
    // An L1 handler transaction: it has no sender_address.
    chain.addBlock({
      sender: null,
      events: [
        ekuboSwapped(sepolia, SMOKE_POOL_KEY, {
          delta0: 10n ** 17n,
          delta1: -1000n * 10n ** 18n,
          sqrtRatioAfter: 39134000000000000000000000000000000000000n,
          tickAfter: 9489950n,
          liquidityAfter: 8695082634840783725258078n,
        }),
      ],
    });
    const db = await indexChain(chain, sepolia);

    const rows = await db.select().from(swaps).where(eq(swaps.blockNumber, chain.head));
    expect(rows).toEqual([expect.objectContaining({ trader: ZERO_FELT, side: 'buy' })]);
  });

  // A buy of 1000 SMOKE for 0.1 STRK in the smoke pool.
  const buy = () =>
    ekuboSwapped(sepolia, SMOKE_POOL_KEY, {
      delta0: 10n ** 17n,
      delta1: -1000n * 10n ** 18n,
      sqrtRatioAfter: 39134000000000000000000000000000000000000n,
      tickAfter: 9489950n,
      liquidityAfter: 8695082634840783725258078n,
    });
  const RELAYER = felt(0x7e1a);
  const ALICE = felt(0xa11ce);
  const BOB = felt(0xb0b);
  /** A relayer's multicall of SNIP-9 v2 outside executions on `accounts`. */
  const outsideExecutions = (...accounts: string[]): string[] => [
    felt(accounts.length),
    ...accounts.flatMap((a) => [a, selectorOf('execute_from_outside_v2'), '0x2', '0x1', '0x2']),
  ];

  it('stores a gasless swap under the user whose account ran it, not the relayer', async () => {
    const { chain } = smokeChain(sepolia, 'launch');
    chain.addBlock({ sender: RELAYER, calldata: outsideExecutions(ALICE), events: [buy()] });
    const db = await indexChain(chain, sepolia);

    const rows = await db.select().from(swaps).where(eq(swaps.blockNumber, chain.head));
    expect(rows).toEqual([expect.objectContaining({ trader: ALICE })]);
  });

  it('settles a batch of several users by the TradeRouter event that follows each swap', async () => {
    const { chain } = smokeChain(sepolia, 'launch');
    const routed = (trader: string) =>
      tradeRouterSwapped(sepolia, {
        trader,
        tokenIn: STRK,
        tokenOut: SMOKE_TOKEN,
        amountIn: 10n ** 17n,
        amountOut: 1000n * 10n ** 18n,
      });
    chain.addBlock({
      sender: RELAYER,
      calldata: outsideExecutions(ALICE, BOB),
      events: [buy(), routed(ALICE), buy(), routed(BOB)],
    });
    // The same batch without the TradeRouter: nothing says whose swap is whose.
    chain.addBlock({
      sender: RELAYER,
      calldata: outsideExecutions(ALICE, BOB),
      events: [buy(), buy()],
    });
    const db = await indexChain(chain, sepolia);

    const rows = await db
      .select({ block: swaps.blockNumber, trader: swaps.trader })
      .from(swaps)
      .where(gt(swaps.blockNumber, SMOKE_BLOCKS.launch))
      .orderBy(swaps.blockNumber, swaps.eventIndex);
    expect(rows).toEqual([
      { block: chain.head - 1, trader: ALICE },
      { block: chain.head - 1, trader: BOB },
      { block: chain.head, trader: RELAYER },
      { block: chain.head, trader: RELAYER },
    ]);
  });

  /**
   * A relayer's multicall in the AVNU paymaster's layout: one call to its Forwarder, whose data
   * names the account and the outside execution entry point to run on it, then the gas fee.
   */
  const forwarded = (entry: 'execute' | 'execute_sponsored', account: string): string[] => [
    '0x1',
    felt(0xf0e),
    selectorOf(entry),
    '0x8',
    account,
    selectorOf('execute_from_outside_v2'),
    '0x2',
    '0x1',
    '0x2',
    STRK,
    '0x2a',
    '0x0',
  ];
  const routedBy = (trader: string) =>
    tradeRouterSwapped(sepolia, {
      trader,
      tokenIn: STRK,
      tokenOut: SMOKE_TOKEN,
      amountIn: 10n ** 17n,
      amountOut: 1000n * 10n ** 18n,
    });

  it('stores a swap relayed through the AVNU Forwarder under the user, both modes', async () => {
    const { chain } = smokeChain(sepolia, 'launch');
    chain.addBlock({ sender: RELAYER, calldata: forwarded('execute', ALICE), events: [buy()] });
    chain.addBlock({
      sender: RELAYER,
      calldata: forwarded('execute_sponsored', BOB),
      events: [buy()],
    });
    const db = await indexChain(chain, sepolia);

    const rows = await db
      .select({ block: swaps.blockNumber, trader: swaps.trader })
      .from(swaps)
      .where(gt(swaps.blockNumber, SMOKE_BLOCKS.launch))
      .orderBy(swaps.blockNumber);
    expect(rows).toEqual([
      { block: chain.head - 1, trader: ALICE },
      { block: chain.head, trader: BOB },
    ]);
  });

  it('stores a routed swap under the TradeRouter trader, whatever wraps it', async () => {
    const { chain } = smokeChain(sepolia, 'launch');
    for (const calldata of [
      // A wrapping this indexer does not know.
      ['0x1', felt(0x3a9), selectorOf('relay'), '0x2', ALICE, '0x0'],
      forwarded('execute', ALICE),
      // Calldata the node did not serve.
      undefined,
    ]) {
      const events = [buy(), routedBy(ALICE)];
      chain.addBlock(
        calldata === undefined
          ? { sender: RELAYER, events }
          : { sender: RELAYER, calldata, events },
      );
    }
    const db = await indexChain(chain, sepolia);

    const rows = await db
      .select({ trader: swaps.trader })
      .from(swaps)
      .where(gt(swaps.blockNumber, SMOKE_BLOCKS.launch));
    const routed = await db
      .select({ trader: tradeRouterSwaps.trader })
      .from(tradeRouterSwaps)
      .where(gt(tradeRouterSwaps.blockNumber, SMOKE_BLOCKS.launch));
    expect(rows).toEqual([{ trader: ALICE }, { trader: ALICE }, { trader: ALICE }]);
    expect(routed).toEqual(rows);
  });

  it('stores a swap under the sender when its forwarder data is malformed', async () => {
    const { chain } = smokeChain(sepolia, 'launch');
    // The Forwarder call's calldata length runs past its data.
    const calldata = forwarded('execute', ALICE).map((v, i) => (i === 6 ? '0x99' : v));
    chain.addBlock({ sender: RELAYER, calldata, events: [buy()] });
    const db = await indexChain(chain, sepolia);

    const rows = await db.select().from(swaps).where(eq(swaps.blockNumber, chain.head));
    expect(rows).toEqual([expect.objectContaining({ trader: RELAYER })]);
  });

  it('stores a swap under the sender when its calldata cannot be read', async () => {
    const { chain } = smokeChain(sepolia, 'launch');
    chain.addBlock({ sender: DEPLOYER, calldata: ['0x1', ALICE, '0x0'], events: [buy()] });
    const db = await indexChain(chain, sepolia);

    const rows = await db.select().from(swaps).where(eq(swaps.blockNumber, chain.head));
    expect(rows).toEqual([expect.objectContaining({ trader: DEPLOYER })]);
  });
});

describe('quote reference pools', () => {
  // STRK priced from a STRK/USDC pool, as mainnet configures it.
  const referenceKey: PoolKey = {
    token0: STRK,
    token1: USDC,
    fee: 170141183460469235273462165868118016n,
    tickSpacing: 1000n,
    extension: ZERO_FELT,
  };
  const network = resolveNetwork(
    {
      ...NETWORK_CONFIGS.sepolia,
      quotes: NETWORK_CONFIGS.sepolia.quotes.map((q) =>
        q.symbol === 'STRK' ? { ...q, usd: { source: 'pool' as const, poolKey: referenceKey } } : q,
      ),
    },
    {},
  );

  it('tracks pool state and swaps, without a trader, candles or positions', async () => {
    const chain = new FakeChain(network.deploymentBlock - 1);
    const sqrt0 = 76000000000000000000000000000n;
    const sqrt1 = 75000000000000000000000000000n;
    chain.addBlock({
      events: [
        poolInitialized(network, referenceKey, -24000000n, sqrt0),
        positionUpdated(network, referenceKey, 77n, { lower: -25000000n, upper: -23000000n }, 5n),
      ],
    });
    chain.addBlock({
      events: [
        // A trader sells 2 STRK for USDC.
        ekuboSwapped(network, referenceKey, {
          delta0: 2n * 10n ** 18n,
          delta1: -98000n,
          sqrtRatioAfter: sqrt1,
          tickAfter: -24000123n,
          liquidityAfter: 10n ** 20n,
        }),
      ],
    });
    const db = await indexChain(chain, network);

    expect(await db.select().from(pools)).toEqual([
      expect.objectContaining({
        kind: 'reference',
        token0: STRK,
        token1: USDC,
        initialSqrtRatio: sqrt0,
        initialTick: -24000000n,
        sqrtRatio: sqrt1,
        tick: -24000123n,
        liquidity: 10n ** 20n,
        updatedBlock: chain.head,
      }),
    ]);
    const price = priceRayFromSqrtRatio(sqrt1, 18, 6);
    expect(await db.select().from(swaps)).toEqual([
      expect.objectContaining({
        token: STRK,
        trader: ZERO_FELT,
        side: 'sell',
        memeAmount: 2n * 10n ** 18n,
        quoteAmount: 98000n,
        priceQuoteRay: price,
        // USDC is one dollar.
        priceUsdRay: price,
        volumeUsdRay: 98000n * 10n ** 21n,
      }),
    ]);
    expect(await db.select().from(candles)).toEqual([]);
    expect(await db.select().from(positionUpdates)).toEqual([]);
  });
});

describe('extreme values', () => {
  // Above USDC, so the meme is token1 and its price is the inverse of the pool price.
  const MEME = `0x07${'ab'.repeat(31)}`;

  it('keeps a u128-max swap at a 10^-26 USD price, and a 2^200 transfer, exact', async () => {
    const network = sepolia;
    const chain = new FakeChain(network.deploymentBlock - 1);
    const spec = { ...SMOKE_LAUNCH, token: MEME, quote: USDC, positionId: 9n, devBuyOut: 0n };
    const key: PoolKey = {
      token0: USDC,
      token1: MEME,
      fee: poolFee(spec.taxBps),
      tickSpacing: 1000n,
      extension: ZERO_FELT,
    };
    new LaunchViews(chain, network).add({
      spec,
      name: 'Tiny',
      symbol: 'TINY',
      metadataUri: 'ipfs://tiny',
      payoutWallet: felt(0xbeef),
      poolKey: key,
      bounds: { lower: -88722000n, upper: 0n },
    });
    // The pool then holds 10^38 raw meme per raw USDC, so one whole meme costs 10^-26 USDC:
    // RAY-scaled, exactly 10.
    const sqrt = 2n ** 128n * 10n ** 19n;
    chain.addBlock({
      events: [
        transferEvent(MEME, ZERO_FELT, felt(0xa11ce), 2n ** 200n),
        poolInitialized(network, key, 0n, 2n ** 128n),
        tokenLaunched(network, spec),
      ],
    });
    chain.addBlock({
      events: [
        ekuboSwapped(network, key, {
          delta0: U128_MAX,
          delta1: -U128_MAX,
          sqrtRatioAfter: sqrt,
          tickAfter: 87000000n,
          liquidityAfter: U128_MAX,
        }),
      ],
    });
    const db = await indexChain(chain, network);

    const [swap] = await db.select().from(swaps);
    expect(swap).toMatchObject({
      token: MEME,
      side: 'buy',
      memeAmount: U128_MAX,
      quoteAmount: U128_MAX,
      priceQuoteRay: 10n,
      priceUsdRay: 10n,
      volumeUsdRay: U128_MAX * 10n ** 21n,
      sqrtRatioAfter: sqrt,
      liquidityAfter: U128_MAX,
    });
    expect(toDecimalString(swap?.priceUsdRay ?? 0n, RAY)).toBe('0.00000000000000000000000001');
    const quoteCandles = await db.select().from(candles).where(eq(candles.currency, 'quote'));
    expect(quoteCandles).toHaveLength(6);
    for (const c of quoteCandles) {
      expect(c).toMatchObject({ openRay: 10n, closeRay: 10n, volumeRay: U128_MAX * 10n ** 21n });
    }
    expect(await db.select().from(balances)).toEqual([
      { token: MEME, account: felt(0xa11ce), amount: 2n ** 200n },
    ]);
  });
});

describe('launch extension point', () => {
  it('calls onTokenLaunched once per launch, inside the transaction that adds the token', async () => {
    const { chain } = smokeChain(sepolia);
    const seen: { token: string; stored: number }[] = [];
    const onTokenLaunched = async (tx: DbTx, token: string) => {
      const rows = await tx.select().from(tokens).where(eq(tokens.address, token));
      seen.push({ token, stored: rows.length });
    };
    await indexChain(chain, sepolia, { onTokenLaunched });
    expect(seen).toEqual([{ token: SMOKE_TOKEN, stored: 1 }]);
  });
});

describe('launch views', () => {
  it('fails the range loudly when the Launcher reports a different pool key', async () => {
    const chain = new FakeChain(sepolia.deploymentBlock - 1);
    new LaunchViews(chain, sepolia).add({
      spec: SMOKE_LAUNCH,
      name: 'Starkets Smoke',
      symbol: 'SMOKE',
      metadataUri: '',
      payoutWallet: SMOKE_LAUNCH.creator,
      poolKey: { ...SMOKE_POOL_KEY, fee: SMOKE_POOL_KEY.fee + 1n },
      bounds: { lower: -88722000n, upper: 9490000n },
    });
    addAt(chain, SMOKE_BLOCKS.launch, { events: [tokenLaunched(sepolia, SMOKE_LAUNCH)] });

    await expect(indexChain(chain, sepolia)).rejects.toThrow(/pool key/);
  });
});
