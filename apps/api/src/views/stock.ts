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

/**
 * Oldest Pyth publication shown while the market is open. Pyth publishes US equity prices
 * several times a second in regular hours, so a quarter of an hour without one is a stalled
 * feed or an unreachable Hermes, and a price that old would pass for a live one. While the market
 * is shut the last close is the reference however old it is; its age is shown either way.
 */
export const REFERENCE_MAX_AGE_SECONDS = 15 * 60;

export interface ReferenceView {
  reference_price_usd: string | null;
  reference_published_at: number | null;
  deviation_pct: string | null;
  deviation_warn: boolean;
}

/**
 * The Pyth reference of `stock` (cached, never throwing) and how far `poolUsdRay`, the stock's
 * pool price, is from it. Call it outside the read transaction: before the first answer for a
 * feed it waits on Hermes, for at most `HERMES_TIMEOUT_MS`.
 */
export async function referenceView(
  ctx: ApiContext,
  stock: StockAsset,
  poolUsdRay: bigint | null,
): Promise<ReferenceView> {
  const ref = await stockReference(stock, ctx.hermesFetch, ctx.references);
  const nowMs = ctx.nowMs();
  const tooOld =
    ref !== null &&
    marketState(new Date(nowMs)).state === 'open' &&
    Math.floor(nowMs / 1000) - ref.publishTime > REFERENCE_MAX_AGE_SECONDS;
  const shown = tooOld ? null : ref;
  const deviation =
    shown === null || poolUsdRay === null ? null : deviationMicroPct(poolUsdRay, shown.priceRay);
  return {
    reference_price_usd: rayOrNull(shown?.priceRay ?? null),
    reference_published_at: ref?.publishTime ?? null,
    deviation_pct: deviation === null ? null : micro(deviation),
    deviation_warn: deviation !== null && (deviation >= WARN_MICRO || deviation <= -WARN_MICRO),
  };
}
