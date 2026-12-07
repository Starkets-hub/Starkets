//! External interfaces of the Starkets contracts.

use starknet::ContractAddress;
use crate::ekubo::{Bounds, PoolKey, i129};

/// Launch token surface beyond standard ERC20 and ERC20 metadata.
#[starknet::interface]
pub trait ILaunchToken<TContractState> {
    /// Burns `amount` tokens from the caller's balance and reduces the total supply.
    fn burn(ref self: TContractState, amount: u256);
    fn metadata_uri(self: @TContractState) -> ByteArray;
    /// Unix timestamp at which the launch guard ends. 0 means the guard was never active.
    fn guard_end(self: @TContractState) -> u64;
    /// Address that received the full supply at deployment.
    fn launcher(self: @TContractState) -> ContractAddress;
}

/// Launch parameters of one quote token.
#[derive(Copy, Drop, Serde, starknet::Store, PartialEq, Debug)]
pub struct QuoteConfig {
    /// Tick of (quote raw / meme raw) at the target opening FDV, with the meme token as
    /// token0.
    pub start_tick: i129,
    pub is_stock: bool,
    /// Launches against a disabled quote are rejected.
    pub enabled: bool,
}

/// Registry of quote tokens a launch may be paired with.
#[starknet::interface]
pub trait IQuoteRegistry<TContractState> {
    /// Config of `token`. An unknown token returns the zero config, with `enabled == false`.
    fn get_quote(self: @TContractState, token: ContractAddress) -> QuoteConfig;
    /// Owner only. Queues `config` for `token` with eta `now + QUOTE_TIMELOCK_SECONDS`.
    /// Overwrites any pending entry for the token and restarts its eta.
    fn propose(ref self: TContractState, token: ContractAddress, config: QuoteConfig);
    /// Applies the pending config of `token` once the eta has passed. Callable by anyone.
    fn execute(ref self: TContractState, token: ContractAddress);
    /// Owner only. Drops the pending config of `token`.
    fn cancel(ref self: TContractState, token: ContractAddress);
    /// Owner only. Emergency switch: flips `enabled` immediately, without the timelock.
    /// Only valid for a token that already has a live config.
    fn set_enabled(ref self: TContractState, token: ContractAddress, enabled: bool);
    /// Pending config and its eta. Nothing pending returns the zero config and eta 0.
    fn pending(self: @TContractState, token: ContractAddress) -> (QuoteConfig, u64);
}

/// Arguments of `ILauncher::launch`.
#[derive(Drop, Serde)]
pub struct LaunchParams {
    /// 1 to `NAME_MAX_BYTES` bytes.
    pub name: ByteArray,
    /// 1 to `SYMBOL_MAX_BYTES` bytes.
    pub symbol: ByteArray,
    pub metadata_uri: ByteArray,
    /// Must be enabled in the quote registry.
    pub quote_token: ContractAddress,
    /// Pool fee in basis points, fixed for the life of the pool.
    pub tax_bps: u16,
    /// Share of the creator side of fees paid to `payout_wallet`; the rest buys back and burns.
    pub creator_wallet_bps: u16,
    pub payout_wallet: ContractAddress,
    /// One of the guard options in `constants`; 0 disables the launch guard.
    pub guard_seconds: u64,
    /// Quote the caller spends on the dev buy; 0 skips it. Pulled with `transfer_from`.
    pub dev_buy_quote_amount: u128,
    /// Least meme the dev buy must return.
    pub dev_buy_min_out: u128,
    /// Combined with the caller address into the token's deploy salt.
    pub salt: felt252,
    /// Set by agent front ends; recorded only.
    pub via_agent: bool,
}

/// Launch record of one token, frozen at launch except for the graduation fields.
#[derive(Copy, Drop, Serde, starknet::Store)]
pub struct LaunchInfo {
    pub creator: ContractAddress,
    pub payout_wallet: ContractAddress,
    pub quote_token: ContractAddress,
    pub pool_key: PoolKey,
    pub bounds: Bounds,
    /// Ekubo position NFT id. The launcher holds the NFT for good.
    pub position_id: u64,
    pub meme_is_token0: bool,
    pub initial_tick: i129,
    pub tax_bps: u16,
    pub creator_wallet_bps: u16,
    pub launched_at: u64,
    pub graduated: bool,
    pub grad_first_seen: u64,
    pub via_agent: bool,
}

/// Deploys launch tokens and holds their liquidity positions.
#[starknet::interface]
pub trait ILauncher<TContractState> {
    /// Deploys a token, locks its whole supply in a single-sided Ekubo position and runs the
    /// optional dev buy. Returns the token address.
    fn launch(ref self: TContractState, params: LaunchParams) -> ContractAddress;
    /// Launch record of `token`. Panics with `'UNKNOWN_TOKEN'` for a token this launcher did
    /// not deploy.
    fn info(self: @TContractState, token: ContractAddress) -> LaunchInfo;
}
