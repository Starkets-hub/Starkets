//! Fee math. Every split rounds in favour of the burn and the protocol: the creator
//! and the caller only ever receive floored amounts, and the parts of each split sum
//! exactly to its input.

use crate::constants::{
    BPS_DENOMINATOR, CREATOR_SIDE_BPS, INSTANT_FEE_BPS, INSTANT_FEE_TREASURY_BPS, STAGE1_GROWTH_BPS,
    STAGE1_TREASURY_BPS, STAGE2_GROWTH_BPS, STAGE2_TREASURY_BPS, TAX_MAX_BPS, TAX_MIN_BPS,
    TAX_STEP_BPS,
};

// 2**128, the denominator of Ekubo's 0.128 fixed-point fee.
const TWO_POW_128: u256 = u256 { low: 0, high: 1 };

/// Fees collected from a position, divided between creator, burn and protocol.
#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct FeeSplit {
    pub creator_meme: u256,
    pub burn_meme: u256,
    pub creator_quote: u256,
    pub creator_buyback_quote: u256,
    pub protocol_quote: u256,
}

/// Converts the creator's tax in basis points to Ekubo's 0.128 pool fee,
/// `floor(tax_bps * 2**128 / 10000)`. The tax must lie in `[TAX_MIN_BPS, TAX_MAX_BPS]`
/// and on a `TAX_STEP_BPS` step from the minimum.
pub fn tax_bps_to_pool_fee(tax_bps: u16) -> u128 {
    let tax: u128 = tax_bps.into();
    assert(tax >= TAX_MIN_BPS && tax <= TAX_MAX_BPS, 'TAX_RANGE');
    assert((tax - TAX_MIN_BPS) % TAX_STEP_BPS == 0, 'TAX_STEP');
    // tax <= 500 and 500 / 10000 < 1, so the quotient is below 2**128.
    let fee: u256 = tax.into() * TWO_POW_128 / BPS_DENOMINATOR.into();
    fee.try_into().unwrap()
}

/// Splits collected fees. The creator side is `CREATOR_SIDE_BPS` of each token; of that,
/// `creator_wallet_bps` goes to the creator's wallet.
///
/// Meme: the wallet share goes to the creator, everything else burns.
/// Quote: the wallet share goes to the creator, the rest of the creator side buys back,
/// and the other side goes to the protocol.
///
/// Inputs must stay below 2**256 / 10000 so the products cannot overflow.
pub fn split_collected(meme: u256, quote: u256, creator_wallet_bps: u16) -> FeeSplit {
    let wallet_bps: u256 = creator_wallet_bps.into();
    assert(wallet_bps <= BPS_DENOMINATOR.into(), 'WALLET_BPS');

    let meme_side = bps_of(meme, CREATOR_SIDE_BPS.into());
    let creator_meme = bps_of(meme_side, wallet_bps);

    let quote_side = bps_of(quote, CREATOR_SIDE_BPS.into());
    let creator_quote = bps_of(quote_side, wallet_bps);

    FeeSplit {
        creator_meme,
        burn_meme: meme - creator_meme,
        creator_quote,
        creator_buyback_quote: quote_side - creator_quote,
        protocol_quote: quote - quote_side,
    }
}

/// Splits protocol-side USDC into (buyback, treasury, growth). Treasury and growth are
/// floored and the buyback takes the remainder. `stage` is 1 before graduation, 2 after.
pub fn split_protocol_usdc(amount: u256, stage: u8) -> (u256, u256, u256) {
    let (treasury_bps, growth_bps) = if stage == 1 {
        (STAGE1_TREASURY_BPS, STAGE1_GROWTH_BPS)
    } else {
        assert(stage == 2, 'STAGE');
        (STAGE2_TREASURY_BPS, STAGE2_GROWTH_BPS)
    };
    let treasury = bps_of(amount, treasury_bps.into());
    let growth = bps_of(amount, growth_bps.into());
    (amount - treasury - growth, treasury, growth)
}

/// Instant-trade fee. Returns (treasury_fee, growth_fee, net_in). The fee is floored;
/// growth takes the odd unit when the treasury share is floored.
pub fn instant_fee(amount_in: u256) -> (u256, u256, u256) {
    let fee = bps_of(amount_in, INSTANT_FEE_BPS.into());
    let treasury = bps_of(fee, INSTANT_FEE_TREASURY_BPS.into());
    (treasury, fee - treasury, amount_in - fee)
}

/// `floor(x * bps / 10000)`.
fn bps_of(x: u256, bps: u256) -> u256 {
    x * bps / BPS_DENOMINATOR.into()
}
