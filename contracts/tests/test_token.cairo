use core::num::traits::Bounded;
use openzeppelin::interfaces::token::erc20::{
    IERC20CamelOnlyDispatcher, IERC20CamelOnlyDispatcherTrait, IERC20CamelOnlySafeDispatcher,
    IERC20CamelOnlySafeDispatcherTrait, IERC20Dispatcher, IERC20DispatcherTrait,
    IERC20MetadataDispatcher, IERC20MetadataDispatcherTrait, IERC20SafeDispatcher,
    IERC20SafeDispatcherTrait,
};
use snforge_std::{
    ContractClassTrait, DeclareResultTrait, declare, start_cheat_block_timestamp,
    start_cheat_caller_address, stop_cheat_caller_address,
};
use starkets::constants::{DEV_BUY_MAX_OUT, TOTAL_SUPPLY, WALLET_CAP};
use starkets::interfaces::{ILaunchTokenDispatcher, ILaunchTokenDispatcherTrait};
use starknet::ContractAddress;

const START: u64 = 1_000_000;
const GUARD_END: u64 = START + 1800;

fn addr(value: felt252) -> ContractAddress {
    value.try_into().unwrap()
}

fn LAUNCHER() -> ContractAddress {
    addr('launcher')
}

fn ROUTER() -> ContractAddress {
    addr('trade_router')
}

// Stand-in for Ekubo Core, the address that receives tokens on every sell.
fn EXEMPT() -> ContractAddress {
    addr('exempt')
}

fn CREATOR() -> ContractAddress {
    addr('creator')
}

fn HOLDER() -> ContractAddress {
    addr('holder')
}

fn BUYER() -> ContractAddress {
    addr('buyer')
}

fn SPENDER() -> ContractAddress {
    addr('spender')
}

fn constructor_calldata(
    launcher: ContractAddress, trade_router: ContractAddress, guard_end: u64,
) -> Array<felt252> {
    let name: ByteArray = "Starkets Test Token";
    let symbol: ByteArray = "STT";
    let metadata_uri: ByteArray =
        "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
    let exempt = array![EXEMPT()];
    let mut calldata = array![];
    name.serialize(ref calldata);
    symbol.serialize(ref calldata);
    metadata_uri.serialize(ref calldata);
    launcher.serialize(ref calldata);
    trade_router.serialize(ref calldata);
    guard_end.serialize(ref calldata);
    exempt.span().serialize(ref calldata);
    calldata
}

/// Deploys a token with the clock set to `START` for that token.
fn deploy(guard_end: u64) -> ContractAddress {
    let class = declare("LaunchToken").unwrap().contract_class();
    let (address, _) = class
        .deploy(@constructor_calldata(LAUNCHER(), ROUTER(), guard_end))
        .unwrap();
    start_cheat_block_timestamp(address, START);
    address
}

/// Deploys with the given launcher and router and returns the constructor's panic data.
fn deploy_err(launcher: ContractAddress, trade_router: ContractAddress) -> felt252 {
    let class = declare("LaunchToken").unwrap().contract_class();
    match class.deploy(@constructor_calldata(launcher, trade_router, GUARD_END)) {
        Result::Ok(_) => panic!("deploy succeeded"),
        Result::Err(data) => *data.at(0),
    }
}

fn erc20(token: ContractAddress) -> IERC20Dispatcher {
    IERC20Dispatcher { contract_address: token }
}

/// `from` transfers `amount` to `to`.
fn send(token: ContractAddress, from: ContractAddress, to: ContractAddress, amount: u256) {
    start_cheat_caller_address(token, from);
    erc20(token).transfer(to, amount);
    stop_cheat_caller_address(token);
}

#[test]
fn test_supply_and_metadata() {
    let token = deploy(GUARD_END);
    let metadata = IERC20MetadataDispatcher { contract_address: token };
    let launch = ILaunchTokenDispatcher { contract_address: token };

    assert(erc20(token).total_supply() == TOTAL_SUPPLY, 'supply');
    assert(erc20(token).balance_of(LAUNCHER()) == TOTAL_SUPPLY, 'launcher balance');
    assert(metadata.decimals() == 18, 'decimals');
    assert(metadata.name() == "Starkets Test Token", 'name');
    assert(metadata.symbol() == "STT", 'symbol');
    assert(
        launch
            .metadata_uri() == "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
        'metadata uri',
    );
    assert(launch.guard_end() == GUARD_END, 'guard end');
    assert(launch.launcher() == LAUNCHER(), 'launcher');
}

#[test]
fn test_burn_reduces_supply() {
    let token = deploy(GUARD_END);
    send(token, LAUNCHER(), HOLDER(), 100);

    start_cheat_caller_address(token, HOLDER());
    ILaunchTokenDispatcher { contract_address: token }.burn(10);
    stop_cheat_caller_address(token);

    assert(erc20(token).total_supply() == TOTAL_SUPPLY - 10, 'supply');
    assert(erc20(token).balance_of(HOLDER()) == 90, 'holder balance');
}

#[test]
#[should_panic(expected: 'ERC20: insufficient balance')]
fn test_burn_more_than_balance_panics() {
    let token = deploy(GUARD_END);
    send(token, LAUNCHER(), HOLDER(), 100);

    start_cheat_caller_address(token, HOLDER());
    ILaunchTokenDispatcher { contract_address: token }.burn(101);
}

#[test]
#[should_panic(expected: 'LAUNCH_GUARD_CAP')]
fn test_guard_blocks_over_cap_in_window() {
    let token = deploy(GUARD_END);
    send(token, LAUNCHER(), HOLDER(), WALLET_CAP + 1);
    send(token, HOLDER(), BUYER(), WALLET_CAP + 1);
}

#[test]
#[should_panic(expected: 'LAUNCH_GUARD_CAP')]
fn test_guard_counts_existing_balance() {
    let token = deploy(GUARD_END);
    send(token, LAUNCHER(), BUYER(), WALLET_CAP);
    send(token, LAUNCHER(), HOLDER(), 1);
    send(token, HOLDER(), BUYER(), 1);
}

#[test]
fn test_guard_allows_exactly_cap_in_window() {
    let token = deploy(GUARD_END);
    send(token, LAUNCHER(), HOLDER(), WALLET_CAP);
    send(token, HOLDER(), BUYER(), WALLET_CAP);
    assert(erc20(token).balance_of(BUYER()) == WALLET_CAP, 'buyer balance');
}

#[test]
fn test_guard_allows_from_launcher_over_cap() {
    let token = deploy(GUARD_END);
    send(token, LAUNCHER(), CREATOR(), DEV_BUY_MAX_OUT);
    assert(erc20(token).balance_of(CREATOR()) == DEV_BUY_MAX_OUT, 'creator balance');
}

#[test]
fn test_guard_allows_exempt_recipient() {
    let token = deploy(GUARD_END);
    send(token, LAUNCHER(), HOLDER(), WALLET_CAP * 2);
    send(token, HOLDER(), EXEMPT(), WALLET_CAP * 2);
    assert(erc20(token).balance_of(EXEMPT()) == WALLET_CAP * 2, 'exempt balance');
}

#[test]
fn test_guard_allows_sell_to_exempt_in_window() {
    let token = deploy(GUARD_END);
    send(token, LAUNCHER(), EXEMPT(), WALLET_CAP * 2);
    send(token, LAUNCHER(), HOLDER(), WALLET_CAP);

    // Session-key sell: the router pulls from the holder straight into the pool.
    start_cheat_caller_address(token, ROUTER());
    erc20(token).transfer_from(HOLDER(), EXEMPT(), WALLET_CAP);
    stop_cheat_caller_address(token);

    assert(erc20(token).balance_of(EXEMPT()) == WALLET_CAP * 3, 'exempt balance');
    assert(erc20(token).balance_of(HOLDER()) == 0, 'holder balance');
}

#[test]
fn test_guard_lifts_after_window() {
    let token = deploy(GUARD_END);
    send(token, LAUNCHER(), HOLDER(), WALLET_CAP * 2);
    // The window is [deploy, guard_end): at exactly guard_end the cap no longer applies.
    start_cheat_block_timestamp(token, GUARD_END);
    send(token, HOLDER(), BUYER(), WALLET_CAP * 2);
    assert(erc20(token).balance_of(BUYER()) == WALLET_CAP * 2, 'buyer balance');
}

#[test]
fn test_guard_zero_means_off() {
    let token = deploy(0);
    send(token, LAUNCHER(), HOLDER(), WALLET_CAP * 2);
    send(token, HOLDER(), BUYER(), WALLET_CAP * 2);
    assert(erc20(token).balance_of(BUYER()) == WALLET_CAP * 2, 'buyer balance');
}

#[test]
#[feature("safe_dispatcher")]
fn test_trade_router_builtin_allowance() {
    let token = deploy(GUARD_END);
    send(token, LAUNCHER(), HOLDER(), 1000);
    assert(erc20(token).allowance(HOLDER(), ROUTER()) == Bounded::MAX, 'router allowance');
    assert(erc20(token).allowance(BUYER(), ROUTER()) == Bounded::MAX, 'router allowance any');

    start_cheat_caller_address(token, ROUTER());
    assert(erc20(token).transfer_from(HOLDER(), BUYER(), 400), 'router transfer_from');
    stop_cheat_caller_address(token);
    assert(erc20(token).balance_of(HOLDER()) == 600, 'holder balance');
    assert(erc20(token).balance_of(BUYER()) == 400, 'buyer balance');
    assert(erc20(token).allowance(HOLDER(), ROUTER()) == Bounded::MAX, 'allowance unchanged');

    start_cheat_caller_address(token, SPENDER());
    let result = IERC20SafeDispatcher { contract_address: token }
        .transfer_from(HOLDER(), SPENDER(), 1);
    stop_cheat_caller_address(token);
    match result {
        Result::Ok(_) => panic!("spender moved tokens without allowance"),
        Result::Err(data) => assert(*data.at(0) == 'ERC20: insufficient allowance', 'error'),
    }
    assert(erc20(token).balance_of(HOLDER()) == 600, 'holder balance after');
}

#[test]
#[feature("safe_dispatcher")]
fn test_trade_router_camel_transfer_from() {
    let token = deploy(GUARD_END);
    send(token, LAUNCHER(), HOLDER(), 1000);

    start_cheat_caller_address(token, ROUTER());
    assert(
        IERC20CamelOnlyDispatcher { contract_address: token }.transferFrom(HOLDER(), BUYER(), 400),
        'router transferFrom',
    );
    stop_cheat_caller_address(token);
    assert(erc20(token).balance_of(BUYER()) == 400, 'buyer balance');

    start_cheat_caller_address(token, SPENDER());
    let result = IERC20CamelOnlySafeDispatcher { contract_address: token }
        .transferFrom(HOLDER(), SPENDER(), 1);
    stop_cheat_caller_address(token);
    match result {
        Result::Ok(_) => panic!("spender moved tokens without allowance"),
        Result::Err(data) => assert(*data.at(0) == 'ERC20: insufficient allowance', 'error'),
    }
}

#[test]
#[should_panic(expected: 'ERC20: insufficient balance')]
fn test_trade_router_cannot_exceed_balance() {
    let token = deploy(GUARD_END);
    send(token, LAUNCHER(), HOLDER(), 1000);

    start_cheat_caller_address(token, ROUTER());
    erc20(token).transfer_from(HOLDER(), BUYER(), 1001);
}

#[test]
#[should_panic(expected: 'LAUNCH_GUARD_CAP')]
fn test_trade_router_respects_guard() {
    let token = deploy(GUARD_END);
    send(token, LAUNCHER(), HOLDER(), WALLET_CAP + 1);

    start_cheat_caller_address(token, ROUTER());
    erc20(token).transfer_from(HOLDER(), BUYER(), WALLET_CAP + 1);
}

#[test]
fn test_approve_router_keeps_max_allowance() {
    let token = deploy(GUARD_END);
    send(token, LAUNCHER(), HOLDER(), 1000);

    start_cheat_caller_address(token, HOLDER());
    erc20(token).approve(ROUTER(), 5);
    stop_cheat_caller_address(token);
    assert(erc20(token).allowance(HOLDER(), ROUTER()) == Bounded::MAX, 'router allowance');

    start_cheat_caller_address(token, ROUTER());
    erc20(token).transfer_from(HOLDER(), BUYER(), 1000);
    stop_cheat_caller_address(token);
    assert(erc20(token).balance_of(BUYER()) == 1000, 'buyer balance');
}

#[test]
fn test_other_spender_spends_allowance() {
    let token = deploy(GUARD_END);
    send(token, LAUNCHER(), HOLDER(), 1000);

    start_cheat_caller_address(token, HOLDER());
    erc20(token).approve(SPENDER(), 300);
    stop_cheat_caller_address(token);
    assert(erc20(token).allowance(HOLDER(), SPENDER()) == 300, 'allowance set');

    start_cheat_caller_address(token, SPENDER());
    erc20(token).transfer_from(HOLDER(), BUYER(), 200);
    stop_cheat_caller_address(token);
    assert(erc20(token).allowance(HOLDER(), SPENDER()) == 100, 'allowance spent');
    assert(erc20(token).balance_of(BUYER()) == 200, 'buyer balance');
}

#[test]
fn test_constructor_rejects_zero_launcher() {
    assert(deploy_err(0.try_into().unwrap(), ROUTER()) == 'ZERO_LAUNCHER', 'error');
}

#[test]
fn test_constructor_rejects_zero_trade_router() {
    assert(deploy_err(LAUNCHER(), 0.try_into().unwrap()) == 'ZERO_TRADE_ROUTER', 'error');
}

#[test]
fn test_trade_router_and_exempt_getters() {
    let token = deploy(GUARD_END);
    let launch = ILaunchTokenDispatcher { contract_address: token };
    assert(launch.trade_router() == ROUTER(), 'trade router');
    assert(launch.is_exempt(EXEMPT()), 'exempt');
    for account in array![HOLDER(), BUYER(), CREATOR(), ROUTER(), LAUNCHER()] {
        assert(!launch.is_exempt(account), 'not exempt');
    }
}
