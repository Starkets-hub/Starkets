/**
 * Ekubo Core and Positions NFT events in followed pools: pool initialisation, swaps, and the
 * liquidity and owners of Positions NFTs. Events of every other pool are ignored.
 */
import type { PoolKey } from '@starkets/chain';
import type { DbTx } from '@starkets/db';
import type { Handler, RangeEvent } from '../poller.ts';
import { rebuildCandles } from './candles-rebuild.ts';
import type { HandlerDeps } from './deps.ts';
import { ensurePool, initializePool, PoolDirectory, rebuildPools } from './pools.ts';
import {
  isKnownPosition,
  rebuildPositions,
  recordPositionTransfer,
  recordPositionUpdate,
} from './positions.ts';
import { recordSwap } from './swaps.ts';

export function createEkuboHandler(deps: HandlerDeps): Handler {
  const { network, quoteUsdRay } = deps;
  const directory = new PoolDirectory(network);
  // Pools of the positions the range updates: a Positions NFT is minted (transferred from
  // 0x0) just before its first deposit, so its first transfer precedes its PositionUpdated.
  let rangePositions = new Map<bigint, PoolKey>();

  /** A position in a launch or entry pool; reference pools only price quotes. */
  async function followsPosition(tx: DbTx, positionId: bigint): Promise<boolean> {
    if (await isKnownPosition(tx, positionId)) return true;
    const key = rangePositions.get(positionId);
    if (key === undefined) return false;
    const pool = await directory.lookup(tx, key);
    return pool !== null && pool.kind !== 'reference';
  }

  return {
    addresses: () => [network.ekubo.core, network.ekubo.positionsNft],

    async prepare(events: readonly RangeEvent[]) {
      directory.beginRange(events);
      rangePositions = new Map();
      for (const { ev } of events) {
        if (ev.kind === 'PositionUpdated' && ev.locker === network.ekubo.positions) {
          rangePositions.set(ev.salt, ev.poolKey);
        }
      }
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
          if (pool !== null) await recordSwap(tx, pool, ev, meta, quoteUsdRay);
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
          if (!(await followsPosition(tx, ev.tokenId))) return;
          const transfer = { positionId: ev.tokenId, from: ev.from, to: ev.to };
          await recordPositionTransfer(tx, transfer, meta);
          return;
        }
        default:
          return;
      }
    },

    async rebuild(tx, fromBlock) {
      directory.reset();
      rangePositions = new Map();
      await rebuildPools(tx, fromBlock);
      await rebuildPositions(tx);
      await rebuildCandles(tx, network);
    },
  };
}
