use openzeppelin::interfaces::ownable::{
    IOwnableTwoStepCamelOnlySafeDispatcher, IOwnableTwoStepCamelOnlySafeDispatcherTrait,
    IOwnableTwoStepDispatcher, IOwnableTwoStepDispatcherTrait, IOwnableTwoStepSafeDispatcher,
    IOwnableTwoStepSafeDispatcherTrait,
};
use openzeppelin::interfaces::token::erc20::{IERC20Dispatcher, IERC20DispatcherTrait};
use snforge_std::{
    ContractClassTrait, DeclareResultTrait, EventSpyAssertionsTrait, EventSpyTrait,
    EventsFilterTrait, declare, spy_events, start_cheat_block_timestamp_global,
    start_cheat_caller_address, start_mock_call, stop_cheat_caller_address,
};
use starkets::constants::{MAX_SQRT_RATIO, MIN_SQRT_RATIO, TOTAL_SUPPLY, WAD};
use starkets::ekubo::{
    Bounds, ICoreDispatcher, ICoreDispatcherTrait, IRouterDispatcher, IRouterDispatcherTrait,
    PoolKey, RouteNode, TokenAmount, i129,
};
use starkets::fee_router::FeeRouter;
use starkets::interfaces::{
    IFeeRouterDispatcher, IFeeRouterDispatcherTrait, IFeeRouterSafeDispatcher,
    IFeeRouterSafeDispatcherTrait, ILauncherDispatcher, ILauncherDispatcherTrait, LaunchInfo,
    LaunchParams,
};
use starknet::ContractAddress;
use super::fork_utils::{
    CORE, FEE_OWNER, GROWTH, KEEPER, OTHER, ROUTER, STAGE_THRESHOLD_USDC, STRK, Stack, TREASURY,
    USDC, deploy_fee_router, deploy_stack, fund,
};

// One USDC in raw units.
const USD: u256 = 1_000_000;
// Fee of the live STRK/USDC pool at tick spacing 1000 (about 0.05%).
const STRK_USDC_FEE: u128 = 170141183460469235273462165868118016;
const NOW: u64 = 1_800_000_000;

fn addr(value: felt252) -> ContractAddress {
    value.try_into().unwrap()
}

fn zero() -> ContractAddress {
    0.try_into().unwrap()
}

// Stand-ins for the unit tests, which run without a Launcher or real tokens.
fn LAUNCHER() -> ContractAddress {
    addr('LAUNCHER')
}

fn MEME() -> ContractAddress {
    addr('MEME')
}

fn PLATFORM() -> ContractAddress {
    addr('PLATFORM')
}

fn CREATOR() -> ContractAddress {
    addr('creator')
}

fn fee_router(address: ContractAddress) -> IFeeRouterDispatcher {
    IFeeRouterDispatcher { contract_address: address }
}

fn safe(address: ContractAddress) -> IFeeRouterSafeDispatcher {
    IFeeRouterSafeDispatcher { contract_address: address }
}

fn balance(token: ContractAddress, account: ContractAddress) -> u256 {
    IERC20Dispatcher { contract_address: token }.balance_of(account)
}

fn supply(token: ContractAddress) -> u256 {
    IERC20Dispatcher { contract_address: token }.total_supply()
}

fn expect_err(result: Result<(), Array<felt252>>, error: felt252) {
    match result {
        Result::Ok(_) => panic!("call succeeded, expected {}", error),
        Result::Err(data) => {
            if *data.at(0) != error {
                println!("expected {}, got {:?}", error, data);
            }
            assert(*data.at(0) == error, 'wrong error');
        },
    }
}

/// FeeRouter with `LAUNCHER()` as its launcher.
fn setup_unit() -> ContractAddress {
    let fr = deploy_fee_router();
    as_owner(fr);
    fee_router(fr).set_launcher(LAUNCHER());
    stop_cheat_caller_address(fr);
    fr
}

fn as_owner(fr: ContractAddress) {
    start_cheat_caller_address(fr, FEE_OWNER());
}

/// Makes the stand-in `LAUNCHER()` answer `info` for any token, as if it had launched it, so
/// `set_platform_token` accepts the stand-in tokens of the unit tests.
fn mock_launcher_info() {
    let zero_tick = i129 { mag: 0, sign: false };
    let info = LaunchInfo {
        creator: CREATOR(),
        payout_wallet: CREATOR(),
        quote_token: USDC(),
        pool_key: PoolKey {
            token0: PLATFORM(), token1: USDC(), fee: 0, tick_spacing: 1000, extension: zero(),
        },
        bounds: Bounds { lower: zero_tick, upper: zero_tick },
        position_id: 1,
        meme_is_token0: true,
        initial_tick: zero_tick,
        tax_bps: 100,
        creator_wallet_bps: 5000,
        launched_at: NOW,
        graduated: false,
        grad_first_seen: 0,
        via_agent: false,
    };
    start_mock_call(LAUNCHER(), selector!("info"), info);
}

fn set_platform(fr: ContractAddress, token: ContractAddress) {
    mock_launcher_info();
    as_owner(fr);
    fee_router(fr).set_platform_token(token);
    stop_cheat_caller_address(fr);
}

/// Calls `notify` as `launcher` without moving any tokens.
fn notify_as(
    fr: ContractAddress,
    launcher: ContractAddress,
    meme: ContractAddress,
    quote: ContractAddress,
    creator_buyback_quote: u256,
    protocol_quote: u256,
) {
    start_cheat_caller_address(fr, launcher);
    fee_router(fr).notify(meme, quote, creator_buyback_quote, protocol_quote);
    stop_cheat_caller_address(fr);
}

/// Transfers the fees into the FeeRouter, then notifies it as `launcher`, the way the
/// Launcher's `collect` does.
fn credit(
    fr: ContractAddress,
    launcher: ContractAddress,
    meme: ContractAddress,
    quote: ContractAddress,
    creator_buyback_quote: u256,
    protocol_quote: u256,
) {
    // `fund` sets an absolute balance.
    fund(quote, fr, balance(quote, fr) + creator_buyback_quote + protocol_quote);
    notify_as(fr, launcher, meme, quote, creator_buyback_quote, protocol_quote);
}

fn split(fr: ContractAddress) {
    // Anyone may split.
    start_cheat_caller_address(fr, OTHER());
    fee_router(fr).split_usdc();
    stop_cheat_caller_address(fr);
}

fn strk_usdc_key() -> PoolKey {
    PoolKey {
        token0: USDC(), token1: STRK(), fee: STRK_USDC_FEE, tick_spacing: 1000, extension: zero(),
    }
}

/// Single-hop route paying `token_in` with no price limit.
fn route(pool_key: PoolKey, token_in: ContractAddress) -> Array<RouteNode> {
    // Paying token1 buys token0 and raises the price.
    let sqrt_ratio_limit = if token_in == pool_key.token1 {
        MAX_SQRT_RATIO
    } else {
        MIN_SQRT_RATIO
    };
    array![RouteNode { pool_key, sqrt_ratio_limit, skip_ahead: 0 }]
}

/// Ekubo's quote for an exact-input swap of `amount` `token_in` along `route`.
fn quote_out(route: Array<RouteNode>, token_in: ContractAddress, amount: u256) -> u256 {
    let deltas = IRouterDispatcher { contract_address: ROUTER() }
        .quote_multihop_swap(
            route,
            TokenAmount {
                token: token_in, amount: i129 { mag: amount.try_into().unwrap(), sign: false },
            },
        );
    let last = *deltas.at(deltas.len() - 1);
    // The output is the negative side of the last hop.
    if last.amount0.sign {
        last.amount0.mag.into()
    } else {
        last.amount1.mag.into()
    }
}

fn launch_params(quote: ContractAddress, salt: felt252) -> LaunchParams {
    LaunchParams {
        name: "Starkets Test Token",
        symbol: "STT",
        metadata_uri: "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
        quote_token: quote,
        tax_bps: 100,
        creator_wallet_bps: 5000,
        payout_wallet: CREATOR(),
        guard_seconds: 1800,
        dev_buy_quote_amount: 0,
        dev_buy_min_out: 0,
        salt,
        via_agent: false,
    }
}

/// Deploys the stack and launches a token against `quote`. Returns the stack, the token and
/// its pool key.
fn stack_with_launch(quote: ContractAddress) -> (Stack, ContractAddress, PoolKey) {
    start_cheat_block_timestamp_global(NOW);
    let stack = deploy_stack();
    let launcher = ILauncherDispatcher { contract_address: stack.launcher };
    start_cheat_caller_address(stack.launcher, CREATOR());
    let token = launcher.launch(launch_params(quote, 1));
    stop_cheat_caller_address(stack.launcher);
    (stack, token, launcher.info(token).pool_key)
}

// ---------------------------------------------------------------------------------------
// Access control and accounting, no fork needed.

#[test]
#[feature("safe_dispatcher")]
fn test_notify_only_launcher() {
    let fr = deploy_fee_router();
    // Before `set_launcher` nobody may notify, including a zero caller, which would match
    // the unset launcher.
    for caller in array![LAUNCHER(), zero()] {
        start_cheat_caller_address(fr, caller);
        expect_err(safe(fr).notify(MEME(), STRK(), 1, 1), 'ONLY_LAUNCHER');
        stop_cheat_caller_address(fr);
    }

    as_owner(fr);
    fee_router(fr).set_launcher(LAUNCHER());
    stop_cheat_caller_address(fr);

    for caller in array![OTHER(), FEE_OWNER(), KEEPER(), zero()] {
        start_cheat_caller_address(fr, caller);
        expect_err(safe(fr).notify(MEME(), STRK(), 1, 1), 'ONLY_LAUNCHER');
        stop_cheat_caller_address(fr);
    }

    let mut spy = spy_events();
    notify_as(fr, LAUNCHER(), MEME(), STRK(), 7, 11);
    notify_as(fr, LAUNCHER(), MEME(), STRK(), 1, 2);
    notify_as(fr, LAUNCHER(), MEME(), USDC(), 3, 5);
    let r = fee_router(fr);
    assert(r.pending_creator_buyback(MEME(), STRK()) == 8, 'creator buyback strk');
    assert(r.pending_creator_buyback(MEME(), USDC()) == 3, 'creator buyback usdc');
    assert(r.pending_protocol(STRK()) == 13, 'protocol strk');
    // USDC protocol fees skip conversion.
    assert(r.pending_protocol(USDC()) == 0, 'protocol usdc');
    assert(r.unsplit_usdc() == 5, 'unsplit');
    assert(r.pending_platform_buyback(STRK()) == 0, 'platform strk');
    assert(r.pending_platform_buyback(USDC()) == 0, 'platform usdc');
    spy
        .assert_emitted(
            @array![
                (
                    fr,
                    FeeRouter::Event::Notified(
                        FeeRouter::Notified {
                            meme: MEME(),
                            quote: STRK(),
                            creator_buyback_quote: 7,
                            protocol_quote: 11,
                        },
                    ),
                ),
            ],
        );
}

#[test]
fn test_platform_pool_protocol_goes_to_buyback() {
    let fr = setup_unit();
    let r = fee_router(fr);
    // Before the platform token is set, its pools are treated like any other.
    notify_as(fr, LAUNCHER(), PLATFORM(), STRK(), 0, 30);
    assert(r.pending_protocol(STRK()) == 30, 'before set');

    set_platform(fr, PLATFORM());
    notify_as(fr, LAUNCHER(), PLATFORM(), USDC(), 7, 100);
    notify_as(fr, LAUNCHER(), PLATFORM(), STRK(), 0, 50);
    assert(r.pending_platform_buyback(USDC()) == 100, 'platform usdc');
    assert(r.pending_platform_buyback(STRK()) == 50, 'platform strk');
    // Nothing went to the stage split or the conversion queue.
    assert(r.unsplit_usdc() == 0, 'unsplit');
    assert(r.pending_protocol(STRK()) == 30, 'protocol strk');
    // The creator side is unaffected.
    assert(r.pending_creator_buyback(PLATFORM(), USDC()) == 7, 'creator buyback');

    // Other tokens' protocol fees still follow the normal path.
    notify_as(fr, LAUNCHER(), MEME(), USDC(), 0, 9);
    assert(r.unsplit_usdc() == 9, 'other unsplit');
    assert(r.pending_platform_buyback(USDC()) == 100, 'platform unchanged');
}

#[test]
#[feature("safe_dispatcher")]
fn test_keeper_only() {
    let fr = setup_unit();
    set_platform(fr, PLATFORM());
    // Pending balances exist, so only the keeper check stands in the way.
    notify_as(fr, LAUNCHER(), MEME(), STRK(), 10, 10);
    notify_as(fr, LAUNCHER(), PLATFORM(), STRK(), 0, 10);
    let key = strk_usdc_key();
    for caller in array![OTHER(), FEE_OWNER(), LAUNCHER(), TREASURY(), zero()] {
        start_cheat_caller_address(fr, caller);
        expect_err(safe(fr).convert_protocol(STRK(), route(key, STRK()), 0), 'ONLY_KEEPER');
        expect_err(
            safe(fr).execute_creator_buyback(MEME(), STRK(), route(key, STRK()), 0), 'ONLY_KEEPER',
        );
        expect_err(safe(fr).execute_platform_buyback(STRK(), route(key, STRK()), 0), 'ONLY_KEEPER');
        stop_cheat_caller_address(fr);
    }
}

#[test]
#[feature("safe_dispatcher")]
fn test_set_once_guards() {
    let fr = deploy_fee_router();
    let r = fee_router(fr);
    let s = safe(fr);
    assert(r.launcher() == zero(), 'launcher unset');
    assert(r.platform_token() == zero(), 'platform unset');
    assert(r.keeper() == KEEPER(), 'keeper');

    // Owner only.
    start_cheat_caller_address(fr, OTHER());
    expect_err(s.set_launcher(LAUNCHER()), 'Caller is not the owner');
    expect_err(s.set_platform_token(PLATFORM()), 'Caller is not the owner');
    expect_err(s.set_keeper(OTHER()), 'Caller is not the owner');
    stop_cheat_caller_address(fr);

    as_owner(fr);
    expect_err(s.set_launcher(zero()), 'ZERO_ADDRESS');
    expect_err(s.set_platform_token(zero()), 'ZERO_ADDRESS');
    expect_err(s.set_platform_token(USDC()), 'PLATFORM_IS_USDC');
    expect_err(s.set_keeper(zero()), 'ZERO_ADDRESS');

    r.set_launcher(LAUNCHER());
    expect_err(s.set_launcher(OTHER()), 'ALREADY_SET');
    mock_launcher_info();
    r.set_platform_token(PLATFORM());
    expect_err(s.set_platform_token(OTHER()), 'ALREADY_SET');
    // The keeper can be replaced any number of times.
    r.set_keeper(OTHER());
    r.set_keeper(addr('KEEPER2'));
    stop_cheat_caller_address(fr);
    assert(r.launcher() == LAUNCHER(), 'launcher');
    assert(r.platform_token() == PLATFORM(), 'platform');
    assert(r.keeper() == addr('KEEPER2'), 'keeper replaced');

    // The old keepers lose access; the new one passes the keeper check.
    for caller in array![KEEPER(), OTHER()] {
        start_cheat_caller_address(fr, caller);
        expect_err(s.convert_protocol(STRK(), array![], 0), 'ONLY_KEEPER');
        stop_cheat_caller_address(fr);
    }
    start_cheat_caller_address(fr, addr('KEEPER2'));
    expect_err(s.convert_protocol(STRK(), array![], 0), 'NOTHING_PENDING');
    stop_cheat_caller_address(fr);
}

#[test]
fn test_constructor_rejects_zero_addresses() {
    let class = declare("FeeRouter").unwrap().contract_class();
    // Positions of owner, usdc, treasury, growth, keeper and ekubo_router in the calldata.
    // The threshold is a u256 and takes positions 4 and 5.
    for position in array![0_usize, 1, 2, 3, 6, 7] {
        let mut calldata: Array<felt252> = array![
            FEE_OWNER().into(), USDC().into(), TREASURY().into(), GROWTH().into(),
            STAGE_THRESHOLD_USDC.low.into(), STAGE_THRESHOLD_USDC.high.into(), KEEPER().into(),
            ROUTER().into(),
        ];
        let mut patched = array![];
        let mut i = 0_usize;
        for value in calldata.span() {
            patched.append(if i == position {
                0
            } else {
                *value
            });
            i += 1;
        }
        calldata = patched;
        match class.deploy(@calldata) {
            Result::Ok(_) => panic!("deployed with a zero address at {}", position),
            Result::Err(data) => assert(*data.at(0) == 'ZERO_ADDRESS', 'wrong error'),
        }
    }
}

#[test]
#[feature("safe_dispatcher")]
fn test_keeper_input_guards() {
    let fr = setup_unit();
    let key = strk_usdc_key();
    start_cheat_caller_address(fr, KEEPER());
    let s = safe(fr);
    expect_err(s.convert_protocol(STRK(), route(key, STRK()), 0), 'NOTHING_PENDING');
    expect_err(s.convert_protocol(USDC(), route(key, USDC()), 0), 'ALREADY_USDC');
    expect_err(s.execute_creator_buyback(MEME(), STRK(), route(key, STRK()), 0), 'NOTHING_PENDING');
    expect_err(s.execute_platform_buyback(USDC(), route(key, USDC()), 0), 'NO_PLATFORM_TOKEN');
    stop_cheat_caller_address(fr);

    set_platform(fr, PLATFORM());
    start_cheat_caller_address(fr, KEEPER());
    expect_err(s.execute_platform_buyback(USDC(), route(key, USDC()), 0), 'NOTHING_PENDING');
    stop_cheat_caller_address(fr);

    // With something pending, a route that does not start at the input or does not end at
    // the fixed output is refused before any token moves.
    notify_as(fr, LAUNCHER(), MEME(), STRK(), 10, 10);
    notify_as(fr, LAUNCHER(), PLATFORM(), STRK(), 0, 10);
    let usdc_meme = PoolKey {
        token0: USDC(), token1: MEME(), fee: STRK_USDC_FEE, tick_spacing: 1000, extension: zero(),
    };
    start_cheat_caller_address(fr, KEEPER());
    expect_err(s.convert_protocol(STRK(), array![], 0), 'BAD_ROUTE');
    // Ends at MEME, not USDC.
    expect_err(
        s
            .convert_protocol(
                STRK(), array![*route(key, STRK()).at(0), *route(usdc_meme, USDC()).at(0)], 0,
            ),
        'BAD_ROUTE',
    );
    // Starts at USDC, not STRK.
    expect_err(s.convert_protocol(STRK(), route(usdc_meme, USDC()), 0), 'BAD_ROUTE');
    // Ends at USDC, not MEME.
    expect_err(s.execute_creator_buyback(MEME(), STRK(), route(key, STRK()), 0), 'BAD_ROUTE');
    // Ends at USDC, not the platform token.
    expect_err(s.execute_platform_buyback(STRK(), route(key, STRK()), 0), 'BAD_ROUTE');
    stop_cheat_caller_address(fr);
    // Nothing was consumed.
    let r = fee_router(fr);
    assert(r.pending_protocol(STRK()) == 10, 'protocol');
    assert(r.pending_creator_buyback(MEME(), STRK()) == 10, 'creator');
    assert(r.pending_platform_buyback(STRK()) == 10, 'platform');
}

// ---------------------------------------------------------------------------------------
// USDC split, against native USDC on the fork.

#[test]
#[fork("MAINNET")]
fn test_split_usdc_stage1_amounts() {
    let fr = setup_unit();
    let r = fee_router(fr);
    let treasury_before = balance(USDC(), TREASURY());
    let growth_before = balance(USDC(), GROWTH());
    credit(fr, LAUNCHER(), MEME(), USDC(), 0, 10_000 * USD);
    assert(r.unsplit_usdc() == 10_000 * USD, 'unsplit');

    let mut spy = spy_events();
    split(fr);
    assert(balance(USDC(), TREASURY()) - treasury_before == 3_500 * USD, 'treasury');
    assert(balance(USDC(), GROWTH()) - growth_before == 2_500 * USD, 'growth');
    assert(r.pending_platform_buyback(USDC()) == 4_000 * USD, 'buyback');
    assert(balance(USDC(), fr) == 4_000 * USD, 'held');
    assert(r.unsplit_usdc() == 0, 'unsplit after');
    assert(r.treasury_inflow_usdc() == 3_500 * USD, 'inflow');
    assert(r.stage() == 1, 'stage');
    spy
        .assert_emitted(
            @array![
                (
                    fr,
                    FeeRouter::Event::Split(
                        FeeRouter::Split {
                            stage: 1,
                            buyback: 4_000 * USD,
                            treasury: 3_500 * USD,
                            growth: 2_500 * USD,
                        },
                    ),
                ),
            ],
        );

    // Nothing left to split: a no-op, not a panic.
    split(fr);
    assert(balance(USDC(), TREASURY()) - treasury_before == 3_500 * USD, 'treasury again');
    assert(r.pending_platform_buyback(USDC()) == 4_000 * USD, 'buyback again');
    assert(spy.get_events().emitted_by(fr).events.len() == 1, 'no second split event');
}

#[test]
#[fork("MAINNET")]
fn test_stage_flips_once_at_threshold() {
    let fr = setup_unit();
    let r = fee_router(fr);
    let treasury_before = balance(USDC(), TREASURY());
    let mut spy = spy_events();

    // floor(28_571_428_568 * 0.35) = 9_999_999_998: two units below the threshold.
    credit(fr, LAUNCHER(), MEME(), USDC(), 0, 28_571_428_568);
    split(fr);
    assert(r.treasury_inflow_usdc() == STAGE_THRESHOLD_USDC - 2, 'inflow 1');
    assert(r.stage() == 1, 'still stage 1');

    // floor(6 * 0.35) = 2 lands exactly on the threshold. This split still uses stage 1.
    credit(fr, LAUNCHER(), MEME(), USDC(), 0, 6);
    split(fr);
    assert(r.treasury_inflow_usdc() == STAGE_THRESHOLD_USDC, 'inflow 2');
    assert(r.stage() == 2, 'stage 2');

    // Stage 2 ratios from now on, and the stage stays 2.
    let buyback_before = r.pending_platform_buyback(USDC());
    credit(fr, LAUNCHER(), MEME(), USDC(), 0, 10_000 * USD);
    split(fr);
    assert(r.stage() == 2, 'stays stage 2');
    assert(r.pending_platform_buyback(USDC()) - buyback_before == 6_000 * USD, 'stage 2 buyback');
    assert(r.treasury_inflow_usdc() == STAGE_THRESHOLD_USDC + 2_000 * USD, 'inflow 3');
    assert(
        balance(USDC(), TREASURY()) - treasury_before == STAGE_THRESHOLD_USDC + 2_000 * USD,
        'treasury paid',
    );

    spy
        .assert_emitted(
            @array![
                (
                    fr,
                    FeeRouter::Event::Split(
                        FeeRouter::Split { stage: 1, buyback: 3, treasury: 2, growth: 1 },
                    ),
                ),
                (
                    fr,
                    FeeRouter::Event::StageAdvanced(
                        FeeRouter::StageAdvanced { at_inflow: STAGE_THRESHOLD_USDC },
                    ),
                ),
                (
                    fr,
                    FeeRouter::Event::Split(
                        FeeRouter::Split {
                            stage: 2,
                            buyback: 6_000 * USD,
                            treasury: 2_000 * USD,
                            growth: 2_000 * USD,
                        },
                    ),
                ),
            ],
        );
    let mut advanced = 0_u32;
    for (_, event) in spy.get_events().emitted_by(fr).events.span() {
        if *event.keys.at(0) == selector!("StageAdvanced") {
            advanced += 1;
        }
    }
    assert(advanced == 1, 'StageAdvanced once');
}

// ---------------------------------------------------------------------------------------
// Keeper swaps against the real Ekubo Router.

#[test]
#[fork("MAINNET")]
#[feature("safe_dispatcher")]
fn test_convert_protocol_strk_to_usdc_fork() {
    let fr = setup_unit();
    let r = fee_router(fr);
    let amount = 10_000 * WAD;
    credit(fr, LAUNCHER(), MEME(), STRK(), 0, amount);
    let quoted = quote_out(route(strk_usdc_key(), STRK()), STRK(), amount);
    assert(quoted > 0, 'quote');

    start_cheat_caller_address(fr, KEEPER());
    // One unit above Ekubo's quote fails, and nothing moves.
    expect_err(
        safe(fr).convert_protocol(STRK(), route(strk_usdc_key(), STRK()), quoted + 1),
        'CLEAR_AT_LEAST_MINIMUM',
    );
    assert(r.pending_protocol(STRK()) == amount, 'pending kept');
    assert(balance(STRK(), fr) == amount, 'strk kept');

    let mut spy = spy_events();
    r.convert_protocol(STRK(), route(strk_usdc_key(), STRK()), quoted);
    stop_cheat_caller_address(fr);

    assert(r.pending_protocol(STRK()) == 0, 'pending');
    assert(balance(STRK(), fr) == 0, 'strk left');
    assert(r.unsplit_usdc() == quoted, 'unsplit');
    assert(balance(USDC(), fr) == quoted, 'usdc held');
    spy
        .assert_emitted(
            @array![
                (
                    fr,
                    FeeRouter::Event::ProtocolConverted(
                        FeeRouter::ProtocolConverted {
                            quote: STRK(), amount_in: amount, usdc_out: quoted,
                        },
                    ),
                ),
            ],
        );
}

#[test]
#[fork("MAINNET")]
fn test_unspent_input_returns_to_pending() {
    let fr = setup_unit();
    let r = fee_router(fr);
    // About 53,000 USD of STRK, far more than the pool can absorb within the price limit.
    let amount = 1_000_000 * WAD;
    credit(fr, LAUNCHER(), MEME(), STRK(), 0, amount);

    // Paying STRK (token1) raises the price; stop about one tick above the current price.
    let key = strk_usdc_key();
    let price = ICoreDispatcher { contract_address: CORE() }.get_pool_price(key);
    let limit = price.sqrt_ratio + price.sqrt_ratio / 2_000_000;
    start_cheat_caller_address(fr, KEEPER());
    r
        .convert_protocol(
            STRK(), array![RouteNode { pool_key: key, sqrt_ratio_limit: limit, skip_ahead: 0 }], 1,
        );
    stop_cheat_caller_address(fr);

    let left = r.pending_protocol(STRK());
    assert(left > 0 && left < amount, 'partial fill');
    assert(balance(STRK(), fr) == left, 'refund held');
    assert(balance(STRK(), ROUTER()) == 0, 'router strk');
    let out = r.unsplit_usdc();
    assert(out > 0 && balance(USDC(), fr) == out, 'usdc out');
}

#[test]
#[fork("MAINNET")]
#[feature("safe_dispatcher")]
fn test_creator_buyback_burns_meme_fork() {
    let (stack, meme, key) = stack_with_launch(STRK());
    let fr = stack.fee_router;
    let r = fee_router(fr);
    let amount = 1_000 * WAD;
    credit(fr, stack.launcher, meme, STRK(), amount, 0);
    assert(r.pending_creator_buyback(meme, STRK()) == amount, 'pending');

    start_cheat_caller_address(fr, KEEPER());
    expect_err(
        safe(fr).execute_creator_buyback(meme, STRK(), route(key, STRK()), TOTAL_SUPPLY),
        'CLEAR_AT_LEAST_MINIMUM',
    );
    let supply_before = supply(meme);
    let mut spy = spy_events();
    r.execute_creator_buyback(meme, STRK(), route(key, STRK()), 1);
    stop_cheat_caller_address(fr);

    let burned = supply_before - supply(meme);
    assert(burned > 0, 'nothing burned');
    assert(balance(meme, fr) == 0, 'meme held');
    assert(balance(STRK(), fr) == 0, 'strk held');
    assert(r.pending_creator_buyback(meme, STRK()) == 0, 'pending after');
    spy
        .assert_emitted(
            @array![
                (
                    fr,
                    FeeRouter::Event::BuybackBurned(
                        FeeRouter::BuybackBurned {
                            token: meme, token_in: STRK(), amount_in: amount, burned,
                        },
                    ),
                ),
            ],
        );
}

#[test]
#[fork("MAINNET")]
fn test_platform_buyback_burns_fork() {
    let (stack, platform, key) = stack_with_launch(USDC());
    let fr = stack.fee_router;
    let r = fee_router(fr);
    set_platform(fr, platform);

    // 100 USDC of protocol fees from another pool: the stage-1 split leaves 40 USDC to buy
    // back the platform token.
    credit(fr, stack.launcher, MEME(), USDC(), 0, 100 * USD);
    split(fr);
    assert(r.pending_platform_buyback(USDC()) == 40 * USD, 'pending');

    let supply_before = supply(platform);
    let mut spy = spy_events();
    start_cheat_caller_address(fr, KEEPER());
    r.execute_platform_buyback(USDC(), route(key, USDC()), 1);
    stop_cheat_caller_address(fr);

    let burned = supply_before - supply(platform);
    assert(burned > 0, 'nothing burned');
    assert(balance(platform, fr) == 0, 'platform held');
    assert(balance(USDC(), fr) == 0, 'usdc held');
    assert(r.pending_platform_buyback(USDC()) == 0, 'pending after');
    spy
        .assert_emitted(
            @array![
                (
                    fr,
                    FeeRouter::Event::BuybackBurned(
                        FeeRouter::BuybackBurned {
                            token: platform, token_in: USDC(), amount_in: 40 * USD, burned,
                        },
                    ),
                ),
            ],
        );
}

// Tokens sent to the FeeRouter outside `notify` are never split or swapped.
#[test]
#[fork("MAINNET")]
#[feature("safe_dispatcher")]
fn test_stray_balance_is_not_spent() {
    let fr = setup_unit();
    let r = fee_router(fr);
    let stray_usdc = 500 * USD;
    let stray_strk = 500 * WAD;
    fund(USDC(), fr, stray_usdc);
    fund(STRK(), fr, stray_strk);
    let treasury_before = balance(USDC(), TREASURY());

    split(fr);
    assert(balance(USDC(), fr) == stray_usdc, 'usdc split');
    assert(balance(USDC(), TREASURY()) == treasury_before, 'treasury paid');
    assert(r.treasury_inflow_usdc() == 0, 'inflow');

    start_cheat_caller_address(fr, KEEPER());
    expect_err(
        safe(fr).convert_protocol(STRK(), route(strk_usdc_key(), STRK()), 0), 'NOTHING_PENDING',
    );
    stop_cheat_caller_address(fr);

    // A real credit spends exactly the credited amount.
    let amount = 100 * WAD;
    credit(fr, LAUNCHER(), MEME(), STRK(), 0, amount);
    start_cheat_caller_address(fr, KEEPER());
    r.convert_protocol(STRK(), route(strk_usdc_key(), STRK()), 1);
    stop_cheat_caller_address(fr);
    assert(balance(STRK(), fr) == stray_strk, 'strk spent');
    let out = r.unsplit_usdc();
    assert(balance(USDC(), fr) == stray_usdc + out, 'usdc after convert');

    split(fr);
    let treasury = out * 3500 / 10000;
    let growth = out * 2500 / 10000;
    assert(balance(USDC(), TREASURY()) - treasury_before == treasury, 'treasury share');
    assert(r.pending_platform_buyback(USDC()) == out - treasury - growth, 'buyback share');
    assert(balance(USDC(), fr) == stray_usdc + out - treasury - growth, 'stray kept');
}

// ---------------------------------------------------------------------------------------
// Fee wallet rotation.

fn NEW_TREASURY() -> ContractAddress {
    addr('NEW_TREASURY')
}

fn NEW_GROWTH() -> ContractAddress {
    addr('NEW_GROWTH')
}

fn rotate(fr: ContractAddress) {
    as_owner(fr);
    fee_router(fr).set_fee_wallets(NEW_TREASURY(), NEW_GROWTH());
    stop_cheat_caller_address(fr);
}

#[test]
fn test_set_fee_wallets() {
    let fr = deploy_fee_router();
    let r = fee_router(fr);
    assert(r.treasury() == TREASURY() && r.growth() == GROWTH(), 'initial wallets');

    let mut spy = spy_events();
    rotate(fr);
    assert(r.treasury() == NEW_TREASURY() && r.growth() == NEW_GROWTH(), 'rotated');
    spy
        .assert_emitted(
            @array![
                (
                    fr,
                    FeeRouter::Event::FeeWalletsUpdated(
                        FeeRouter::FeeWalletsUpdated {
                            treasury: NEW_TREASURY(), growth: NEW_GROWTH(),
                        },
                    ),
                ),
            ],
        );
}

#[test]
#[feature("safe_dispatcher")]
fn test_set_fee_wallets_guards() {
    let fr = deploy_fee_router();
    for caller in array![OTHER(), TREASURY(), KEEPER(), LAUNCHER()] {
        start_cheat_caller_address(fr, caller);
        expect_err(
            safe(fr).set_fee_wallets(NEW_TREASURY(), NEW_GROWTH()), 'Caller is not the owner',
        );
        stop_cheat_caller_address(fr);
    }
    as_owner(fr);
    expect_err(safe(fr).set_fee_wallets(zero(), NEW_GROWTH()), 'ZERO_ADDRESS');
    expect_err(safe(fr).set_fee_wallets(NEW_TREASURY(), zero()), 'ZERO_ADDRESS');
    stop_cheat_caller_address(fr);
    let r = fee_router(fr);
    assert(r.treasury() == TREASURY() && r.growth() == GROWTH(), 'unchanged');
}

#[test]
#[fork("MAINNET")]
fn test_split_usdc_pays_rotated_wallets() {
    let fr = setup_unit();
    rotate(fr);
    let treasury_before = balance(USDC(), TREASURY());
    let growth_before = balance(USDC(), GROWTH());
    credit(fr, LAUNCHER(), MEME(), USDC(), 0, 10_000 * USD);
    split(fr);
    assert(balance(USDC(), NEW_TREASURY()) == 3_500 * USD, 'new treasury');
    assert(balance(USDC(), NEW_GROWTH()) == 2_500 * USD, 'new growth');
    assert(balance(USDC(), TREASURY()) == treasury_before, 'old treasury');
    assert(balance(USDC(), GROWTH()) == growth_before, 'old growth');
}

// ---------------------------------------------------------------------------------------
// Platform token validation.

#[test]
#[feature("safe_dispatcher")]
fn test_platform_token_must_be_a_launch() {
    // Without a launcher there is nothing to check the token against.
    let fr = deploy_fee_router();
    as_owner(fr);
    expect_err(safe(fr).set_platform_token(PLATFORM()), 'NO_LAUNCHER');
    stop_cheat_caller_address(fr);
    assert(fee_router(fr).platform_token() == zero(), 'set without launcher');

    // The real Launcher refuses a token it did not deploy.
    let stack = deploy_stack();
    as_owner(stack.fee_router);
    expect_err(safe(stack.fee_router).set_platform_token(STRK()), 'UNKNOWN_TOKEN');
    stop_cheat_caller_address(stack.fee_router);
    assert(fee_router(stack.fee_router).platform_token() == zero(), 'set unknown token');
}

// ---------------------------------------------------------------------------------------
// Ownership.

#[test]
#[feature("safe_dispatcher")]
fn test_renounce_ownership_disabled() {
    let fr = deploy_fee_router();
    as_owner(fr);
    let result = IOwnableTwoStepSafeDispatcher { contract_address: fr }.renounce_ownership();
    match result {
        Ok(_) => panic!("renounced"),
        Err(data) => assert(*data.at(0) == 'RENOUNCE_DISABLED', 'wrong error'),
    }
    let result = IOwnableTwoStepCamelOnlySafeDispatcher { contract_address: fr }
        .renounceOwnership();
    match result {
        Ok(_) => panic!("renounced"),
        Err(data) => assert(*data.at(0) == 'RENOUNCE_DISABLED', 'wrong error'),
    }
    stop_cheat_caller_address(fr);
    assert(IOwnableTwoStepDispatcher { contract_address: fr }.owner() == FEE_OWNER(), 'owner');
}

#[test]
fn test_ownership_transfer_is_two_step() {
    let fr = deploy_fee_router();
    let ownable = IOwnableTwoStepDispatcher { contract_address: fr };
    as_owner(fr);
    ownable.transfer_ownership(OTHER());
    assert(ownable.owner() == FEE_OWNER() && ownable.pending_owner() == OTHER(), 'pending');
    start_cheat_caller_address(fr, OTHER());
    ownable.accept_ownership();
    stop_cheat_caller_address(fr);
    assert(ownable.owner() == OTHER() && ownable.pending_owner() == zero(), 'accepted');
}
