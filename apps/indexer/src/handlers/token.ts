/**
 * LaunchToken ERC20 transfers: the raw row and the balance deltas. The decoder yields
 * `Transfer` only for launch tokens, and names the token only through the emitter.
 */
import { transfers } from '@starkets/db';
import type { Handler } from '../poller.ts';
import { applyTransfer, rebuildBalances } from './balances.ts';
import { rawColumns } from './raw.ts';

export function createTokenHandler(): Handler {
  return {
    // Launch tokens are followed by the poller itself.
    addresses: () => [],

    async handle(tx, ev, meta) {
      if (ev.kind !== 'Transfer') return;
      const inserted = await tx
        .insert(transfers)
        .values({
          ...rawColumns(meta),
          token: ev.emitter,
          from: ev.from,
          to: ev.to,
          amount: ev.value,
        })
        .onConflictDoNothing()
        .returning({ txHash: transfers.txHash });
      if (inserted.length > 0) await applyTransfer(tx, ev.emitter, ev.from, ev.to, ev.value);
    },

    async rebuild(tx) {
      await rebuildBalances(tx);
    },
  };
}
