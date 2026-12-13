/**
 * Ekubo Core and Positions NFT events: pool initialisation, swaps and liquidity changes in
 * followed pools (events of every other pool are ignored), and every Positions NFT transfer.
 */

import { poolQuotes } from '@starkets/market';
import type { BlockRange, Handler, RangeEvent } from '../poller.ts';
import { type PoolSeed, pricingSeedsAtFork, reseedPricingPools } from '../reference-pools.ts';
import { rebuildCandles } from './candles-rebuild.ts';
import type { HandlerDeps } from './deps.ts';
import { ensurePool, initializePool, PoolDirectory, rebuildPools } from './pools.ts';
import { rebuildPositions, recordPositionTransfer, recordPositionUpdate } from './positions.ts';
import { recordSwap } from './swaps.ts';

export function createEkuboHandler(deps: HandlerDeps): Handler {
  const { network, quoteUsdRay, poolPrices } = deps;
  if (poolPrices === undefined && poolQuotes(network).length > 0) {
    throw new Error(
      `${network.name} prices quotes from pools: the Ekubo handler needs the pool price book`,
    );
  }
  const directory = new PoolDirectory(network);
  // Pricing pool states read at the fork before a rollback, for `rebuild` to seed again.
  let seedsAtFork: { fork: number; seeds: PoolSeed[] } | null = null;

  return {
    addresses: () => [network.ekubo.core, network.ekubo.positionsNft],

    async prepare(events: readonly RangeEvent[], _rpc, range: BlockRange) {
      directory.beginRange(events);
      poolPrices?.beginRange(range.from);
    },

    async handle(tx, ev, meta) {
      switch (ev.kind) {
        case 'PoolInitialized': {
          const pool = await directory.lookup(tx, ev.poolKey);
          if (pool === null) return;
          await ensurePool(tx, pool);
          await initializePool(tx, pool.poolId, ev.initialTick, ev.sqrtRatio, meta.blockNumber);
          return;
        }
        case 'EkuboSwapped': {
          const pool = await directory.lookup(tx, ev.poolKey);
          if (pool === null) return;
          await recordSwap(tx, pool, ev, meta, quoteUsdRay);
          poolPrices?.observe(pool.poolId, meta.blockNumber, ev.sqrtRatioAfter);
          return;
        }
        case 'PositionUpdated': {
          // Only Ekubo Positions uses the NFT id as the salt; other lockers' salts mean nothing.
          if (ev.locker !== network.ekubo.positions) return;
          const pool = await directory.lookup(tx, ev.poolKey);
          if (pool === null || pool.kind === 'reference') return;
          await ensurePool(tx, pool);
          const change = {
            positionId: ev.salt,
            poolId: pool.poolId,
            lowerTick: ev.bounds.lower,
            upperTick: ev.bounds.upper,
            liquidityDelta: ev.liquidityDelta,
          };
          await recordPositionUpdate(tx, change, meta);
          return;
        }
        case 'NftTransfer': {
          // Stored whatever the pool: a mint precedes the position's first PositionUpdated,
          // possibly in an earlier range, so filtering by pool would make the stored owners
          // depend on where ranges are cut.
          const transfer = { positionId: ev.tokenId, from: ev.from, to: ev.to };
          await recordPositionTransfer(tx, transfer, meta);
          return;
        }
        default:
          return;
      }
    },

    async prepareRollback(db, rpc, fork) {
      // Cleared first, so a read that fails leaves no other fork's seeds behind.
      seedsAtFork = null;
      seedsAtFork = { fork, seeds: await pricingSeedsAtFork(db, rpc, network, fork) };
    },

    async rebuild(tx, fromBlock) {
      directory.reset();
      await rebuildPools(tx, fromBlock);
      // A pricing pool seeded above the fork lost its only price: seed it again at the fork,
      // before the book loads, so the next valued swap still finds a price.
      if (seedsAtFork?.fork === fromBlock)
        await reseedPricingPools(tx, seedsAtFork.seeds, fromBlock);
      seedsAtFork = null;
      await poolPrices?.load(tx);
      await rebuildPositions(tx);
      await rebuildCandles(tx, network);
    },
  };
}
