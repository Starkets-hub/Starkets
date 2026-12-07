use starkets::ekubo::{Bounds, i129};
use starkets::math::fees::{
    FeeSplit, instant_fee, split_collected, split_protocol_usdc, tax_bps_to_pool_fee,
};
use starkets::math::ticks::{align, eq, graduated_tick_reached, launch_geometry, neg};

fn neg_tick(mag: u128) -> i129 {
    i129 { mag, sign: true }
}

fn pos_tick(mag: u128) -> i129 {
    i129 { mag, sign: false }
}

#[test]
fn test_pool_fee_vectors() {
    assert(tax_bps_to_pool_fee(30) == 1020847100762815390390123822295304634, 'fee 30');
    assert(tax_bps_to_pool_fee(100) == 3402823669209384634633746074317682114, 'fee 100');
    assert(tax_bps_to_pool_fee(500) == 17014118346046923173168730371588410572, 'fee 500');
}

#[test]
#[should_panic(expected: ('TAX_RANGE',))]
fn test_pool_fee_rejects_below_min() {
    tax_bps_to_pool_fee(29);
}

#[test]
#[should_panic(expected: ('TAX_RANGE',))]
fn test_pool_fee_rejects_above_max() {
    tax_bps_to_pool_fee(501);
}

#[test]
#[should_panic(expected: ('TAX_STEP',))]
fn test_pool_fee_rejects_off_step() {
    tax_bps_to_pool_fee(105);
}

#[test]
fn test_split_collected_example() {
    let split = split_collected(1000, 1000, 5000);
    assert(
        split == FeeSplit {
            creator_meme: 250,
            burn_meme: 750,
            creator_quote: 250,
            creator_buyback_quote: 250,
            protocol_quote: 500,
        },
        'split example',
    );
}

#[test]
#[fuzzer(runs: 512)]
fn test_split_collected_fuzz(meme: u128, quote: u128, w: u16) {
    let w = w % 10001;
    let meme: u256 = meme.into();
    let quote: u256 = quote.into();
    let s = split_collected(meme, quote, w);
    assert(s.creator_meme + s.burn_meme == meme, 'meme sum');
    assert(s.creator_quote + s.creator_buyback_quote + s.protocol_quote == quote, 'quote sum');
    assert(s.creator_meme <= meme / 2, 'meme creator bound');
    assert(s.creator_quote <= quote / 2, 'quote creator bound');
    assert(s.creator_quote + s.creator_buyback_quote <= quote / 2, 'creator side bound');
}

#[test]
#[should_panic(expected: ('WALLET_BPS',))]
fn test_split_collected_rejects_wallet_bps() {
    split_collected(1, 1, 10001);
}

#[test]
fn test_split_protocol_stages() {
    assert(split_protocol_usdc(10000, 1) == (4000, 3500, 2500), 'stage 1');
    assert(split_protocol_usdc(10000, 2) == (6000, 2000, 2000), 'stage 2');
    let (b, t, g) = split_protocol_usdc(7, 1);
    assert(b + t + g == 7, 'dust sum');
    // Treasury and growth floor; the buyback takes the remainder.
    assert((b, t, g) == (4, 2, 1), 'dust split');
}

#[test]
#[should_panic(expected: ('STAGE',))]
fn test_split_protocol_rejects_stage() {
    split_protocol_usdc(1, 3);
}

#[test]
fn test_instant_fee() {
    assert(instant_fee(1_000_000) == (1500, 1500, 997_000), 'instant 1e6');
    assert(instant_fee(1) == (0, 0, 1), 'instant dust');
    // Odd fee: growth takes the extra unit.
    assert(instant_fee(1_000) == (1, 2, 997), 'instant odd fee');
}

#[test]
fn test_launch_geometry_both_orientations() {
    let start = neg_tick(39942474);

    let (init, bounds) = launch_geometry(start, true);
    assert(init == neg_tick(39942000), 'token0 init');
    assert(bounds == Bounds { lower: init, upper: pos_tick(88722000) }, 'token0 bounds');

    let (init, bounds) = launch_geometry(start, false);
    assert(init == pos_tick(39942000), 'token1 init');
    assert(bounds == Bounds { lower: neg_tick(88722000), upper: init }, 'token1 bounds');
}

#[test]
#[should_panic(expected: ('TICK_RANGE',))]
fn test_launch_geometry_rejects_out_of_range() {
    launch_geometry(neg_tick(88723000), true);
}

#[test]
fn test_graduation_threshold() {
    let initial = neg_tick(39942000);
    assert(graduated_tick_reached(neg_tick(37108785), initial, true), 'token0 at threshold');
    assert(!graduated_tick_reached(neg_tick(37108786), initial, true), 'token0 below');

    // Token1 mirrors: the initial tick is positive and the tick must fall.
    let initial = pos_tick(39942000);
    assert(graduated_tick_reached(pos_tick(37108785), initial, false), 'token1 at threshold');
    assert(!graduated_tick_reached(pos_tick(37108786), initial, false), 'token1 above');
}

#[test]
fn test_graduation_crosses_zero() {
    let initial = neg_tick(1000);
    assert(graduated_tick_reached(pos_tick(2832215), initial, true), 'cross at threshold');
    assert(!graduated_tick_reached(pos_tick(2832214), initial, true), 'cross below');
}

// Zero has one value: neither a negated zero nor a sub-spacing tick may compare apart
// from a plain zero.
#[test]
fn test_i129_zero_is_unique() {
    let zero = pos_tick(0);
    assert(neg(zero) == zero, 'neg zero');
    assert(eq(neg(zero), zero), 'neg zero eq');
    assert(align(neg_tick(999)) == zero, 'align negative');
    assert(eq(align(neg_tick(999)), zero), 'align negative eq');
    assert(eq(neg_tick(0), zero), 'eq tolerates raw -0');
    assert(align(pos_tick(999)) == zero, 'align positive');
    // A raw negative zero must not change ordering results either.
    assert(graduated_tick_reached(neg_tick(0), neg_tick(2833215), true), 'raw -0 ordering');
}
