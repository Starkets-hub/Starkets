/**
 * FeeRouter events: USDC splits, buyback burns and fee wallet changes as raw rows, and the
 * router's state in `protocol_config` whenever a range changes it.
 */
import type { DecodedKind } from '@starkets/chain';
import { buybackBurns, feeWallets, protocolConfig, protocolSplits } from '@starkets/db';
import { and, eq, gt } from 'drizzle-orm';
import type { Handler, RangeEvent } from '../poller.ts';
import type { Rpc } from '../rpc.ts';
import type { HandlerDeps } from './deps.ts';
import { type ProtocolState, readProtocolState, writeProtocolConfig } from './protocol-config.ts';
import { rawColumns } from './raw.ts';

/**
 * Events after which the FeeRouter's views must be read again. A split adds to the treasury
 * inflow on every fee, not only when the stage advances.
 */
const CONFIG_KINDS: ReadonlySet<DecodedKind> = new Set<DecodedKind>([
  'Split',
  'FeeWalletsUpdated',
  'StageAdvanced',
  'PlatformTokenSet',
]);

export function createFeeRouterHandler(deps: HandlerDeps): Handler {
  const { network } = deps;
  // State read at the range end in `prepare`, written with the range's first event.
  let pending: { state: ProtocolState; blockNumber: number } | null = null;
  // State read at the fork before a rollback that drops the stored row, restored by `rebuild`.
  let atFork: { state: ProtocolState; blockNumber: number } | null = null;
  // Set when a rollback dropped the stored state without one read at the fork to restore (a
  // rebuild without `prepareRollback`); the next range with events reads it again.
  let stale = false;

  return {
    addresses: () => [network.feeRouter],

    async prepare(events: readonly RangeEvent[], rpc: Rpc, range) {
      pending = null;
      if (events.length === 0) return;
      if (!stale && !events.some(({ ev }) => CONFIG_KINDS.has(ev.kind))) return;
      // Read at the range end: the row then holds the state the committed cursor stands on.
      pending = { state: await readProtocolState(rpc, network, range.to), blockNumber: range.to };
    },

    async handle(tx, ev, meta) {
      if (pending !== null) {
        await writeProtocolConfig(tx, network, pending.state, pending.blockNumber);
        pending = null;
        stale = false;
      }
      switch (ev.kind) {
        case 'Split':
          await tx
            .insert(protocolSplits)
            .values({
              ...rawColumns(meta),
              stage: ev.stage,
              buyback: ev.buyback,
              treasury: ev.treasury,
              growth: ev.growth,
            })
            .onConflictDoNothing();
          return;
        case 'BuybackBurned':
          await tx
            .insert(buybackBurns)
            .values({
              ...rawColumns(meta),
              token: ev.token,
              tokenIn: ev.tokenIn,
              amountIn: ev.amountIn,
              burned: ev.burned,
            })
            .onConflictDoNothing();
          return;
        case 'FeeWalletsUpdated':
          await tx
            .insert(feeWallets)
            .values({ ...rawColumns(meta), treasury: ev.treasury, growth: ev.growth })
            .onConflictDoNothing();
          return;
        default:
          return;
      }
    },

    /**
     * Reads the state at the fork when the stored row was read above it, so `rebuild` can put
     * the fork's state in its place at once: `/v1/protocol` never goes without a row.
     */
    async prepareRollback(db, rpc, fork) {
      atFork = null;
      const [row] = await db
        .select({ updatedBlock: protocolConfig.updatedBlock })
        .from(protocolConfig)
        .where(eq(protocolConfig.network, network.name));
      if (row === undefined || row.updatedBlock <= fork) return;
      atFork = { state: await readProtocolState(rpc, network, fork), blockNumber: fork };
    },

    /**
     * `protocol_config` is read from the chain, not derived, so it cannot be rebuilt from raw
     * rows. A row read above the fork describes a state the chain may no longer have: it is
     * replaced by the state `prepareRollback` read at the fork. Without one, it is dropped and
     * read again with the next range that has events (startup seeding restores a missing row).
     */
    async rebuild(tx, fromBlock) {
      pending = null;
      const restore = atFork?.blockNumber === fromBlock ? atFork : null;
      atFork = null;
      const dropped = await tx
        .delete(protocolConfig)
        .where(
          and(eq(protocolConfig.network, network.name), gt(protocolConfig.updatedBlock, fromBlock)),
        )
        .returning({ network: protocolConfig.network });
      if (dropped.length === 0) return;
      if (restore === null) {
        stale = true;
        return;
      }
      await writeProtocolConfig(tx, network, restore.state, restore.blockNumber);
      stale = false;
    },
  };
}
