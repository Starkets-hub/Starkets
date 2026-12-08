/**
 * QuoteRegistry changes that take effect: an executed config (the full config) and the
 * emergency enable switch. Proposals and cancellations change nothing live, so they are skipped.
 */
import { quoteConfigs } from '@starkets/db';
import type { Handler } from '../poller.ts';
import type { HandlerDeps } from './deps.ts';
import { rawColumns } from './raw.ts';

export function createQuoteRegistryHandler(deps: HandlerDeps): Handler {
  return {
    addresses: () => [deps.network.quoteRegistry],

    async handle(tx, ev, meta) {
      if (ev.kind === 'QuoteExecuted') {
        await tx
          .insert(quoteConfigs)
          .values({
            ...rawColumns(meta),
            token: ev.token,
            event: 'executed',
            startTick: ev.config.startTick,
            isStock: ev.config.isStock,
            enabled: ev.config.enabled,
          })
          .onConflictDoNothing();
      } else if (ev.kind === 'QuoteEnabled') {
        await tx
          .insert(quoteConfigs)
          .values({ ...rawColumns(meta), token: ev.token, event: 'enabled', enabled: ev.enabled })
          .onConflictDoNothing();
      }
    },

    async rebuild() {},
  };
}
