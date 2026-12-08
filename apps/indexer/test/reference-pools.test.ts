/**
 * Startup seeding of the pools that price quotes, for pools initialised before indexing began.
 */
import {
  NETWORK_CONFIGS,
  type Network,
  type PoolKey,
  poolId,
  type QuoteConfig,
  resolveNetwork,
} from '@starkets/chain';
import { type ClosableDb, createTestDb, pools, ZERO_FELT } from '@starkets/db';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { rebuildPools } from '../src/handlers/pools.ts';
import { PoolPriceBook } from '../src/pool-price-book.ts';
import { poolQuotes, poolQuoteUsdRay } from '../src/pool-quote.ts';
import { quoteUsdAt } from '../src/quote-usd-at.ts';
import { seedPricingPools } from '../src/reference-pools.ts';
import { createRpc } from '../src/rpc.ts';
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

const SQRT = 2n ** 128n / 4_000_000n;
const TICK = -30_403_000n;
const LIQUIDITY = 123_456_789_000_000_000_000n;
const KEY_FELTS = [STRK, USDC, felt(REF_KEY.fee), felt(1000), ZERO_FELT];

const dbs: ClosableDb[] = [];
afterEach(async () => {
  await Promise.all(dbs.splice(0).map((db) => db.close()));
});

const asFelt = (v: string) => felt(BigInt(v));

/** A chain whose Ekubo Core answers for the reference pool with `sqrt` (0: uninitialised). */
function chainServing(sqrt: bigint) {
  const chain = new FakeChain(network.deploymentBlock - 1);
  chain.addEmptyBlocks(5);
  const asked: { entrypoint: string; calldata: readonly string[]; block: number }[] = [];
  chain.onCall(network.ekubo.core, 'get_pool_price', (calldata, block) => {
    asked.push({ entrypoint: 'get_pool_price', calldata: calldata.map(asFelt), block });
    return [...u256(sqrt), ...i129(sqrt === 0n ? 0n : TICK)];
  });
  chain.onCall(network.ekubo.core, 'get_pool_liquidity', (calldata, block) => {
    asked.push({ entrypoint: 'get_pool_liquidity', calldata: calldata.map(asFelt), block });
    return [felt(sqrt === 0n ? 0n : LIQUIDITY)];
  });
  const rpc = createRpc('http://rpc.test', { fetch: chain.fetch, sleep: async () => {} });
  return { chain, rpc, asked };
}

async function freshDb(): Promise<ClosableDb> {
  const db = await createTestDb();
  dbs.push(db);
  return db;
}

const poolRow = async (db: ClosableDb) =>
  (await db.select().from(pools).where(eq(pools.poolId, REF_ID)))[0];

describe('seedPricingPools', () => {
  it('stores the current price, tick and liquidity of a pool with no state', async () => {
    const { chain, rpc, asked } = chainServing(SQRT);
    const db = await freshDb();
    const at = chain.head - 1;

    expect(await seedPricingPools(db, rpc, network, at)).toEqual([REF_ID]);
    expect(asked).toEqual([
      { entrypoint: 'get_pool_price', calldata: KEY_FELTS, block: at },
      { entrypoint: 'get_pool_liquidity', calldata: KEY_FELTS, block: at },
    ]);
    expect(await poolRow(db)).toMatchObject({
      kind: 'reference',
      token0: STRK,
      token1: USDC,
      sqrtRatio: SQRT,
      tick: TICK,
      liquidity: LIQUIDITY,
      updatedBlock: at,
      // Not seen initialised: the seed is the only state, and no swap backs it yet.
      initialSqrtRatio: null,
      createdBlock: null,
    });
  });

  it('feeds the price book, and the API reports the seeded price as stale', async () => {
    const { chain, rpc } = chainServing(SQRT);
    const db = await freshDb();
    await seedPricingPools(db, rpc, network, chain.head);

    const book = new PoolPriceBook(network);
    await book.load(db);
    expect(book.latest(REF_ID)).toBe(SQRT);
    expect(await quoteUsdAt(strkPool.quote, chain.head, db, network)).toEqual({
      priceRay: poolQuoteUsdRay(strkPool, SQRT),
      stale: true,
    });
  });

  it('leaves a pool that already has state alone', async () => {
    const { chain, rpc, asked } = chainServing(SQRT);
    const db = await freshDb();
    await seedPricingPools(db, rpc, network, chain.head - 2);
    asked.length = 0;

    expect(await seedPricingPools(db, rpc, network, chain.head)).toEqual([]);
    expect(asked).toEqual([]);
    expect((await poolRow(db))?.updatedBlock).toBe(chain.head - 2);
  });

  it('skips a pool Ekubo has not initialised', async () => {
    const { chain, rpc } = chainServing(0n);
    const db = await freshDb();
    expect(await seedPricingPools(db, rpc, network, chain.head)).toEqual([]);
    expect(await poolRow(db)).toBeUndefined();
  });

  it('keeps a seeded pool through a rollback above the seed, and drops it below', async () => {
    const { chain, rpc } = chainServing(SQRT);
    const db = await freshDb();
    const seededAt = chain.head - 2;
    await seedPricingPools(db, rpc, network, seededAt);

    await db.transaction((tx) => rebuildPools(tx, seededAt));
    expect(await poolRow(db)).toMatchObject({ sqrtRatio: SQRT, updatedBlock: seededAt });
    // A fork below the seed block voids the seeded state; the next start seeds again.
    await db.transaction((tx) => rebuildPools(tx, seededAt - 1));
    expect(await poolRow(db)).toBeUndefined();
  });
});
