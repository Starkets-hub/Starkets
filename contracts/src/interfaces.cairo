//! External interfaces of the Starkets contracts.

use starknet::ContractAddress;
use crate::ekubo::i129;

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
