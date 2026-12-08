/**
 * How far a stock token's pool price is from its reference price, for display beside both.
 */

/** A deviation of at least this many percentage points either way is flagged. */
export const DEVIATION_WARN_PCT = 5;

// The percentage keeps six decimal places: 10^-6 of a percentage point.
const PCT_SCALE = 1_000_000n;

/**
 * `(pool − reference) / reference × 100`, truncated towards zero at six decimal places. The
 * difference and the scaling are exact bigint arithmetic on the RAY values, so huge and tiny
 * prices lose nothing; only the final quotient becomes a `number`, which is display-only.
 * Null when the reference is not positive: there is nothing to deviate from, and a display path
 * should show no figure rather than fail.
 */
export function deviationPct(poolPriceRay: bigint, referenceRay: bigint): number | null {
  if (referenceRay <= 0n) return null;
  const scaled = ((poolPriceRay - referenceRay) * 100n * PCT_SCALE) / referenceRay;
  return Number(scaled) / Number(PCT_SCALE);
}

/** Whether a deviation is large enough to warn about. */
export function deviationWarns(pct: number): boolean {
  return Math.abs(pct) >= DEVIATION_WARN_PCT;
}
