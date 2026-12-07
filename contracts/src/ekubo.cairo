//! ABI-compatible declarations for the parts of Ekubo used by Starkets.
//!
//! These are our own declarations. Field order and types match the deployed Ekubo
//! class ABI, so values serialize identically across the call boundary. No Ekubo
//! source is vendored.

use starknet::ContractAddress;

/// Signed 129-bit integer: magnitude plus sign flag (`sign == true` means negative).
#[derive(Copy, Drop, Serde, PartialEq, Debug, starknet::Store)]
pub struct i129 {
    pub mag: u128,
    pub sign: bool,
}

/// Identifies a pool. `token0` must be numerically below `token1`.
/// `fee` is a 0.128 fixed-point fraction (1% is 2**128 / 100).
#[derive(Copy, Drop, Serde, PartialEq, Debug, starknet::Store)]
pub struct PoolKey {
    pub token0: ContractAddress,
    pub token1: ContractAddress,
    pub fee: u128,
    pub tick_spacing: u128,
    pub extension: ContractAddress,
}

/// Tick range of a position.
#[derive(Copy, Drop, Serde, PartialEq, Debug, starknet::Store)]
pub struct Bounds {
    pub lower: i129,
    pub upper: i129,
}

/// Current pool price: sqrt(price) as a 128.128 fixed-point number, and the matching tick.
#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct PoolPrice {
    pub sqrt_ratio: u256,
    pub tick: i129,
}

/// Token balance changes of a swap, from the caller's point of view.
#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct Delta {
    pub amount0: i129,
    pub amount1: i129,
}

/// One hop of a multihop swap.
#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct RouteNode {
    pub pool_key: PoolKey,
    pub sqrt_ratio_limit: u256,
    pub skip_ahead: u128,
}

/// Swap amount. A positive `amount` is the exact input of `token`; a negative one is the
/// exact output of `token`.
#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct TokenAmount {
    pub token: ContractAddress,
    pub amount: i129,
}

/// State of a position as reported by `IPositions::get_token_info`.
#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct GetTokenInfoResult {
    pub pool_price: PoolPrice,
    pub liquidity: u128,
    pub amount0: u128,
    pub amount1: u128,
    pub fees0: u128,
    pub fees1: u128,
}

#[starknet::interface]
pub trait ICore<TContractState> {
    fn get_pool_price(self: @TContractState, pool_key: PoolKey) -> PoolPrice;
    fn maybe_initialize_pool(
        ref self: TContractState, pool_key: PoolKey, initial_tick: i129,
    ) -> Option<u256>;
}

#[starknet::interface]
pub trait IPositions<TContractState> {
    fn get_nft_address(self: @TContractState) -> ContractAddress;
    fn mint_and_deposit_and_clear_both(
        ref self: TContractState, pool_key: PoolKey, bounds: Bounds, min_liquidity: u128,
    ) -> (u64, u128, u256, u256);
    fn collect_fees(
        ref self: TContractState, id: u64, pool_key: PoolKey, bounds: Bounds,
    ) -> (u128, u128);
    fn get_token_info(
        self: @TContractState, id: u64, pool_key: PoolKey, bounds: Bounds,
    ) -> GetTokenInfoResult;
}

#[starknet::interface]
pub trait IRouter<TContractState> {
    fn multihop_swap(
        ref self: TContractState, route: Array<RouteNode>, token_amount: TokenAmount,
    ) -> Array<Delta>;
    fn quote_multihop_swap(
        self: @TContractState, route: Array<RouteNode>, token_amount: TokenAmount,
    ) -> Array<Delta>;
}

/// Sweeps tokens held by Positions or the Router to a recipient. Ekubo's ABI declares
/// `clear*` as view functions, so this subset does too.
#[starknet::interface]
pub trait IClear<TContractState> {
    fn clear_minimum_to_recipient(
        self: @TContractState, token: ContractAddress, minimum: u256, recipient: ContractAddress,
    ) -> u256;
}
