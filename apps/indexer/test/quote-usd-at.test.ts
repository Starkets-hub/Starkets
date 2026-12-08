/**
 * The API's quote USD price at a block, read from the stored swaps and pool state.
 */
import {
  fromDecimalString,
  loadNetwork,
  NETWORK_CONFIGS,
  type Network,
  type PoolKey,
  poolId,
  type QuoteAsset,
  type QuoteConfig,
  RAY,
  resolveNetwork,
} from '@starkets/chain';
import { type ClosableDb, createTestDb, pools, swaps, ZERO_FELT } from '@starkets/db';
import { afterEach, describe, expect, it } from 'vitest';
import { PoolPriceBook } from '../src/pool-price-book.ts';
import { poolQuotes, poolQuoteUsdRay } from '../src/pool-quote.ts';
import { createQuoteUsd } from '../src/prices.ts';
import { createQuoteUsdAt } from '../src/quote-usd-at.ts';
import { felt } from './fake-rpc.ts';

const sepolia = NETWORK_CONFIGS.sepolia;
const STRK = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';
const USDC = '0x0512feac6339ff7889822cb5aa2a86c848e9d392bb0e3e237c008674feed8343';
const Q128 = 2n ** 128n;
const REF_KEY: PoolKey = {
  token0: STRK,
  token1: USDC,
  fee: 170141183460469235273462165868118016n,
  tickSpacing: 1000n,
  extension: ZERO_FELT,
};
const REF_ID = poolId(REF_KEY);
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
const asset = (n: Network, symbol: string): QuoteAsset => {
  const q = n.quotes.find((a) => a.symbol === symbol);
  if (q === undefined) throw new Error(`no ${symbol}`);
  return q;
};
const strk = asset(network, 'STRK');
const [strkPool] = poolQuotes(network);
if (strkPool === undefined) throw new Error('STRK is not pool-priced');
const usdAt = (sqrt: bigint) => poolQuoteUsdRay(strkPool, sqrt);
const quoteUsdAt = createQuoteUsdAt(network);

const dbs: ClosableDb[] = [];
afterEach(async () => {
  await Promise.all(dbs.splice(0).map((db) => db.close()));
});

async function freshDb(): Promise<ClosableDb> {
  const db = await createTestDb();
  dbs.push(db);
  return db;
}

async function addPool(
  db: ClosableDb,
  state: Partial<typeof pools.$inferInsert> = {},
): Promise<void> {
  await db.insert(pools).values({
    poolId: REF_ID,
    token0: REF_KEY.token0,
    token1: REF_KEY.token1,
    fee: REF_KEY.fee,
    tickSpacing: REF_KEY.tickSpacing,
    extension: REF_KEY.extension,
    kind: 'reference',
    ...state,
  });
}

let txSeq = 0;
async function addSwap(db: ClosableDb, blockNumber: number, txIndex: number, sqrt: bigint) {
  await db.insert(swaps).values({
    txHash: felt(0x7000 + txSeq++),
    eventIndex: 0,
    txIndex,
    blockNumber,
    ts: 1_700_000_000 + blockNumber,
    poolId: REF_ID,
    token: STRK,
    trader: ZERO_FELT,
    side: 'sell',
    memeAmount: 10n ** 18n,
    quoteAmount: 1n,
    priceQuoteRay: 0n,
    priceUsdRay: 0n,
    volumeUsdRay: 0n,
    sqrtRatioAfter: sqrt,
    tickAfter: 0n,
    liquidityAfter: 1n,
    viaTradeRouter: false,
  });
}

describe('createQuoteUsdAt', () => {
  it('prices USDC at one dollar and a fixed quote at its configured value', async () => {
    const db = await freshDb();
    const plain = loadNetwork('sepolia', {});
    const plainUsdAt = createQuoteUsdAt(plain);
    expect(await plainUsdAt(asset(plain, 'USDC'), 1, db)).toEqual({
      priceRay: RAY,
      stale: false,
    });
    expect(await plainUsdAt(asset(plain, 'ETH'), 1, db)).toEqual({
      priceRay: fromDecimalString('1469.27', RAY),
      stale: false,
    });
  });

  it('prices a pool quote from its latest swap at or before the block', async () => {
    const db = await freshDb();
    await addPool(db, { sqrtRatio: Q128 / 3n, tick: 0n, updatedBlock: 30 });
    await addSwap(db, 10, 0, Q128 / 1_000_000n);
    await addSwap(db, 20, 4, Q128 / 2_000_000n);
    await addSwap(db, 20, 2, Q128 / 4_000_000n);
    await addSwap(db, 30, 0, Q128 / 3n);

    expect(await quoteUsdAt(strk, 15, db)).toEqual({
      priceRay: usdAt(Q128 / 1_000_000n),
      stale: false,
    });
    // Two swaps in block 20: the later transaction's state is the block's.
    expect(await quoteUsdAt(strk, 20, db)).toEqual({
      priceRay: usdAt(Q128 / 2_000_000n),
      stale: false,
    });
    expect(await quoteUsdAt(strk, 29, db)).toEqual({
      priceRay: usdAt(Q128 / 2_000_000n),
      stale: false,
    });
  });

  it('reports the pool state as stale while the pool has no swap yet', async () => {
    const db = await freshDb();
    // Seeded from the chain at block 5, before any swap was indexed.
    await addPool(db, { sqrtRatio: Q128 / 5_000_000n, tick: -32_000_000n, updatedBlock: 5 });
    expect(await quoteUsdAt(strk, 9, db)).toEqual({
      priceRay: usdAt(Q128 / 5_000_000n),
      stale: true,
    });
  });

  it('never reports a state set after the block', async () => {
    const db = await freshDb();
    await addPool(db, {
      initialSqrtRatio: Q128 / 6_000_000n,
      initialTick: 0n,
      createdBlock: 4,
      sqrtRatio: Q128 / 7_000_000n,
      tick: 0n,
      updatedBlock: 12,
    });
    await addSwap(db, 12, 0, Q128 / 7_000_000n);
    // Before the first swap: the initial state, stale; before the initialisation: nothing.
    expect(await quoteUsdAt(strk, 11, db)).toEqual({
      priceRay: usdAt(Q128 / 6_000_000n),
      stale: true,
    });
    expect(await quoteUsdAt(strk, 3, db)).toBeNull();
  });

  it('returns null when nothing is known about the pool', async () => {
    const db = await freshDb();
    expect(await quoteUsdAt(strk, 100, db)).toBeNull();
    await addPool(db);
    expect(await quoteUsdAt(strk, 100, db)).toBeNull();
  });

  it('rejects a misconfigured pool when it is built, not when it is asked', () => {
    // ETH priced against STRK, itself pool-priced: no static USD price to anchor it.
    const ETH = '0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7';
    const chained = resolveNetwork(
      {
        ...sepolia,
        quotes: sepolia.quotes.map((q): QuoteConfig => {
          if (q.symbol === 'STRK') return { ...q, usd: { source: 'pool', poolKey: REF_KEY } };
          if (q.symbol !== 'ETH') return q;
          const key = { ...REF_KEY, token0: ETH, token1: STRK };
          return { ...q, usd: { source: 'pool', poolKey: key } };
        }),
      },
      {},
    );
    expect(() => createQuoteUsdAt(chained)).toThrow(/ETH.*STRK/);
  });

  it('agrees with the handlers’ source on the same stored state', async () => {
    const db = await freshDb();
    await addPool(db, { sqrtRatio: Q128 / 9_000_000n, tick: 0n, updatedBlock: 50 });
    await addSwap(db, 50, 1, Q128 / 9_000_000n);
    const book = new PoolPriceBook(network);
    await book.load(db);
    const answer = await quoteUsdAt(strk, 50, db);
    expect(answer?.priceRay).toBe(createQuoteUsd(network, book)(STRK, 51));
  });
});
