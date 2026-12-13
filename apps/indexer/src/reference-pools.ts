/**
 * Startup seeding of the pools that price quotes (reference pools and stock entry pools).
 *
 * A pool initialised before indexing began has no PoolInitialized in range, so until its first
 * indexed swap the indexer would know no price for its quote and every range valuing that quote
 * would fail. Seeding reads the pool's state from Ekubo Core at the indexed cursor and records
 * it exactly as a PoolInitialized at that block would be recorded: as the pool's initial and
 * current state. A rollback then treats it like any other initialisation, keeping it for every
 * fork at or above the seed block and falling back to it when the swaps after it are dropped.
 * A fork below it discards it, so the rollback seeds the pool again at the fork
 * (`pricingSeedsAtFork`, `reseedPricingPools`).
 * The seeded state is exact until the pool's next swap, which the indexer stores, so the
 * handlers and the API both price from it (see `quote-usd-at.ts` in `@starkets/market`).
 */
import { FeltCursor, type Network, type PoolKey } from '@starkets/chain';
import { type Db, type DbTx, pools } from '@starkets/db';
import { type PoolQuote, poolQuotes } from '@starkets/market';
import { and, gt, inArray } from 'drizzle-orm';
import { ensurePool, initializePool } from './handlers/pools.ts';
import type { Rpc } from './rpc.ts';

/** An Ekubo pool's price as Core's `get_pool_price` reports it. */
export interface PoolPrice {
  sqrtRatio: bigint;
  tick: bigint;
}

const hex = (v: bigint) => `0x${v.toString(16)}`;

/** The `PoolKey` struct as calldata: token0, token1, fee, tick_spacing, extension. */
function poolKeyCalldata(key: PoolKey): string[] {
  return [key.token0, key.token1, hex(key.fee), hex(key.tickSpacing), key.extension];
}

/**
 * The pool's price at the end of `blockNumber`, from Ekubo Core's `get_pool_price`, a
 * `PoolPrice { sqrt_ratio: u256, tick: i129 }` as listed in Core's ABI on mainnet and Sepolia.
 * Null when the pool is not initialised (sqrt ratio 0). Liquidity is not read: `pools.liquidity`
 * only ever holds the active liquidity a swap reported, as after a PoolInitialized.
 */
export async function readPoolPrice(
  rpc: Rpc,
  network: Network,
  key: PoolKey,
  blockNumber: number,
): Promise<PoolPrice | null> {
  const c = new FeltCursor(
    'get_pool_price',
    'data',
    await rpc.call({
      contract: network.ekubo.core,
      entrypoint: 'get_pool_price',
      calldata: poolKeyCalldata(key),
      blockNumber,
    }),
  );
  const sqrtRatio = c.readU256();
  const tick = c.readI129();
  c.end();
  return sqrtRatio === 0n ? null : { sqrtRatio, tick };
}

/**
 * Seeds every pool that prices a quote and has no stored state, with its state at the end of
 * `blockNumber`, which must be the indexed cursor: the poller prices the next block onwards from
 * it, and only a rollback below it discards it (see `rebuildPools`). Main calls this at startup,
 * before loading the price book; a pool Ekubo has not initialised is skipped. Returns the ids
 * of the pools it seeded.
 */
export async function seedPricingPools(
  db: Db,
  rpc: Rpc,
  network: Network,
  blockNumber: number,
): Promise<string[]> {
  const pricing = poolQuotes(network);
  if (pricing.length === 0) return [];
  const rows = await db
    .select({ poolId: pools.poolId, sqrtRatio: pools.sqrtRatio })
    .from(pools)
    .where(
      inArray(
        pools.poolId,
        pricing.map((pq) => pq.poolId),
      ),
    );
  const withState = new Set(rows.filter((r) => r.sqrtRatio !== null).map((r) => r.poolId));
  const seeded: string[] = [];
  for (const pq of pricing) {
    if (withState.has(pq.poolId)) continue;
    const price = await readPoolPrice(rpc, network, pq.poolKey, blockNumber);
    if (price === null) continue;
    await db.transaction((tx) => recordSeed(tx, { pq, price }, blockNumber));
    seeded.push(pq.poolId);
  }
  return seeded;
}

/** A pricing pool's state read from Ekubo Core, to record as its seed. */
export interface PoolSeed {
  pq: PoolQuote;
  price: PoolPrice;
}

/** Records `seed` exactly as a PoolInitialized at `blockNumber` would be recorded. */
async function recordSeed(tx: DbTx, seed: PoolSeed, blockNumber: number): Promise<void> {
  const { pq, price } = seed;
  await ensurePool(tx, { poolId: pq.poolId, key: pq.poolKey, kind: pq.poolKind });
  await initializePool(tx, pq.poolId, price.tick, price.sqrtRatio, blockNumber);
}

/**
 * Before a rollback to `fork`: the state at `fork` of every pricing pool whose initial state (a
 * seed or a PoolInitialized) lies above it. `rebuildPools` discards that state, and with it the
 * pool's only price, since no swap can precede its initialisation; `reseedPricingPools` puts
 * the state at the fork in its place, so the price book still prices the quote. A pool Ekubo
 * had not initialised at `fork` is left out, as at startup.
 */
export async function pricingSeedsAtFork(
  db: Db,
  rpc: Rpc,
  network: Network,
  fork: number,
): Promise<PoolSeed[]> {
  const pricing = poolQuotes(network);
  if (pricing.length === 0) return [];
  const rows = await db
    .select({ poolId: pools.poolId })
    .from(pools)
    .where(
      and(
        inArray(
          pools.poolId,
          pricing.map((pq) => pq.poolId),
        ),
        gt(pools.createdBlock, fork),
      ),
    );
  const dropped = new Set(rows.map((r) => r.poolId));
  const seeds: PoolSeed[] = [];
  for (const pq of pricing) {
    if (!dropped.has(pq.poolId)) continue;
    const price = await readPoolPrice(rpc, network, pq.poolKey, fork);
    if (price !== null) seeds.push({ pq, price });
  }
  return seeds;
}

/**
 * Inside the rollback to `fork`, after `rebuildPools`: records each seed read by
 * `pricingSeedsAtFork` at the fork, for a pool the rebuild left without state.
 */
export async function reseedPricingPools(
  tx: DbTx,
  seeds: readonly PoolSeed[],
  fork: number,
): Promise<void> {
  if (seeds.length === 0) return;
  const rows = await tx
    .select({ poolId: pools.poolId, sqrtRatio: pools.sqrtRatio })
    .from(pools)
    .where(
      inArray(
        pools.poolId,
        seeds.map((s) => s.pq.poolId),
      ),
    );
  const withState = new Set(rows.filter((r) => r.sqrtRatio !== null).map((r) => r.poolId));
  for (const seed of seeds) {
    if (!withState.has(seed.pq.poolId)) await recordSeed(tx, seed, fork);
  }
}
