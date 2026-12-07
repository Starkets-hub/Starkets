//! Shared helpers for tests that run against a Starknet mainnet fork.

use snforge_std::{map_entry_address, store};
use starknet::ContractAddress;

fn addr(value: felt252) -> ContractAddress {
    value.try_into().unwrap()
}

// Ekubo, Starknet mainnet.
pub fn CORE() -> ContractAddress {
    addr(0x00000005dd3D2F4429AF886cD1a3b08289DBcEa99A294197E9eB43b0e0325b4b)
}

pub fn POSITIONS() -> ContractAddress {
    addr(0x02e0af29598b407c8716b17f6d2795eca1b471413fa03fb145a5e33722184067)
}

pub fn POSITIONS_NFT() -> ContractAddress {
    addr(0x07b696af58c967c1b14c9dde0ace001720635a660a8e90c565ea459345318b30)
}

// Ekubo Router v3.0.13.
pub fn ROUTER() -> ContractAddress {
    addr(0x0199741822c2dc722f6f605204f35e56dbc23bceed54818168c4c49e4fb8737e)
}

// Quote tokens.
pub fn STRK() -> ContractAddress {
    addr(0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d)
}

pub fn ETH() -> ContractAddress {
    addr(0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7)
}

// Native USDC (6 decimals), not bridged USDC.e (0x053c91...68a8). Per Ekubo's public API
// (prod-api.ekubo.org/overview/pairs, 2026-12-08), native USDC has about 8x the pool TVL
// of USDC.e across Starknet pairs (about 1.6M vs 0.2M USD), and the STRK/USDC pool holds
// over 1M USD against about 19k USD for STRK/USDC.e.
pub fn USDC() -> ContractAddress {
    addr(0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb)
}

// Plain test accounts.
pub fn USER() -> ContractAddress {
    addr(0xa11ce)
}

pub fn OTHER() -> ContractAddress {
    addr(0xb0b)
}

/// Sets `to`'s balance of `token` to `amount` by writing the token's ERC20 balance map
/// directly. Total supply is left unchanged. STRK and ETH use the OpenZeppelin layout
/// (`ERC20_balances`); the Circle USDC contract names its map `balances`. Both names were
/// checked against live balances on the fork.
pub fn fund(token: ContractAddress, to: ContractAddress, amount: u256) {
    let map = if token == USDC() {
        selector!("balances")
    } else {
        selector!("ERC20_balances")
    };
    let slot = map_entry_address(map, array![to.into()].span());
    store(token, slot, array![amount.low.into(), amount.high.into()].span());
}
