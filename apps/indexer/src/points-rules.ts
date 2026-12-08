/**
 * The Points rules and the exact arithmetic common to every Points kind.
 *
 * Points are a non-transferable loyalty score with no promised value: a ranking of activity on
 * Starkets, nothing more. `POINTS_RULES` holds every tunable value in one place. Each hourly epoch
 * is computed once, with the rules in force at that time, and is never recomputed when the rules
 * change: a new rate applies only to epochs computed after the change ships. (A reorg rollback
 * recomputes recent epochs, which then use the rules of that moment.)
 */
import { RAY } from '@starkets/chain';

const MICRO = 1_000_000n;

export const POINTS_RULES = {
  /** Epochs are UTC hours: `[h, h + 3600)` with `h` a multiple of 3600. */
  epochSeconds: 3600,
  /** The trader cap resets at each UTC midnight. */
  daySeconds: 86_400,
  trader: {
    /** Micro-points per $1 of volume on launch pools: 1 point per dollar. */
    microPerUsd: 1_000_000n,
    /** A swap counts only from $1 of volume (RAY-scaled USD); smaller ones count 0. */
    minSwapUsdRay: RAY,
    /** At most 25,000 points per account per UTC day, in micro-points. */
    dailyCapMicro: 25_000n * MICRO,
    /** The one ledger `ref` of trader rows. */
    ref: 'volume',
  },
  creator: {
    /** Micro-points per $1 of volume on the creator's tokens: 0.2 points per dollar. */
    microPerUsd: 200_000n,
  },
  lp: {
    /** Micro-points per $1 of mean in-range liquidity value over an hour. */
    microPerUsd: 1_000_000n,
    /** Samples per epoch, at `epoch_start + k * sampleSpacingSeconds`. */
    samples: 12,
    sampleSpacingSeconds: 300,
  },
} as const;

/**
 * The largest amount `numeric(38,6)` holds, in micro-points. A larger one is stored as this
 * value: a corrupt or absurd volume must not make an epoch fail on every run, which would stop
 * every later epoch behind it.
 */
export const MAX_POINTS_MICRO = 10n ** 38n - 1n;

/** Start of the UTC hour that contains `ts`. */
export function hourStart(ts: number): number {
  return ts - (ts % POINTS_RULES.epochSeconds);
}

/** Start of the UTC day that contains `ts`. */
export function dayStart(ts: number): number {
  return ts - (ts % POINTS_RULES.daySeconds);
}

/**
 * Micro-points for `usdRay` (USD scaled by RAY, summed exactly beforehand) at `microPerUsd`,
 * divided by `divisor` (the LP sample count; 1 otherwise), floored once.
 */
export function usdToMicro(usdRay: bigint, microPerUsd: bigint, divisor = 1n): bigint {
  const micro = (usdRay * microPerUsd) / (RAY * divisor);
  return micro > MAX_POINTS_MICRO ? MAX_POINTS_MICRO : micro;
}
