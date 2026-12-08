/**
 * Startup seeding of the pools that price quotes (reference pools and stock entry pools).
 *
 * A pool initialised before indexing began has no PoolInitialized in range, so until its first
 * indexed swap the indexer would know no price for its quote and every range valuing that quote
 * would fail. Seeding reads the pool's state from Ekubo Core instead. A seeded row is recognised
 * by its state having no stored swap behind it, which is how `quoteUsdAt` flags it stale.
 */
import { FeltCursor, type Network, type PoolKey } from '@starkets/chain';
import { type Db, pools } from '@starkets/db';
import { inArray } from 'drizzle-orm';
import { applySwapState, ensurePool } from './handlers/pools.ts';
import { poolQuotes } from './pool-quote.ts';
import type { Rpc } from './rpc.ts';

/** An Ekubo pool's state as Core's views report it. */
export interface PoolState {
  sqrtRatio: bigint;
  tick: bigint;
  liquidity: bigint;
}

const hex = (v: bigint) => `0x${v.toString(16)}`;

/** The `PoolKey` struct as calldata: token0, token1, fee, tick_spacing, extension. */
function poolKeyCalldata(key: PoolKey): string[] {
  return [key.token0, key.token1, hex(key.fee), hex(key.tickSpacing), key.extension];
}

/**
 * The pool's state at the end of `blockNumber`, from Ekubo Core's `get_pool_price` (a
 * `PoolPrice { sqrt_ratio: u256, tick: i129 }`) and `get_pool_liquidity` (a u128), as listed in
 * Core's ABI on mainnet and Sepolia. Null when the pool is not initialised (sqrt ratio 0).
 */
export async function readPoolState(
  rpc: Rpc,
  network: Network,
  key: PoolKey,
  blockNumber: number,
): Promise<PoolState | null> {
  const calldata = poolKeyCalldata(key);
  const view = async (entrypoint: string) =>
    new FeltCursor(
      entrypoint,
      'data',
      await rpc.call({ contract: network.ekubo.core, entrypoint, calldata, blockNumber }),
    );
  const price = await view('get_pool_price');
  const sqrtRatio = price.readU256();
  const tick = price.readI129();
  price.end();
  if (sqrtRatio === 0n) return null;
  const liq = await view('get_pool_liquidity');
  const liquidity = liq.readU128();
  liq.end();
  return { sqrtRatio, tick, liquidity };
}

/**
 * Seeds every pool that prices a quote and has no stored state, with its state at the end of
 * `blockNumber`, which must be the indexed cursor: the poller prices the next block onwards from
 * it, and a rollback below it discards it (see `rebuildPools`). Main calls this at startup,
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
    const state = await readPoolState(rpc, network, pq.poolKey, blockNumber);
    if (state === null) continue;
    await db.transaction(async (tx) => {
      await ensurePool(tx, { poolId: pq.poolId, key: pq.poolKey, kind: pq.poolKind });
      await applySwapState(tx, pq.poolId, { ...state, blockNumber });
    });
    seeded.push(pq.poolId);
  }
  return seeded;
}
