use starkets::ekubo::{ICoreDispatcher, ICoreDispatcherTrait, PoolKey, i129};
use super::fork_utils::{CORE, STRK, USDC};

// Fee of the live STRK/USDC pool at tick spacing 1000 (about 0.05%), as listed by
// Ekubo's public API.
const STRK_USDC_FEE: u128 = 170141183460469235273462165868118016;

#[test]
fn test_i129_serializes_as_mag_then_sign() {
    let mut out = array![];
    Serde::serialize(@i129 { mag: 7, sign: true }, ref out);
    assert(out == array![7, 1], 'i129 layout');
}

#[test]
fn test_pool_key_serializes_in_ekubo_order() {
    let key = PoolKey {
        token0: USDC(), token1: STRK(), fee: 5, tick_spacing: 6, extension: 0.try_into().unwrap(),
    };
    let mut out = array![];
    Serde::serialize(@key, ref out);
    assert(out == array![USDC().into(), STRK().into(), 5, 6, 0], 'pool key layout');
}

// Decodes a live pool through our declarations: a wrong struct layout would fail to
// deserialize or return garbage.
#[test]
#[fork("MAINNET")]
fn test_core_get_pool_price_decodes_live_pool() {
    let key = PoolKey {
        token0: USDC(),
        token1: STRK(),
        fee: STRK_USDC_FEE,
        tick_spacing: 1000,
        extension: 0.try_into().unwrap(),
    };
    let price = ICoreDispatcher { contract_address: CORE() }.get_pool_price(key);
    assert(price.sqrt_ratio > 0, 'pool not initialised');
}
