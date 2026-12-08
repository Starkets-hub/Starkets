/**
 * The handlers' view of the pools that price quotes, kept in memory because handlers price
 * synchronously inside a range's transaction.
 *
 * Definition, stated here only: the USD price of a pool-priced quote for an event comes from
 * the latest swap of its pool at or before that event in chain order (block, tx_index,
 * event_index); before the pool's first stored swap, from its stored `pools` state. The price
 * therefore does not depend on how the chain is cut into ranges, and a restarted, retried or
 * rolled-back run prices every event exactly as one straight run would.
 *
 * How the book keeps to it:
 * - handlers see a range's events in chain order, and the Ekubo handler `observe`s each swap of
 *   a tracked pool as it stores it, so the latest observation is at or before the event priced;
 * - `beginRange` runs in each attempt's `prepare` and drops what an earlier, uncommitted attempt
 *   at the same blocks observed, since a retry may see a different chain;
 * - `load` reads the committed state: at process start, and inside every rollback after the
 *   pools are rebuilt.
 */

import type { Network } from '@starkets/chain';
import { type Db, type DbTx, pools, swaps } from '@starkets/db';
import { type PoolQuote, poolQuotes } from '@starkets/market';
import { desc, eq, inArray } from 'drizzle-orm';

interface Observation {
  blockNumber: number;
  sqrtRatio: bigint;
}

export class PoolPriceBook {
  readonly quotes: readonly PoolQuote[];
  readonly #tracked: ReadonlySet<string>;
  /** Per pool, the latest committed sqrt ratio as of the last `load` or `beginRange`. */
  #committed = new Map<string, bigint>();
  /** Per pool, the swaps observed since then, in chain order. */
  #pending = new Map<string, Observation[]>();
  #loaded = false;

  constructor(network: Network) {
    this.quotes = poolQuotes(network);
    this.#tracked = new Set(this.quotes.map((q) => q.poolId));
  }

  /**
   * Replaces everything with the committed state: each tracked pool's latest stored swap, else
   * its `pools` state (a PoolInitialized, or a startup seed), else nothing.
   */
  async load(db: Db | DbTx): Promise<void> {
    const committed = new Map<string, bigint>();
    for (const id of this.#tracked) {
      const [swap] = await db
        .select({ sqrtRatio: swaps.sqrtRatioAfter })
        .from(swaps)
        .where(eq(swaps.poolId, id))
        .orderBy(desc(swaps.blockNumber), desc(swaps.txIndex), desc(swaps.eventIndex))
        .limit(1);
      if (swap !== undefined) committed.set(id, swap.sqrtRatio);
    }
    const missing = [...this.#tracked].filter((id) => !committed.has(id));
    if (missing.length > 0) {
      const rows = await db
        .select({ poolId: pools.poolId, sqrtRatio: pools.sqrtRatio })
        .from(pools)
        .where(inArray(pools.poolId, missing));
      for (const r of rows) if (r.sqrtRatio !== null) committed.set(r.poolId, r.sqrtRatio);
    }
    this.#committed = committed;
    this.#pending = new Map();
    this.#loaded = true;
  }

  /**
   * Starts an attempt at the range beginning at `fromBlock`. Every block below it is committed
   * (the poller starts a range at the cursor plus one), so observations there become the
   * committed state; observations at or above it belong to an attempt that did not commit.
   */
  beginRange(fromBlock: number): void {
    for (const [id, seen] of this.#pending) {
      const kept = seen.filter((o) => o.blockNumber < fromBlock).at(-1);
      if (kept !== undefined) this.#committed.set(id, kept.sqrtRatio);
    }
    this.#pending = new Map();
  }

  /** Records a swap of `poolId` as the handlers store it; other pools are ignored. */
  observe(poolId: string, blockNumber: number, sqrtRatio: bigint): void {
    if (!this.#tracked.has(poolId)) return;
    const seen = this.#pending.get(poolId);
    if (seen === undefined) this.#pending.set(poolId, [{ blockNumber, sqrtRatio }]);
    else seen.push({ blockNumber, sqrtRatio });
  }

  /** The latest sqrt ratio of `poolId` (see the definition above), or null when none is known. */
  latest(poolId: string): bigint | null {
    if (!this.#loaded) {
      throw new Error('the pool price book must load the committed state before indexing');
    }
    return this.#pending.get(poolId)?.at(-1)?.sqrtRatio ?? this.#committed.get(poolId) ?? null;
  }
}
