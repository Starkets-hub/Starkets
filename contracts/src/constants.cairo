//! Pinned protocol values. Every other module imports from here.

// Token units. All launch tokens have 18 decimals.
pub const WAD: u256 = 1_000_000_000_000_000_000;

// Launch token supply and per-wallet limits.
pub const TOTAL_SUPPLY: u256 = 1_000_000_000 * WAD;
// 3% of supply, enforced on recipients while the launch guard window is open.
pub const WALLET_CAP: u256 = 30_000_000 * WAD;
// Largest amount of tokens a creator may take out in the launch dev buy (5% of supply).
pub const DEV_BUY_MAX_OUT: u256 = 50_000_000 * WAD;

pub const BPS_DENOMINATOR: u128 = 10_000;

// Creator-chosen pool fee ("tax"), in basis points, in steps of TAX_STEP_BPS.
pub const TAX_MIN_BPS: u128 = 30;
pub const TAX_MAX_BPS: u128 = 500;
pub const TAX_STEP_BPS: u128 = 10;

// Ekubo tick spacing for every launch pool.
pub const TICK_SPACING: u128 = 1000;

// Allowed launch guard durations in seconds. 0 disables the guard.
pub const GUARD_OPTION_NONE: u64 = 0;
pub const GUARD_OPTION_5_MIN: u64 = 300;
pub const GUARD_OPTION_10_MIN: u64 = 600;
pub const GUARD_OPTION_30_MIN: u64 = 1800;

pub fn is_guard_option(seconds: u64) -> bool {
    seconds == GUARD_OPTION_NONE
        || seconds == GUARD_OPTION_5_MIN
        || seconds == GUARD_OPTION_10_MIN
        || seconds == GUARD_OPTION_30_MIN
}

// Share of fees left after Ekubo's own cut that goes to the creator side.
pub const CREATOR_SIDE_BPS: u128 = 5000;

// Protocol-side split before graduation: buyback, treasury, growth.
pub const STAGE1_BUYBACK_BPS: u128 = 4000;
pub const STAGE1_TREASURY_BPS: u128 = 3500;
pub const STAGE1_GROWTH_BPS: u128 = 2500;

// Protocol-side split after graduation: buyback, treasury, growth.
pub const STAGE2_BUYBACK_BPS: u128 = 6000;
pub const STAGE2_TREASURY_BPS: u128 = 2000;
pub const STAGE2_GROWTH_BPS: u128 = 2000;

// Flat fee taken on instant trades, split between treasury and growth.
pub const INSTANT_FEE_BPS: u128 = 30;
pub const INSTANT_FEE_TREASURY_BPS: u128 = 5000;
pub const INSTANT_FEE_GROWTH_BPS: u128 = 5000;

// Graduation: the price must rise by 17x, ceil(ln 17 / ln 1.000001) ticks, and hold
// for GRAD_CONFIRM_SECONDS.
pub const GRAD_TICK_DELTA: u128 = 2833215;
pub const GRAD_CONFIRM_SECONDS: u64 = 600;

// Delay before a quote token change takes effect (72 hours).
pub const QUOTE_TIMELOCK_SECONDS: u64 = 259200;

pub const NAME_MAX_BYTES: u32 = 32;
pub const SYMBOL_MAX_BYTES: u32 = 10;

// Ekubo tick bounds. The price is 1.000001^tick.
pub const MAX_TICK_MAGNITUDE: u128 = 88722883;
// sqrt(price) * 2^128 at the minimum and maximum tick (Ekubo's published values).
// Pass these as `sqrt_ratio_limit` for an unbounded swap.
pub const MIN_SQRT_RATIO: u256 = 18446748437148339061;
pub const MAX_SQRT_RATIO: u256 = 6277100250585753475930931601400621808602321654880405518632;

// Most meme the launch deposit may hand back. The deposit leaves only rounding dust (well
// under one token); more means the pool price sits inside the launch tick rather than on
// its boundary, so the position could not take the supply single-sided.
pub const LAUNCH_MAX_RETURNED: u256 = WAD;
