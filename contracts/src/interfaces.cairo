//! External interfaces of the Starkets contracts.

use starknet::ContractAddress;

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
