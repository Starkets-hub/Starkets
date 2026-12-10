/**
 * How far a stock token's pool price is from its reference price, for display beside both.
 */

/** A deviation of at least this many percentage points either way is flagged. */
export const DEVIATION_WARN_PCT = 5;

// The percentage keeps six decimal places: 10^-6 of a percentage point.
const PCT_SCALE = 1_000_000n;

/**
 * `(pool - reference) / reference * 100` in millionths of a percentage point, truncated
 * towards zero: exact bigint arithmetic on the RAY values, so huge and tiny prices lose
 * nothing. Null when the reference is not positive: there is nothing to deviate from, and a
 * display path should show no figure rather than fail.
 */
export function deviationMicroPct(poolPriceRay: bigint, referenceRay: bigint): bigint | null {
  if (referenceRay <= 0n) return null;
  return ((poolPriceRay - referenceRay) * 100n * PCT_SCALE) / referenceRay;
}

/**
 * `deviationMicroPct` as a percentage `number`, which is display-only: only the final quotient
 * leaves bigint arithmetic.
 */
export function deviationPct(poolPriceRay: bigint, referenceRay: bigint): number | null {
  const micro = deviationMicroPct(poolPriceRay, referenceRay);
  return micro === null ? null : Number(micro) / Number(PCT_SCALE);
}

/** Whether a deviation is large enough to warn about. */
export function deviationWarns(pct: number): boolean {
  return Math.abs(pct) >= DEVIATION_WARN_PCT;
}
