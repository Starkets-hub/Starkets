/**
 * Who traded in a swap transaction. A direct trade is sent by the trader's own account, so the
 * trader is the transaction's `sender_address`. A gasless trade is a SNIP-9 outside execution:
 * a relayer (such as the AVNU paymaster) sends the transaction from its own account, calling
 * `execute_from_outside_v2` (or v1 `execute_from_outside`) on the trader's account, which then
 * makes the trade. There the sender is the relayer, and the trader is the target of that call.
 *
 * The relayer's account is a Cairo 1 account, whose `__execute__` calldata is the multicall
 * `[n_calls, (to, selector, data_len, data...) * n_calls]`. Only that layout is read. Anything
 * else (a Cairo 0 account's layout, a truncated or padded list, a value that is not a felt)
 * names the sender, and nothing here ever throws: a transaction the indexer cannot read must
 * not halt it.
 */
import { normalizeAddress, selectorOf } from '@starkets/chain';
import type { TransactionOrigin } from './rpc.ts';

/**
 * The SNIP-9 entry points an account exposes for outside execution: v2 and v1, as starknet.js
 * names them when it builds an outside execution call.
 */
export const OUTSIDE_EXECUTION_ENTRYPOINTS = ['execute_from_outside_v2', 'execute_from_outside'];

const OUTSIDE_EXECUTION_SELECTORS: ReadonlySet<string> = new Set(
  OUTSIDE_EXECUTION_ENTRYPOINTS.map(selectorOf),
);

/** The part of a transaction that names its trader, small enough to cache per hash. */
export interface SwapOrigin {
  /** `sender_address`, or null for kinds without one (L1 handlers). */
  sender: string | null;
  /** Distinct targets of the top-level outside execution calls, in calldata order. */
  outsideTargets: readonly string[];
}

/** A felt as `0x` plus 64 lowercase hex digits, or null when `v` is not one. */
function feltOrNull(v: string | undefined): string | null {
  if (v === undefined) return null;
  try {
    return normalizeAddress(v);
  } catch {
    return null;
  }
}

/** A felt read as a count, or null when it is not one that fits `limit`. */
function countOrNull(v: string | undefined, limit: number): number | null {
  const f = feltOrNull(v);
  if (f === null) return null;
  const n = BigInt(f);
  return n <= BigInt(limit) ? Number(n) : null;
}

/**
 * The targets (`to`) of the top-level outside execution calls in Cairo 1 multicall calldata,
 * in calldata order, or null when the calldata is not exactly that layout.
 */
export function outsideExecutionTargets(calldata: readonly string[] | null): string[] | null {
  if (calldata === null) return null;
  // Each call takes at least three felts, which bounds the count before the loop trusts it.
  const n = countOrNull(calldata[0], Math.floor((calldata.length - 1) / 3));
  if (n === null) return null;
  const targets: string[] = [];
  let at = 1;
  for (let i = 0; i < n; i++) {
    const to = feltOrNull(calldata[at]);
    const selector = feltOrNull(calldata[at + 1]);
    const dataLen = countOrNull(calldata[at + 2], calldata.length - (at + 3));
    if (to === null || selector === null || dataLen === null) return null;
    if (OUTSIDE_EXECUTION_SELECTORS.has(selector)) targets.push(to);
    at += 3 + dataLen;
  }
  return at === calldata.length ? targets : null;
}

/** Reads what names the trader from a transaction; never throws. */
export function swapOrigin(tx: TransactionOrigin): SwapOrigin {
  const targets = tx.sender === null ? null : outsideExecutionTargets(tx.calldata);
  return { sender: tx.sender, outsideTargets: [...new Set(targets ?? [])] };
}

/**
 * The trader of a swap in a transaction of `origin`:
 *
 * - no sender (an L1 handler): null;
 * - no outside execution: the sender;
 * - outside executions on one account, however many: that account;
 * - outside executions on several accounts: ambiguous, since the calldata does not say which
 *   one made this swap. `routerTrader` decides: the `trader` of the TradeRouter `Swapped` that
 *   routed it, the first one after the swap in the same transaction (the TradeRouter emits its
 *   event after the Ekubo swaps it routes). A swap not routed by the TradeRouter (null) falls
 *   back to the sender.
 */
export function traderOf(origin: SwapOrigin, routerTrader: string | null): string | null {
  if (origin.sender === null) return null;
  const [only, ...others] = origin.outsideTargets;
  if (only === undefined) return origin.sender;
  if (others.length === 0) return only;
  return routerTrader ?? origin.sender;
}
