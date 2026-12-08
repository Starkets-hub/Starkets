import type { EventMeta } from '../poller.ts';

/** The columns every raw event row starts with (see `eventColumns` in the schema). */
export function rawColumns(meta: EventMeta) {
  return {
    txHash: meta.txHash,
    eventIndex: meta.eventIndex,
    txIndex: meta.txIndex,
    blockNumber: meta.blockNumber,
    ts: meta.blockTimestamp,
  };
}
