/**
 * The Ekubo pools the indexer follows and their `pools` rows.
 *
 * Followed pools are the launch pools (one per token), the official stock entry pools and the
 * quote reference pools (both from the network config). Ekubo Core emits events for every pool
 * on the network, so each event's pool is looked up here, once per range.
 *
 * Pool ids are `poolId` from `@starkets/chain` (Poseidon of the pool key), as in `tokens` and
 * `pools`; Ekubo's own pool id is never used.
 */
import { type DecodedEvent, type Network, type PoolKey, poolId } from '@starkets/chain';
import {
  type DbTx,
  type PoolKind,
  pools,
  positionUpdates,
  swaps,
  tokens,
  ZERO_FELT,
} from '@starkets/db';
import { type AnyColumn, and, desc, eq, gt, isNull, or, type SQL, sql } from 'drizzle-orm';
import type { RangeEvent } from '../poller.ts';
import { LAUNCH_TOKEN_DECIMALS, quoteDecimals } from './valuation.ts';

type TokenLaunched = Extract<DecodedEvent, { kind: 'TokenLaunched' }>;

/** A followed pool, seen from the token it prices. */
export interface FollowedPool {
  poolId: string;
  key: PoolKey;
  kind: PoolKind;
  /** The priced token: the launch token, the stock, or the quote asset of a reference pool. */
  token: string;
  /** The token `token` is priced in. */
  quote: string;
  tokenIsToken0: boolean;
  tokenDecimals: number;
  quoteDecimals: number;
}

// Launcher constants: every launch pool has tick spacing 1000 and no extension.
const LAUNCH_TICK_SPACING = 1000n;
const BPS = 10_000n;

/**
 * The pool key the Launcher opens for a launch: the two tokens in address order, a fee of
 * `tax_bps / 10^4` as a 0.128 fraction (floored, as `tax_bps_to_pool_fee` computes it), tick
 * spacing 1000 and no extension.
 */
export function launchPoolKey(ev: TokenLaunched): PoolKey {
  const memeFirst = BigInt(ev.token) < BigInt(ev.quoteToken);
  return {
    token0: memeFirst ? ev.token : ev.quoteToken,
    token1: memeFirst ? ev.quoteToken : ev.token,
    fee: (BigInt(ev.taxBps) << 128n) / BPS,
    tickSpacing: LAUNCH_TICK_SPACING,
    extension: ZERO_FELT,
  };
}

export class PoolDirectory {
  readonly #network: Network;
  readonly #decimals: ReadonlyMap<string, number>;
  readonly #configured = new Map<string, FollowedPool>();
  /** Launch pools of the current range's launches, and every lookup made in the range. */
  #rangeLaunches = new Map<string, FollowedPool>();
  #cache = new Map<string, FollowedPool | null>();

  constructor(network: Network) {
    this.#network = network;
    this.#decimals = quoteDecimals(network);
    for (const stock of network.stocks) {
      this.#addConfigured('entry', stock.address, stock.entryPool);
    }
    for (const q of network.quotes) {
      if (q.kind === 'crypto' && q.usd.source === 'pool') {
        this.#addConfigured('reference', q.address, q.usd.poolKey);
      }
    }
  }

  /**
   * Starts a range: forgets cached lookups, and registers the pools of the range's launches.
   * A launch transaction swaps (the dev buy) before it emits TokenLaunched, so its pool must be
   * known before its events are handled.
   */
  beginRange(events: readonly RangeEvent[]): void {
    this.#cache = new Map();
    this.#rangeLaunches = new Map();
    for (const { ev } of events) {
      if (ev.kind !== 'TokenLaunched') continue;
      const key = launchPoolKey(ev);
      const pool = this.#launchPool(ev.token, ev.quoteToken, ev.memeIsToken0, key);
      this.#rangeLaunches.set(pool.poolId, pool);
    }
  }

  /** Forgets everything range-local, after a rollback. */
  reset(): void {
    this.#cache = new Map();
    this.#rangeLaunches = new Map();
  }

  /** The followed pool with `key`, or null when the indexer does not follow it. */
  async lookup(tx: DbTx, key: PoolKey): Promise<FollowedPool | null> {
    const id = poolId(key);
    const cached = this.#cache.get(id);
    if (cached !== undefined) return cached;
    const found =
      this.#configured.get(id) ?? this.#rangeLaunches.get(id) ?? (await this.#stored(tx, id, key));
    this.#cache.set(id, found);
    return found;
  }

  async #stored(tx: DbTx, id: string, key: PoolKey): Promise<FollowedPool | null> {
    const [row] = await tx
      .select({ token: tokens.address, quote: tokens.quote, memeIsToken0: tokens.memeIsToken0 })
      .from(tokens)
      .where(eq(tokens.poolId, id));
    return row === undefined ? null : this.#launchPool(row.token, row.quote, row.memeIsToken0, key);
  }

  #launchPool(token: string, quote: string, memeIsToken0: boolean, key: PoolKey): FollowedPool {
    return {
      poolId: poolId(key),
      key,
      kind: 'launch',
      token,
      quote,
      tokenIsToken0: memeIsToken0,
      tokenDecimals: LAUNCH_TOKEN_DECIMALS,
      quoteDecimals: this.#decimalsOf(quote, `the quote of launch token ${token}`),
    };
  }

  #addConfigured(kind: PoolKind, token: string, key: PoolKey): void {
    const tokenIsToken0 = key.token0 === token;
    const quote = tokenIsToken0 ? key.token1 : key.token0;
    const id = poolId(key);
    this.#configured.set(id, {
      poolId: id,
      key,
      kind,
      token,
      quote,
      tokenIsToken0,
      tokenDecimals: this.#decimalsOf(token, `a ${kind} pool token`),
      quoteDecimals: this.#decimalsOf(quote, `the quote of a ${kind} pool`),
    });
  }

  /**
   * Prices need exact decimals, which only the network config holds. A token outside it (a
   * quote enabled on chain but not yet configured) stops indexing rather than being guessed.
   */
  #decimalsOf(address: string, what: string): number {
    const decimals = this.#decimals.get(address);
    if (decimals === undefined) {
      throw new Error(
        `${what}, ${address}, is not a quote asset of ${this.#network.name}; add it to the network config`,
      );
    }
    return decimals;
  }
}

/** Adds the row of a followed pool if it has none; its state is set by the events. */
export async function ensurePool(
  tx: DbTx,
  pool: Pick<FollowedPool, 'poolId' | 'key' | 'kind'>,
): Promise<void> {
  await tx
    .insert(pools)
    .values({
      poolId: pool.poolId,
      token0: pool.key.token0,
      token1: pool.key.token1,
      fee: pool.key.fee,
      tickSpacing: pool.key.tickSpacing,
      extension: pool.key.extension,
      kind: pool.kind,
    })
    .onConflictDoNothing();
}

/**
 * Records PoolInitialized: the initial price, which is also the current state until the first
 * swap. Liquidity stays NULL: a fresh pool has none, and later deposits are not tracked here,
 * so `liquidity` is only ever the active liquidity a swap reported.
 */
export async function initializePool(
  tx: DbTx,
  id: string,
  tick: bigint,
  sqrtRatio: bigint,
  blockNumber: number,
): Promise<void> {
  await tx
    .update(pools)
    .set({
      initialSqrtRatio: sqrtRatio,
      initialTick: tick,
      createdBlock: blockNumber,
      sqrtRatio,
      tick,
      updatedBlock: blockNumber,
    })
    .where(eq(pools.poolId, id));
}

/** Records the pool state a swap left. */
export async function applySwapState(
  tx: DbTx,
  id: string,
  state: { sqrtRatio: bigint; tick: bigint; liquidity: bigint; blockNumber: number },
): Promise<void> {
  await tx
    .update(pools)
    .set({
      sqrtRatio: state.sqrtRatio,
      tick: state.tick,
      liquidity: state.liquidity,
      updatedBlock: state.blockNumber,
    })
    .where(eq(pools.poolId, id));
}

/** `column` of the pool's latest stored swap, in chain order; NULL if it has none. */
function latestSwap(column: AnyColumn): SQL {
  return sql`(select ${column} from ${swaps} where ${swaps.poolId} = ${pools.poolId}
    order by ${desc(swaps.blockNumber)}, ${desc(swaps.txIndex)}, ${desc(swaps.eventIndex)}
    limit 1)`;
}

/**
 * Rolls `pools` back to the stored events at or below `fork`. A PoolInitialized above the fork
 * is forgotten; a row nothing stored refers to any more (no launch, swap, position or
 * initialisation) is deleted unless its state predates the fork, which only a startup seed of a
 * pricing pool can be (see `reference-pools.ts`); and a pool whose state an orphaned event set
 * takes it from its latest stored swap, else its initial state. Pools left untouched since the
 * fork keep theirs.
 *
 * PoolInitialized has no raw table, so this relies on the poller's contract: `deleteAbove(fork)`
 * has already removed every raw row above `fork` before `rebuild(tx, fork)` runs.
 */
export async function rebuildPools(tx: DbTx, fork: number): Promise<void> {
  await tx
    .update(pools)
    .set({ initialSqrtRatio: null, initialTick: null, createdBlock: null })
    .where(gt(pools.createdBlock, fork));
  await tx.delete(pools).where(
    and(
      isNull(pools.createdBlock),
      or(isNull(pools.updatedBlock), gt(pools.updatedBlock, fork)),
      sql`not exists (select 1 from ${tokens} where ${tokens.poolId} = ${pools.poolId})`,
      sql`not exists (select 1 from ${swaps} where ${swaps.poolId} = ${pools.poolId})`,
      sql`not exists (select 1 from ${positionUpdates}
        where ${positionUpdates.poolId} = ${pools.poolId})`,
    ),
  );
  await tx
    .update(pools)
    .set({
      sqrtRatio: latestSwap(swaps.sqrtRatioAfter),
      tick: latestSwap(swaps.tickAfter),
      liquidity: latestSwap(swaps.liquidityAfter),
      updatedBlock: latestSwap(swaps.blockNumber),
    })
    .where(or(isNull(pools.updatedBlock), gt(pools.updatedBlock, fork)));
  await tx
    .update(pools)
    .set({
      sqrtRatio: sql`${pools.initialSqrtRatio}`,
      tick: sql`${pools.initialTick}`,
      updatedBlock: sql`${pools.createdBlock}`,
    })
    .where(isNull(pools.updatedBlock));
}
