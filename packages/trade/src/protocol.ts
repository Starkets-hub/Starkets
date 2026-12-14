/**
 * Constants shared inside the package: the Cairo type limits, and the protocol constants the
 * launch calls and the launch preview mirror. Each protocol value is copied from
 * `contracts/src/constants.cairo`; the name in each comment is the Cairo constant.
 */

/** One above the largest u128: amounts, fees and tick spacings must be below it. */
export const U128_LIMIT = 1n << 128n;
/** The Starknet field prime, 2^251 + 17 * 2^192 + 1: every felt252 is below it. */
export const FELT_PRIME = 2n ** 251n + 17n * 2n ** 192n + 1n;

/** Launch tokens have 18 decimals (`WAD`). */
export const MEME_DECIMALS = 18;
/** 10^18 (`WAD`). */
export const WAD = 10n ** 18n;
/** The whole fixed supply, in raw units (`TOTAL_SUPPLY`). */
export const TOTAL_SUPPLY = 1_000_000_000n * WAD;
/** Most meme the launch dev buy may take out, 5% of supply (`DEV_BUY_MAX_OUT`). */
export const DEV_BUY_MAX_OUT = 50_000_000n * WAD;

/** `BPS_DENOMINATOR`. */
export const BPS_DENOMINATOR = 10_000;
/** Tax bounds and step, in basis points (`TAX_MIN_BPS`, `TAX_MAX_BPS`, `TAX_STEP_BPS`). */
export const TAX_MIN_BPS = 30;
export const TAX_MAX_BPS = 500;
export const TAX_STEP_BPS = 10;

/** Name and symbol limits in bytes (`NAME_MAX_BYTES`, `SYMBOL_MAX_BYTES`). */
export const NAME_MAX_BYTES = 32;
export const SYMBOL_MAX_BYTES = 10;

/** Allowed launch guard durations in seconds (`GUARD_OPTION_*`, `is_guard_option`). */
export const GUARD_OPTIONS = [0, 300, 600, 1800] as const;
export type GuardSeconds = (typeof GUARD_OPTIONS)[number];

/** Tick spacing of every launch pool (`TICK_SPACING`). */
export const TICK_SPACING = 1000n;

/** Share of post-Ekubo fees that goes to the creator side (`CREATOR_SIDE_BPS`). */
export const CREATOR_SIDE_BPS = 5000n;

/**
 * True for a tax the Launcher accepts: `tax_bps_to_pool_fee` in `contracts/src/math/fees.cairo`
 * asserts `TAX_RANGE` (30 to 500) and `TAX_STEP` (a multiple of 10 from 30).
 */
export function isValidTax(taxBps: number): boolean {
  return (
    Number.isInteger(taxBps) &&
    taxBps >= TAX_MIN_BPS &&
    taxBps <= TAX_MAX_BPS &&
    (taxBps - TAX_MIN_BPS) % TAX_STEP_BPS === 0
  );
}

/**
 * Ekubo's 0.128 fixed-point pool fee for a tax, exactly as `tax_bps_to_pool_fee` computes it:
 * `floor(tax_bps * 2^128 / 10000)`. Throws for a tax the contract would reject.
 */
export function taxToPoolFee(taxBps: number): bigint {
  if (!isValidTax(taxBps)) {
    throw new RangeError(`tax must be 30 to 500 bps in steps of 10, got ${taxBps}`);
  }
  return (BigInt(taxBps) << 128n) / BigInt(BPS_DENOMINATOR);
}
