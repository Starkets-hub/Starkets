/**
 * Launch preview math: the opening price and market cap, the graduation target, the dev buy
 * estimate and the fee flow.
 *
 * The launch position (contracts/src/math/ticks.cairo `launch_geometry`, used by
 * contracts/src/launcher.cairo launch steps 3 and 4): the registry start tick is the tick of
 * (quote raw / meme raw) with the meme as token0. It is aligned toward zero to the 1000-tick
 * spacing, and the whole supply is deposited single-sided over [aligned, max usable tick] with
 * the pool price on the lower bound. When the meme sorts as token1 the same range is mirrored
 * to [-max usable, -aligned]; the amounts are the same up to rounding, so this module always
 * works in the meme-as-token0 frame, which needs no token address.
 *
 * Every price, estimate and USD figure here is a launch-preview estimate: they are `number`,
 * as the Global Constraints allow for the launch preview, and none of them reaches calldata.
 * The one figure that does, `devBuyMinOut`, comes from exact bigint math.
 */
import { GRAD_TICK_DELTA, MAX_TICK_MAGNITUDE, priceRayFromSqrtRatio, RAY } from '@starkets/chain';
import {
  BPS_DENOMINATOR,
  CREATOR_SIDE_BPS,
  DEV_BUY_MAX_OUT,
  isValidTax,
  MEME_DECIMALS,
  TICK_SPACING,
  TOTAL_SUPPLY,
  taxToPoolFee,
  U128_LIMIT,
  WAD,
} from './protocol.ts';
import { minOut } from './swap-calls.ts';

const Q128 = 1n << 128n;
const BPS = BigInt(BPS_DENOMINATOR);

/** Largest tick a launch position may reach: `max_usable()` in ticks.cairo. */
const MAX_USABLE_TICK = (MAX_TICK_MAGNITUDE / TICK_SPACING) * TICK_SPACING;

// ---------------------------------------------------------------------------------------
// Exact tick math
// ---------------------------------------------------------------------------------------

/** Fraction bits of the fixed-point power. */
const POW_BITS = 320n;

/** floor(sqrt(n)) by Newton's method from an upper bound. */
function isqrt(n: bigint): bigint {
  if (n < 2n) return n;
  let x = 1n << BigInt(Math.ceil(n.toString(2).length / 2));
  for (;;) {
    const y = (x + n / x) >> 1n;
    if (y >= x) return x;
    x = y;
  }
}

/**
 * `1.000001^n * 2^320` for n >= 0, by binary exponentiation with each product floored. At most
 * 54 floors of 2^-320 each, over |n| < 2^27, keeps the relative error below 2^-280.
 */
function powScaled(n: bigint): bigint {
  let base = (1_000_001n << POW_BITS) / 1_000_000n;
  let result = 1n << POW_BITS;
  for (let e = n; e > 0n; e >>= 1n) {
    if ((e & 1n) === 1n) result = (result * base) >> POW_BITS;
    base = (base * base) >> POW_BITS;
  }
  return result;
}

/**
 * `sqrt(1.000001^tick) * 2^128` in exact bigint arithmetic, floored. It is not Ekubo's own
 * tick-to-sqrt-ratio routine, but agrees with the sqrt ratios Ekubo stores to about 1e-36
 * (tested against the SMOKE pool) and meets `MIN_SQRT_RATIO` exactly.
 */
export function exactSqrtRatioAtTick(tick: bigint): bigint {
  if (tick > MAX_TICK_MAGNITUDE || tick < -MAX_TICK_MAGNITUDE) {
    throw new RangeError(`tick ${tick} is outside [-${MAX_TICK_MAGNITUDE}, ${MAX_TICK_MAGNITUDE}]`);
  }
  // sqrt(1.000001^|tick|) * 2^160.
  const root = isqrt(powScaled(tick < 0n ? -tick : tick));
  return tick >= 0n ? root >> 32n : (1n << 288n) / root;
}

/**
 * The launch tick of a registry start tick: aligned toward zero to the tick spacing, as
 * `ticks::align` does, and within the usable range, as `launch_geometry` asserts (`TICK_RANGE`).
 */
export function launchTick(startTick: number): bigint {
  if (!Number.isSafeInteger(startTick)) {
    throw new RangeError(`the start tick must be an integer, got ${startTick}`);
  }
  const t = BigInt(startTick);
  const aligned = (t / TICK_SPACING) * TICK_SPACING; // BigInt division truncates toward zero.
  if (aligned > MAX_USABLE_TICK || aligned < -MAX_USABLE_TICK) {
    throw new RangeError(`TICK_RANGE: start tick ${startTick} is beyond the usable range`);
  }
  return aligned;
}

// ---------------------------------------------------------------------------------------
// Opening price, market cap and graduation
// ---------------------------------------------------------------------------------------

/** Whole quote per whole meme at `tick` (meme as token0). Display-only `number`. */
function quotePerMemeAt(tick: bigint, quoteDecimals: number): number {
  const ray = priceRayFromSqrtRatio(exactSqrtRatioAtTick(tick), MEME_DECIMALS, quoteDecimals);
  return Number(ray) / Number(RAY);
}

function checkUsd(quoteUsd: number): void {
  if (!Number.isFinite(quoteUsd) || quoteUsd < 0) {
    throw new RangeError(
      `the quote USD price must be a finite non-negative number, got ${quoteUsd}`,
    );
  }
}

/** Whole supply, as a display number. */
const SUPPLY_TOKENS = Number(TOTAL_SUPPLY / WAD);

/**
 * The opening price of one whole meme in whole quote: `1.000001^tick * 10^(18 - quoteDecimals)`
 * at the aligned launch tick. Display-only `number` (launch preview).
 */
export function openingPrice(startTick: number, quoteDecimals: number): { quotePerMeme: number } {
  return { quotePerMeme: quotePerMemeAt(launchTick(startTick), quoteDecimals) };
}

/**
 * The opening market cap in USD: the whole fixed supply at the opening price, times the quote's
 * USD price. `quoteUsd` comes from the API's decimal string. Display-only `number`.
 */
export function openingMarketCapUsd(
  startTick: number,
  quoteDecimals: number,
  quoteUsd: number,
): number {
  checkUsd(quoteUsd);
  return openingPrice(startTick, quoteDecimals).quotePerMeme * SUPPLY_TOKENS * quoteUsd;
}

/**
 * The market cap in USD at graduation, at today's quote price: the whole supply at the price
 * `GRAD_TICK_DELTA` ticks above the launch tick, so 1.000001^2833215 (about 17x) times the
 * opening market cap (`graduated_tick_reached` in ticks.cairo). Display-only `number`.
 */
export function graduationTargetUsd(
  startTick: number,
  quoteDecimals: number,
  quoteUsd: number,
): number {
  checkUsd(quoteUsd);
  const tick = launchTick(startTick) + GRAD_TICK_DELTA;
  return quotePerMemeAt(tick, quoteDecimals) * SUPPLY_TOKENS * quoteUsd;
}

// ---------------------------------------------------------------------------------------
// Dev buy
// ---------------------------------------------------------------------------------------

/** The launch position, meme as token0: sqrt ratio bounds, liquidity and pool fee. */
interface LaunchPool {
  lower: bigint;
  upper: bigint;
  liquidity: bigint;
  fee: bigint;
}

function launchPool(startTick: number, taxBps: number): LaunchPool {
  const fee = taxToPoolFee(taxBps);
  const lower = exactSqrtRatioAtTick(launchTick(startTick));
  const upper = exactSqrtRatioAtTick(MAX_USABLE_TICK);
  // The most liquidity the whole supply funds over [lower, upper] with the price on the lower
  // bound: supply * (lower * upper / 2^128) / (upper - lower), each step floored.
  const liquidity = (TOTAL_SUPPLY * ((lower * upper) / Q128)) / (upper - lower);
  return { lower, upper, liquidity, fee };
}

/**
 * Meme out of the launch pool for an exact quote input, as one concentrated-liquidity step:
 * the fee is taken from the input (rounded up), the rest moves the sqrt ratio up by
 * `net * 2^128 / L` (rounded down), and the meme out is
 * `L * 2^128 * (next - lower) / next / lower` (rounded down). The step never leaves the range in
 * practice; it is clamped to the upper bound all the same.
 */
function buyFromLaunchPool(pool: LaunchPool, quoteIn: bigint): { out: bigint; next: bigint } {
  const feeAmount = (quoteIn * pool.fee + Q128 - 1n) / Q128;
  const net = quoteIn - feeAmount;
  let next = pool.lower + (net * Q128) / pool.liquidity;
  if (next > pool.upper) next = pool.upper;
  const out = (pool.liquidity * Q128 * (next - pool.lower)) / next / pool.lower;
  return { out, next };
}

function checkQuoteIn(quoteIn: bigint): void {
  if (quoteIn < 0n || quoteIn >= U128_LIMIT) {
    throw new RangeError(`quoteIn must be a u128, got ${quoteIn}`);
  }
}

/** The dev buy's slippage floor: the minimum output is 98% of the estimate. */
export const DEV_BUY_SLIPPAGE_BPS = 200;

export interface DevBuyEstimate {
  /** Whole meme out. Display-only `number` (launch preview). */
  memeOut: number;
  /** Share of the whole supply bought, in percent. Display-only `number`. */
  supplyPct: number;
  /** Rise of the pool price over the buy, in percent. Display-only `number`. */
  impactPct: number;
  /** Raw meme out, exact. */
  memeOutRaw: bigint;
  /** `floor(memeOutRaw * 0.98)`, at least 1 for a non-zero estimate; `LaunchInput.devBuyMinOut`. */
  devBuyMinOut: bigint;
}

/**
 * The launch dev buy: `quoteIn` raw quote units swapped into the fresh launch pool, at the
 * registry `startTick` and the creator's tax. The display figures are `number`; the raw output
 * and the minimum output are exact bigint math.
 *
 * The fresh-pool assumption holds even if someone initialised the pool before the launch (the
 * Launcher accepts a pool already at the launch tick): the token does not exist before the
 * launch transaction deploys it and the Launcher holds the whole supply, so no one else can
 * place meme above the price, and quote-only liquidity below the price is never crossed by a
 * buy, which moves the price away from it.
 */
export function estimateDevBuy({
  startTick,
  taxBps,
  quoteIn,
}: {
  startTick: number;
  taxBps: number;
  quoteIn: bigint;
}): DevBuyEstimate {
  checkQuoteIn(quoteIn);
  const pool = launchPool(startTick, taxBps);
  if (quoteIn === 0n) {
    return { memeOut: 0, supplyPct: 0, impactPct: 0, memeOutRaw: 0n, devBuyMinOut: 0n };
  }
  const { out, next } = buyFromLaunchPool(pool, quoteIn);
  // Price ratio after / before, minus one, scaled by 10^18 to keep tiny impacts exact.
  const scale = 10n ** 18n;
  const impact = (next * next * scale) / (pool.lower * pool.lower) - scale;
  return {
    memeOut: Number(out) / 10 ** MEME_DECIMALS,
    supplyPct: (Number(out) / Number(TOTAL_SUPPLY)) * 100,
    impactPct: Number(impact) / 1e16,
    memeOutRaw: out,
    devBuyMinOut: minOut(out, DEV_BUY_SLIPPAGE_BPS),
  };
}

/**
 * The largest dev buy output this package plans for: one whole token (2e-8 of the cap) under
 * `DEV_BUY_MAX_OUT`, so that rounding differences between this estimate and Ekubo (about 1e-18
 * of the output on the SMOKE launch) cannot push the real output over the cap, where the
 * Launcher reverts with `DEV_BUY_CAP`.
 */
export const DEV_BUY_SAFE_MAX_OUT = DEV_BUY_MAX_OUT - WAD;

/**
 * The largest dev buy, in raw quote units, whose estimated output stays within
 * `DEV_BUY_SAFE_MAX_OUT`. The launch form must bound its dev buy input with it:
 * `validateLaunch` refuses any larger amount. Found by bisection over the exact estimate, which
 * never decreases as the input grows.
 */
export function maxDevBuyQuote({
  startTick,
  taxBps,
}: {
  startTick: number;
  taxBps: number;
}): bigint {
  const pool = launchPool(startTick, taxBps);
  const target = DEV_BUY_SAFE_MAX_OUT;
  let lo = 0n;
  let hi = U128_LIMIT - 1n;
  if (buyFromLaunchPool(pool, hi).out <= target) return hi;
  // Invariant: out(lo) <= target < out(hi).
  while (hi - lo > 1n) {
    const mid = (lo + hi) >> 1n;
    if (buyFromLaunchPool(pool, mid).out <= target) lo = mid;
    else hi = mid;
  }
  return lo;
}

// ---------------------------------------------------------------------------------------
// Fee flow
// ---------------------------------------------------------------------------------------

/**
 * Ekubo Positions' share of collected fees, 20% (Plan 1 Ekubo facts; spec section 5.3). The
 * Launcher receives the rest from `collect_fees`.
 */
const EKUBO_FEE_SHARE_BPS = 2000n;

/** $1,000 of volume, in cents. */
const VOLUME_CENTS = 100_000n;

export interface FeeFlow {
  /** Ekubo's share. */
  ekubo: bigint;
  /** The creator's payout wallet. */
  wallet: bigint;
  /** Burned: directly for meme fees, through the creator buyback for quote fees. */
  burn: bigint;
  /** The FeeRouter's protocol share. */
  platform: bigint;
}

/**
 * Where the tax on $1,000 of volume goes, in whole cents (exact `bigint`). Each split floors
 * like `split_collected` in contracts/src/math/fees.cairo: the creator side is
 * `floor(collected * CREATOR_SIDE_BPS / 10000)`, the wallet takes
 * `floor(side * creator_wallet_bps / 10000)`, and the remainders go to the burn and the
 * protocol, so the four parts always add up to the whole tax.
 *
 * `paidIn` is the token the tax is paid in: Ekubo charges the input token, so buys pay it in
 * the quote (the default, and the spec's example) and sells in the meme. For quote fees the
 * creator side minus the wallet share buys back and burns the meme (`creator_buyback_quote`)
 * and the other half goes to the platform (`protocol_quote`). For meme fees everything but
 * the wallet share burns (`burn_meme = meme - creator_meme`), so the platform gets nothing.
 *
 * No stage input is needed: the FeeRouter's stage only changes how the platform part is split
 * between buyback, treasury and growth (`split_protocol_usdc`), never the parts shown here.
 * The pool fee is `floor(tax * 2^128 / 10000) / 2^128`, a hair under the tax; the difference is
 * far below a cent per $1,000 and is ignored.
 */
export function feeFlowPer1000({
  taxBps,
  creatorWalletBps,
  paidIn = 'quote',
}: {
  taxBps: number;
  creatorWalletBps: number;
  paidIn?: 'quote' | 'meme';
}): FeeFlow {
  if (!isValidTax(taxBps)) {
    throw new RangeError(`tax must be 30 to 500 bps in steps of 10, got ${taxBps}`);
  }
  if (
    !Number.isInteger(creatorWalletBps) ||
    creatorWalletBps < 0 ||
    creatorWalletBps > BPS_DENOMINATOR
  ) {
    throw new RangeError(
      `creatorWalletBps must be an integer in [0, 10000], got ${creatorWalletBps}`,
    );
  }
  const fee = (VOLUME_CENTS * BigInt(taxBps)) / BPS;
  const ekubo = (fee * EKUBO_FEE_SHARE_BPS) / BPS;
  const collected = fee - ekubo;
  const side = (collected * CREATOR_SIDE_BPS) / BPS;
  const wallet = (side * BigInt(creatorWalletBps)) / BPS;
  if (paidIn === 'meme') return { ekubo, wallet, burn: collected - wallet, platform: 0n };
  return { ekubo, wallet, burn: side - wallet, platform: collected - side };
}
