/**
 * The one place values become JSON. Amounts, prices and USD values leave as exact decimal
 * strings (never a JS number, never an exponent); percentages and ratios as decimal strings
 * truncated towards zero at six fractional digits.
 */
import { GRAD_TICK_DELTA, type PoolKey, RAY, toDecimalString } from '@starkets/chain';

/** Raw supply of every launch token: 10^9 whole tokens of 18 decimals. */
export const TOTAL_SUPPLY = 10n ** 27n;
export const MEME_DECIMALS = 18;

const MICRO = 1_000_000n;

/** A RAY-scaled price or USD value as a decimal string. */
export const ray = (value: bigint): string => toDecimalString(value, RAY);

/** `ray`, passing null through: a USD value nobody can price. */
export const rayOrNull = (value: bigint | null): string | null =>
  value === null ? null : ray(value);

/** Raw token units as whole tokens: `units(15n * 10n ** 17n, 18)` is `"1.5"`. */
export const units = (raw: bigint, decimals: number): string =>
  toDecimalString(raw, 10n ** BigInt(decimals));

/** Millionths as a decimal: `micro(2_400_000n)` is `"2.4"`. */
export const micro = (value: bigint): string => toDecimalString(value, MICRO);

/** `part / whole` in percent, truncated at six fractional digits; null when `whole <= 0`. */
export function percent(part: bigint, whole: bigint): string | null {
  if (whole <= 0n) return null;
  return micro((part * 100n * MICRO) / whole);
}

/** Change from `base` to `now` in percent; null when either is unknown or `base` is zero. */
export function change(now: bigint | null, base: bigint | null): string | null {
  if (now === null || base === null) return null;
  return percent(now - base, base);
}

/**
 * Share of the way to graduation as a decimal in [0, 1], truncated at six fractional digits:
 * ticks risen from launch over `GRAD_TICK_DELTA`, the meme price rising with the tick when the
 * meme is token0. An uninitialised pool has risen nothing.
 */
export function progress(initialTick: bigint, tick: bigint | null, memeIsToken0: boolean): string {
  if (tick === null) return '0';
  const risen = memeIsToken0 ? tick - initialTick : initialTick - tick;
  if (risen <= 0n) return '0';
  if (risen >= GRAD_TICK_DELTA) return '1';
  return micro((risen * MICRO) / GRAD_TICK_DELTA);
}

/** Market cap: the USD price times the supply not burned, RAY-scaled. */
export function marketCapUsdRay(priceUsdRay: bigint, burned: bigint): bigint {
  return (priceUsdRay * (TOTAL_SUPPLY - burned)) / 10n ** BigInt(MEME_DECIMALS);
}

export interface PoolKeyView {
  token0: string;
  token1: string;
  fee: string;
  tick_spacing: string;
  extension: string;
}

/** An Ekubo pool key with its u128 integers as decimal strings. */
export const poolKeyView = (k: PoolKey): PoolKeyView => ({
  token0: k.token0,
  token1: k.token1,
  fee: k.fee.toString(),
  tick_spacing: k.tickSpacing.toString(),
  extension: k.extension,
});
