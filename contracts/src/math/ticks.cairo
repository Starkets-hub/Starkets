//! Tick math for single-sided launch pools. A tick is an `i129`; the price is
//! 1.000001^tick. Zero has a single value: every helper returns `{ mag: 0, sign: false }`
//! and every comparison treats a raw `{ mag: 0, sign: true }` as zero.

use crate::constants::{GRAD_TICK_DELTA, MAX_TICK_MAGNITUDE, TICK_SPACING};
use crate::ekubo::{Bounds, i129};

fn normalized(mag: u128, sign: bool) -> i129 {
    i129 { mag, sign: sign && mag != 0 }
}

/// Negation. Zero stays zero.
pub fn neg(t: i129) -> i129 {
    normalized(t.mag, !t.sign)
}

/// `a + b`. Magnitudes are tick-sized (below 2**27), so the sum cannot overflow.
pub fn add(a: i129, b: i129) -> i129 {
    if a.sign == b.sign {
        normalized(a.mag + b.mag, a.sign)
    } else if a.mag >= b.mag {
        normalized(a.mag - b.mag, a.sign)
    } else {
        normalized(b.mag - a.mag, b.sign)
    }
}

/// `a - b`.
pub fn sub(a: i129, b: i129) -> i129 {
    add(a, neg(b))
}

/// `a == b`, with `-0 == 0`.
pub fn eq(a: i129, b: i129) -> bool {
    normalized(a.mag, a.sign) == normalized(b.mag, b.sign)
}

/// `a < b`, with `-0 == 0`.
pub fn lt(a: i129, b: i129) -> bool {
    let a = normalized(a.mag, a.sign);
    let b = normalized(b.mag, b.sign);
    if a.sign != b.sign {
        a.sign
    } else if a.sign {
        a.mag > b.mag
    } else {
        a.mag < b.mag
    }
}

/// `a <= b`, with `-0 == 0`.
pub fn le(a: i129, b: i129) -> bool {
    !lt(b, a)
}

/// Rounds toward zero to a multiple of `TICK_SPACING`.
pub fn align(t: i129) -> i129 {
    normalized(t.mag / TICK_SPACING * TICK_SPACING, t.sign)
}

/// Largest tick magnitude that is a multiple of `TICK_SPACING`.
fn max_usable() -> i129 {
    i129 { mag: MAX_TICK_MAGNITUDE / TICK_SPACING * TICK_SPACING, sign: false }
}

/// Returns (initial_tick, bounds) of a single-sided launch position.
///
/// `start_tick` is the aligned-down tick of the meme-as-token0 price. When the meme is
/// token0 the position holds meme above the pool price, so it spans `[init, max_usable]`.
/// When the meme is token1 the price is inverted, so the tick is negated and the position
/// spans `[-max_usable, init]`.
pub fn launch_geometry(start_tick: i129, meme_is_token0: bool) -> (i129, Bounds) {
    let aligned = align(start_tick);
    assert(aligned.mag <= max_usable().mag, 'TICK_RANGE');
    if meme_is_token0 {
        (aligned, Bounds { lower: aligned, upper: max_usable() })
    } else {
        let init = neg(aligned);
        (init, Bounds { lower: neg(max_usable()), upper: init })
    }
}

/// True once the price has risen by `GRAD_TICK_DELTA` ticks from `initial`, in the
/// direction that raises the meme price: up for token0, down for token1.
pub fn graduated_tick_reached(current: i129, initial: i129, meme_is_token0: bool) -> bool {
    let delta = i129 { mag: GRAD_TICK_DELTA, sign: false };
    if meme_is_token0 {
        le(add(initial, delta), current)
    } else {
        le(current, sub(initial, delta))
    }
}
