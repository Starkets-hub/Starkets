/**
 * What every stock surface shows beside the pool price: the issuer provenance, the NYSE session
 * state and the Pyth reference with the pool's deviation from it.
 */
import type { StockAsset } from '@starkets/chain';
import {
  calendarCovers,
  DEVIATION_WARN_PCT,
  deviationMicroPct,
  marketState,
  stockReference,
} from '@starkets/market';
import type { ApiContext } from '../context.ts';
import { micro, rayOrNull } from '../serialize.ts';

// Built from a code point: source files stay ASCII, and the formatter would turn a string escape
// back into the literal character.
const MIDDLE_DOT = String.fromCodePoint(0xb7);

/** Spec 5.8 provenance line, verbatim. */
export const PROVENANCE = [
  'Ondo Global Markets token',
  'bridged 1:1 via StarkGate',
  'issuer-redeemable on origin chain',
].join(` ${MIDDLE_DOT} `);

const WARN_MICRO = BigInt(DEVIATION_WARN_PCT) * 1_000_000n;

export interface MarketStateView {
  state: 'open' | 'closed';
  reason?: 'weekend' | 'holiday' | 'after_hours';
  next_open: string;
  calendar_covered: boolean;
}

export function marketStateView(nowMs: number): MarketStateView {
  const now = new Date(nowMs);
  const m = marketState(now);
  return {
    state: m.state,
    ...(m.reason === undefined ? {} : { reason: m.reason }),
    next_open: m.nextOpen,
    calendar_covered: calendarCovers(now),
  };
}

export interface ReferenceView {
  reference_price_usd: string | null;
  deviation_pct: string | null;
  deviation_warn: boolean;
}

/**
 * The Pyth reference of `stock` (cached, never throwing) and how far `poolUsdRay`, the stock's
 * pool price, is from it. Call it outside the read transaction: it may wait on Hermes.
 */
export async function referenceView(
  ctx: ApiContext,
  stock: StockAsset,
  poolUsdRay: bigint | null,
): Promise<ReferenceView> {
  const ref = await stockReference(stock, ctx.hermesFetch, ctx.references);
  const deviation =
    ref === null || poolUsdRay === null ? null : deviationMicroPct(poolUsdRay, ref.priceRay);
  return {
    reference_price_usd: rayOrNull(ref?.priceRay ?? null),
    deviation_pct: deviation === null ? null : micro(deviation),
    deviation_warn: deviation !== null && (deviation >= WARN_MICRO || deviation <= -WARN_MICRO),
  };
}
