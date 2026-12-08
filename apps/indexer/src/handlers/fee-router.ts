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
  // Set when a rollback orphaned the stored state; the next range with events refreshes it.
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
     * `protocol_config` is read from the chain, not derived, so it cannot be rebuilt from raw
     * rows. A row read above the fork describes a state the chain may no longer have: it is
     * dropped (startup seeding restores a missing row) and re-read with the next range.
     */
    async rebuild(tx, fromBlock) {
      pending = null;
      const dropped = await tx
        .delete(protocolConfig)
        .where(
          and(eq(protocolConfig.network, network.name), gt(protocolConfig.updatedBlock, fromBlock)),
        )
        .returning({ network: protocolConfig.network });
      if (dropped.length > 0) stale = true;
    },
  };
}
