//! Shared helpers for tests that run against a Starknet mainnet fork.

use core::pedersen::pedersen;
use openzeppelin::interfaces::token::erc20::{IERC20Dispatcher, IERC20DispatcherTrait};
use openzeppelin::utils::deployments::calculate_contract_address_from_deploy_syscall;
use snforge_std::{
    ContractClassTrait, DeclareResultTrait, declare, map_entry_address, start_cheat_caller_address,
    stop_cheat_caller_address, store,
};
use starkets::constants::{MAX_SQRT_RATIO, MIN_SQRT_RATIO};
use starkets::ekubo::{
    IClearDispatcher, IClearDispatcherTrait, IRouterDispatcher, IRouterDispatcherTrait, PoolKey,
    RouteNode, TokenAmount, i129,
};
use starkets::interfaces::{
    IFeeRouterDispatcher, IFeeRouterDispatcherTrait, ILauncherDispatcher, ILauncherDispatcherTrait,
    LaunchParams, QuoteConfig,
};
use starknet::{ClassHash, ContractAddress};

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

pub fn REGISTRY_OWNER() -> ContractAddress {
    addr('REGISTRY_OWNER')
}

// FeeRouter roles.
pub fn FEE_OWNER() -> ContractAddress {
    addr('FEE_OWNER')
}

pub fn TREASURY() -> ContractAddress {
    addr('TREASURY')
}

pub fn GROWTH() -> ContractAddress {
    addr('GROWTH')
}

pub fn KEEPER() -> ContractAddress {
    addr('KEEPER')
}

// Treasury inflow at which the FeeRouter moves to stage 2: 10,000 USDC, small enough to
// cross in a test. The production default is 50,000 USDC (spec section 5.3).
pub const STAGE_THRESHOLD_USDC: u256 = 10_000 * 1_000_000;

// Meme-as-token0 start ticks for a $4,500 opening FDV, from `scripts/start_ticks.py`.
// USD prices are read from Ekubo pools at the fork block (fee 0.05%, tick spacing 1000),
// valuing native USDC at $1.00.
//
// STRK: $0.0534, from the USDC/STRK pool, sqrt_ratio
// 1472410367698359956418201195194738622058306428 (tick 30560796).
// `start_ticks.py 0.0534 18` -> `9381493 true`.
pub const STRK_START_TICK: i129 = i129 { mag: 9381493, sign: true };
// ETH: $1,469.27, from the USDC/ETH pool, sqrt_ratio
// 8877467912007900651661709076533060722229248 (tick 20338512).
// `start_ticks.py 1469.27 18` -> `19603963 true`.
pub const ETH_START_TICK: i129 = i129 { mag: 19603963, sign: true };
// USDC: $1.00. `start_ticks.py 1 6` -> `39942474 true`.
pub const USDC_START_TICK: i129 = i129 { mag: 39942474, sign: true };

#[derive(Copy, Drop)]
pub struct Stack {
    pub launcher: ContractAddress,
    pub fee_router: ContractAddress,
    pub trade_router: ContractAddress,
    pub registry: ContractAddress,
    pub token_class: ClassHash,
}

fn live_quote(start_tick: i129) -> QuoteConfig {
    QuoteConfig { start_tick, is_stock: false, enabled: true }
}

/// Deploys a FeeRouter paying native USDC to `TREASURY` and `GROWTH`, swapping through
/// the mainnet Ekubo Router, with `STAGE_THRESHOLD_USDC`. No launcher is set.
pub fn deploy_fee_router() -> ContractAddress {
    let mut calldata = array![];
    FEE_OWNER().serialize(ref calldata);
    USDC().serialize(ref calldata);
    TREASURY().serialize(ref calldata);
    GROWTH().serialize(ref calldata);
    STAGE_THRESHOLD_USDC.serialize(ref calldata);
    KEEPER().serialize(ref calldata);
    ROUTER().serialize(ref calldata);
    let (fee_router, _) = declare("FeeRouter").unwrap().contract_class().deploy(@calldata).unwrap();
    fee_router
}

/// Deploys a TradeRouter paying its fee to the wallets of `fee_router`, swapping through the
/// mainnet Ekubo Router.
pub fn deploy_trade_router(fee_router: ContractAddress) -> ContractAddress {
    let mut calldata = array![];
    fee_router.serialize(ref calldata);
    ROUTER().serialize(ref calldata);
    let (trade_router, _) = declare("TradeRouter")
        .unwrap()
        .contract_class()
        .deploy(@calldata)
        .unwrap();
    trade_router
}

/// Declares the LaunchToken class, deploys the QuoteRegistry with STRK, USDC and ETH
/// enabled, deploys the FeeRouter and the TradeRouter, deploys the Launcher against the
/// mainnet Ekubo contracts and registers it with the FeeRouter.
pub fn deploy_stack() -> Stack {
    let token_class = *declare("LaunchToken").unwrap().contract_class().class_hash;

    let initial = array![
        (STRK(), live_quote(STRK_START_TICK)), (USDC(), live_quote(USDC_START_TICK)),
        (ETH(), live_quote(ETH_START_TICK)),
    ];
    let mut calldata = array![];
    REGISTRY_OWNER().serialize(ref calldata);
    initial.span().serialize(ref calldata);
    let (registry, _) = declare("QuoteRegistry")
        .unwrap()
        .contract_class()
        .deploy(@calldata)
        .unwrap();

    let fee_router = deploy_fee_router();
    let trade_router = deploy_trade_router(fee_router);

    let mut calldata = array![];
    token_class.serialize(ref calldata);
    registry.serialize(ref calldata);
    fee_router.serialize(ref calldata);
    trade_router.serialize(ref calldata);
    CORE().serialize(ref calldata);
    POSITIONS().serialize(ref calldata);
    ROUTER().serialize(ref calldata);
    let (launcher, _) = declare("Launcher").unwrap().contract_class().deploy(@calldata).unwrap();

    start_cheat_caller_address(fee_router, FEE_OWNER());
    IFeeRouterDispatcher { contract_address: fee_router }.set_launcher(launcher);
    stop_cheat_caller_address(fee_router);

    Stack { launcher, fee_router, trade_router, registry, token_class }
}

// Fixed clock for launch tests, so a token's constructor calldata (and so its address) is
// predictable.
pub const NOW: u64 = 1_800_000_000;

/// Addresses the Launcher passes to a token launched now as guard-exempt, in its order. The
/// fee wallets are the FeeRouter's current ones.
pub fn exempt(stack: Stack) -> Array<ContractAddress> {
    let fees = IFeeRouterDispatcher { contract_address: stack.fee_router };
    array![
        CORE(), POSITIONS(), ROUTER(), stack.launcher, stack.trade_router, stack.fee_router,
        fees.treasury(), fees.growth(),
    ]
}

/// Address the Launcher's `deploy_syscall` gives the token for `creator` and `p`, at `NOW`.
pub fn predict(stack: Stack, creator: ContractAddress, p: @LaunchParams) -> ContractAddress {
    let guard_end = if *p.guard_seconds == 0 {
        0
    } else {
        NOW + *p.guard_seconds
    };
    let mut calldata = array![];
    p.name.serialize(ref calldata);
    p.symbol.serialize(ref calldata);
    p.metadata_uri.serialize(ref calldata);
    stack.launcher.serialize(ref calldata);
    stack.trade_router.serialize(ref calldata);
    guard_end.serialize(ref calldata);
    exempt(stack).span().serialize(ref calldata);
    calculate_contract_address_from_deploy_syscall(
        pedersen(creator.into(), *p.salt), stack.token_class, calldata.span(), stack.launcher,
    )
}

/// `a < b` as unsigned address values, the order Ekubo requires of token0 and token1.
pub fn below(a: ContractAddress, b: ContractAddress) -> bool {
    let a: felt252 = a.into();
    let b: felt252 = b.into();
    let a: u256 = a.into();
    a < b.into()
}

/// Sets `p.salt` to the first salt whose token sorts below (`token0`) or above the quote.
pub fn pick_salt(stack: Stack, creator: ContractAddress, ref p: LaunchParams, token0: bool) {
    let mut salt = 1;
    loop {
        p.salt = salt;
        if below(predict(stack, creator, @p), p.quote_token) == token0 {
            break;
        }
        salt += 1;
    }
}

/// Calls `launch` with `creator` as the caller. Returns the token.
pub fn launch_as(
    launcher: ILauncherDispatcher, creator: ContractAddress, p: LaunchParams,
) -> ContractAddress {
    start_cheat_caller_address(launcher.contract_address, creator);
    let token = launcher.launch(p);
    stop_cheat_caller_address(launcher.contract_address);
    token
}

pub fn balance(token: ContractAddress, account: ContractAddress) -> u256 {
    IERC20Dispatcher { contract_address: token }.balance_of(account)
}

pub fn supply(token: ContractAddress) -> u256 {
    IERC20Dispatcher { contract_address: token }.total_supply()
}

/// Swaps an exact `amount` of `token_in` for `token_out` through the Ekubo Router, the
/// way a wallet does it: `trader` sends the input to the Router, the swap runs, the output
/// is cleared to `trader` and any unspent input is refunded. Returns the amount out.
fn swap(
    trader: ContractAddress,
    pool_key: PoolKey,
    token_in: ContractAddress,
    token_out: ContractAddress,
    amount: u128,
) -> u256 {
    start_cheat_caller_address(token_in, trader);
    IERC20Dispatcher { contract_address: token_in }.transfer(ROUTER(), amount.into());
    stop_cheat_caller_address(token_in);

    // Ekubo prices token1 in token0. Buying token0 (paying token1) raises the price.
    let sqrt_ratio_limit = if token_in == pool_key.token1 {
        MAX_SQRT_RATIO
    } else {
        MIN_SQRT_RATIO
    };
    IRouterDispatcher { contract_address: ROUTER() }
        .multihop_swap(
            array![RouteNode { pool_key, sqrt_ratio_limit, skip_ahead: 0 }],
            TokenAmount { token: token_in, amount: i129 { mag: amount, sign: false } },
        );
    let clear = IClearDispatcher { contract_address: ROUTER() };
    let out = clear.clear_minimum_to_recipient(token_out, 0, trader);
    clear.clear_minimum_to_recipient(token_in, 0, trader);
    out
}

/// Buys `meme` with an exact `amount` of `quote` held by `buyer`. Returns the meme out.
pub fn buy(
    buyer: ContractAddress,
    pool_key: PoolKey,
    meme: ContractAddress,
    quote: ContractAddress,
    amount: u128,
) -> u256 {
    swap(buyer, pool_key, quote, meme, amount)
}

/// Sells an exact `amount` of `meme` held by `seller` for `quote`. Returns the quote out.
pub fn sell(
    seller: ContractAddress,
    pool_key: PoolKey,
    meme: ContractAddress,
    quote: ContractAddress,
    amount: u128,
) -> u256 {
    swap(seller, pool_key, meme, quote, amount)
}
