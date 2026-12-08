use core::num::traits::Bounded;
use openzeppelin::interfaces::token::erc20::{IERC20Dispatcher, IERC20DispatcherTrait};
use snforge_std::{
    ContractClassTrait, DeclareResultTrait, EventSpyAssertionsTrait, declare, spy_events,
    start_cheat_block_timestamp_global, start_cheat_caller_address, stop_cheat_caller_address,
};
use starkets::constants::{
    GUARD_OPTION_30_MIN, GUARD_OPTION_NONE, MAX_SQRT_RATIO, MIN_SQRT_RATIO, WALLET_CAP,
};
use starkets::ekubo::{
    ICoreDispatcher, ICoreDispatcherTrait, IRouterDispatcher, IRouterDispatcherTrait, PoolKey,
    RouteNode, TokenAmount, i129,
};
use starkets::interfaces::{
    IFeeRouterDispatcher, IFeeRouterDispatcherTrait, ILaunchTokenDispatcher,
    ILaunchTokenDispatcherTrait, ILauncherDispatcher, ILauncherDispatcherTrait,
    ITradeRouterDispatcher, ITradeRouterDispatcherTrait, ITradeRouterSafeDispatcher,
    ITradeRouterSafeDispatcherTrait, LaunchParams,
};
use starkets::math::fees::instant_fee;
use starkets::trade_router::TradeRouter;
use starknet::ContractAddress;
use super::fork_utils::{
    CORE, ETH, FEE_OWNER, GROWTH, NOW, OTHER, ROUTER, STRK, TREASURY, USDC, USER, balance, buy,
    deploy_fee_router, deploy_stack, deploy_trade_router, fund, launch_as,
};

// One USDC and one STRK in raw units.
const USD: u128 = 1_000_000;
const STRK_UNIT: u128 = 1_000_000_000_000_000_000;
// Fee of the live STRK/USDC pool at tick spacing 1000 (about 0.05%).
const STRK_USDC_FEE: u128 = 170141183460469235273462165868118016;

// OpenZeppelin ERC20 errors, as raised by launch tokens and by STRK on the fork.
const INSUFFICIENT_BALANCE: felt252 = 'ERC20: insufficient balance';
const INSUFFICIENT_ALLOWANCE: felt252 = 'ERC20: insufficient allowance';

fn addr(value: felt252) -> ContractAddress {
    value.try_into().unwrap()
}

fn zero() -> ContractAddress {
    0.try_into().unwrap()
}

fn CREATOR() -> ContractAddress {
    addr('creator')
}

fn trade_router(address: ContractAddress) -> ITradeRouterDispatcher {
    ITradeRouterDispatcher { contract_address: address }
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

fn u128_of(value: u256) -> u128 {
    value.try_into().unwrap()
}

fn approve_as(
    token: ContractAddress, owner: ContractAddress, spender: ContractAddress, amount: u256,
) {
    start_cheat_caller_address(token, owner);
    IERC20Dispatcher { contract_address: token }.approve(spender, amount);
    stop_cheat_caller_address(token);
}

/// Calls `swap` on `tr` with `trader` as the caller, the way a session key does.
fn swap_as(
    tr: ContractAddress,
    trader: ContractAddress,
    route: Array<RouteNode>,
    token_in: ContractAddress,
    amount_in: u128,
    token_out: ContractAddress,
    min_out: u128,
) -> u256 {
    start_cheat_caller_address(tr, trader);
    let out = trade_router(tr).swap(route, token_in, amount_in, token_out, min_out);
    stop_cheat_caller_address(tr);
    out
}

#[feature("safe_dispatcher")]
fn safe_swap_as(
    tr: ContractAddress,
    trader: ContractAddress,
    route: Array<RouteNode>,
    token_in: ContractAddress,
    amount_in: u128,
    token_out: ContractAddress,
    min_out: u128,
) -> Result<u256, Array<felt252>> {
    start_cheat_caller_address(tr, trader);
    let result = ITradeRouterSafeDispatcher { contract_address: tr }
        .swap(route, token_in, amount_in, token_out, min_out);
    stop_cheat_caller_address(tr);
    result
}

fn expect_err(result: Result<u256, Array<felt252>>, error: felt252) {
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

fn launch_params(guard_seconds: u64) -> LaunchParams {
    LaunchParams {
        name: "Starkets Test Token",
        symbol: "STT",
        metadata_uri: "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
        quote_token: USDC(),
        tax_bps: 100,
        creator_wallet_bps: 5000,
        payout_wallet: CREATOR(),
        guard_seconds,
        dev_buy_quote_amount: 0,
        dev_buy_min_out: 0,
        salt: 1,
        via_agent: false,
    }
}

/// Deploys the stack at `NOW` and launches a USDC-quoted token. Returns the TradeRouter,
/// the token and its pool key.
fn launch(guard_seconds: u64) -> (ContractAddress, ContractAddress, PoolKey) {
    start_cheat_block_timestamp_global(NOW);
    let stack = deploy_stack();
    let launcher = ILauncherDispatcher { contract_address: stack.launcher };
    let meme = launch_as(launcher, CREATOR(), launch_params(guard_seconds));
    (stack.trade_router, meme, launcher.info(meme).pool_key)
}

/// Funds `trader` with `amount` USDC, approves the TradeRouter for it and buys `meme`.
/// Returns the meme bought.
fn buy_meme(
    tr: ContractAddress, trader: ContractAddress, meme: ContractAddress, key: PoolKey, amount: u128,
) -> u256 {
    fund(USDC(), trader, amount.into());
    approve_as(USDC(), trader, tr, amount.into());
    swap_as(tr, trader, route(key, USDC()), USDC(), amount, meme, 1)
}

// ---------------------------------------------------------------------------------------
// Input checks, no fork needed. Each panics before any token is called: the tokens and
// pools below do not exist off the fork, so a call reaching them would fail differently.

/// A TradeRouter on a fresh FeeRouter that pays `TREASURY` and `GROWTH`.
fn standalone() -> ContractAddress {
    deploy_trade_router(deploy_fee_router())
}

#[test]
fn test_constructor_rejects_zero_addresses() {
    let class = declare("TradeRouter").unwrap().contract_class();
    // Positions of fee_router and ekubo_router in the calldata.
    for position in array![0_usize, 1] {
        let mut calldata: Array<felt252> = array![addr('fee_router').into(), ROUTER().into()];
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

fn rotate(fee_router: ContractAddress) {
    start_cheat_caller_address(fee_router, FEE_OWNER());
    IFeeRouterDispatcher { contract_address: fee_router }
        .set_fee_wallets(NEW_TREASURY(), NEW_GROWTH());
    stop_cheat_caller_address(fee_router);
}

fn NEW_TREASURY() -> ContractAddress {
    addr('NEW_TREASURY')
}

fn NEW_GROWTH() -> ContractAddress {
    addr('NEW_GROWTH')
}

// The fee wallets are the FeeRouter's, read on every call.
#[test]
fn test_fee_recipients() {
    let fr = deploy_fee_router();
    let tr = trade_router(deploy_trade_router(fr));
    assert(tr.treasury() == TREASURY(), 'treasury');
    assert(tr.growth() == GROWTH(), 'growth');
    rotate(fr);
    assert(tr.treasury() == NEW_TREASURY(), 'rotated treasury');
    assert(tr.growth() == NEW_GROWTH(), 'rotated growth');
}

#[test]
#[fork("MAINNET")]
fn test_swap_pays_rotated_fee_wallets() {
    let fr = deploy_fee_router();
    let tr = deploy_trade_router(fr);
    rotate(fr);
    let amount = 1_000 * STRK_UNIT;
    fund(STRK(), USER(), amount.into());
    approve_as(STRK(), USER(), tr, amount.into());
    let (treasury_fee, growth_fee, _) = instant_fee(amount.into());
    let treasury_before = balance(STRK(), TREASURY());
    let growth_before = balance(STRK(), GROWTH());

    let out = swap_as(tr, USER(), route(strk_usdc_key(), STRK()), STRK(), amount, USDC(), 1);

    assert(out > 0, 'out');
    assert(balance(STRK(), NEW_TREASURY()) == treasury_fee, 'new treasury');
    assert(balance(STRK(), NEW_GROWTH()) == growth_fee, 'new growth');
    assert(balance(STRK(), TREASURY()) == treasury_before, 'old treasury');
    assert(balance(STRK(), GROWTH()) == growth_before, 'old growth');
}

#[test]
fn test_zero_amount_rejected() {
    let tr = standalone();
    expect_err(
        safe_swap_as(tr, USER(), route(strk_usdc_key(), STRK()), STRK(), 0, USDC(), 0),
        'ZERO_AMOUNT',
    );
}

#[test]
fn test_route_must_chain_to_token_out() {
    let tr = standalone();
    let key = strk_usdc_key();
    let eth_usdc = PoolKey {
        token0: ETH(), token1: USDC(), fee: STRK_USDC_FEE, tick_spacing: 1000, extension: zero(),
    };
    // Empty route.
    expect_err(safe_swap_as(tr, USER(), array![], STRK(), 1, USDC(), 0), 'BAD_ROUTE');
    // Input and output are the same token.
    expect_err(safe_swap_as(tr, USER(), route(key, STRK()), STRK(), 1, STRK(), 0), 'BAD_ROUTE');
    // The route ends at USDC, not at the requested ETH: its output would strand in the
    // Ekubo Router.
    expect_err(safe_swap_as(tr, USER(), route(key, STRK()), STRK(), 1, ETH(), 0), 'BAD_ROUTE');
    // The route starts at USDC, not at the STRK being paid in.
    expect_err(safe_swap_as(tr, USER(), route(eth_usdc, USDC()), STRK(), 1, ETH(), 0), 'BAD_ROUTE');
    // The second hop does not continue from the first hop's output.
    expect_err(
        safe_swap_as(
            tr,
            USER(),
            array![*route(key, STRK()).at(0), *route(key, STRK()).at(0)],
            STRK(),
            1,
            USDC(),
            0,
        ),
        'BAD_ROUTE',
    );
    // The route chains but runs past the requested USDC and ends at ETH.
    expect_err(
        safe_swap_as(
            tr,
            USER(),
            array![*route(key, STRK()).at(0), *route(eth_usdc, USDC()).at(0)],
            STRK(),
            1,
            USDC(),
            0,
        ),
        'BAD_ROUTE',
    );
}

// ---------------------------------------------------------------------------------------
// Swaps against the real Ekubo Router.

#[test]
#[fork("MAINNET")]
fn test_buy_charges_30bps_and_pays_caller() {
    let (tr, meme, key) = launch(GUARD_OPTION_NONE);
    let amount = 1_000 * USD;
    fund(USDC(), USER(), amount.into());
    approve_as(USDC(), USER(), tr, amount.into());

    let (treasury_fee, growth_fee, net_in) = instant_fee(amount.into());
    // 1.5 USDC each.
    assert(treasury_fee == 1_500_000 && growth_fee == 1_500_000, 'fee split');
    let quoted = quote_out(route(key, USDC()), USDC(), net_in);
    assert(quoted > 0, 'quote');
    let treasury_before = balance(USDC(), TREASURY());
    let growth_before = balance(USDC(), GROWTH());

    let mut spy = spy_events();
    let out = swap_as(tr, USER(), route(key, USDC()), USDC(), amount, meme, u128_of(quoted));

    assert(out == quoted, 'out');
    assert(balance(meme, USER()) == out, 'caller meme');
    assert(balance(USDC(), USER()) == 0, 'caller usdc');
    assert(balance(USDC(), TREASURY()) == treasury_before + 1_500_000, 'treasury');
    assert(balance(USDC(), GROWTH()) == growth_before + 1_500_000, 'growth');
    spy
        .assert_emitted(
            @array![
                (
                    tr,
                    TradeRouter::Event::Swapped(
                        TradeRouter::Swapped {
                            trader: USER(),
                            token_in: USDC(),
                            amount_in: amount.into(),
                            token_out: meme,
                            amount_out: out,
                            fee: 3_000_000,
                        },
                    ),
                ),
            ],
        );
}

#[test]
#[fork("MAINNET")]
fn test_sell_starkets_token_without_approve() {
    let (tr, meme, key) = launch(GUARD_OPTION_30_MIN);
    // Both trades run inside the launch guard window.
    assert(NOW < ILaunchTokenDispatcher { contract_address: meme }.guard_end(), 'guard open');

    // A session-key buy in the window, under the wallet cap.
    let bought = buy_meme(tr, USER(), meme, key, 10 * USD);
    assert(bought > 0 && bought <= WALLET_CAP, 'bought');

    // No approve on the meme: the built-in allowance covers the TradeRouter.
    let token = IERC20Dispatcher { contract_address: meme };
    assert(token.allowance(USER(), tr) == Bounded::MAX, 'built-in allowance');

    let (treasury_fee, growth_fee, net_in) = instant_fee(bought);
    let quoted = quote_out(route(key, meme), meme, net_in);
    assert(quoted > 0, 'quote');
    let usdc_before = balance(USDC(), USER());

    let out = swap_as(tr, USER(), route(key, meme), meme, u128_of(bought), USDC(), u128_of(quoted));

    assert(out == quoted, 'out');
    assert(balance(meme, USER()) == 0, 'caller meme');
    assert(balance(USDC(), USER()) == usdc_before + out, 'caller usdc');
    // The fee is paid in the meme, to the non-exempt treasury and growth wallets, far below
    // the wallet cap.
    assert(treasury_fee > 0 && growth_fee > 0, 'fee');
    assert(balance(meme, TREASURY()) == treasury_fee, 'treasury');
    assert(balance(meme, GROWTH()) == growth_fee, 'growth');
}

#[test]
#[fork("MAINNET")]
fn test_sell_foreign_token_requires_approve() {
    let tr = standalone();
    let amount = 1_000 * STRK_UNIT;
    fund(STRK(), USER(), amount.into());
    let key = strk_usdc_key();

    expect_err(
        safe_swap_as(tr, USER(), route(key, STRK()), STRK(), amount, USDC(), 0),
        INSUFFICIENT_ALLOWANCE,
    );
    assert(balance(STRK(), USER()) == amount.into(), 'strk kept');

    approve_as(STRK(), USER(), tr, amount.into());
    let (treasury_fee, growth_fee, net_in) = instant_fee(amount.into());
    let quoted = quote_out(route(key, STRK()), STRK(), net_in);
    let treasury_before = balance(STRK(), TREASURY());
    let growth_before = balance(STRK(), GROWTH());
    let usdc_before = balance(USDC(), USER());

    let out = swap_as(tr, USER(), route(key, STRK()), STRK(), amount, USDC(), u128_of(quoted));

    assert(out == quoted && out > 0, 'out');
    assert(balance(STRK(), USER()) == 0, 'caller strk');
    assert(balance(USDC(), USER()) == usdc_before + out, 'caller usdc');
    assert(balance(STRK(), TREASURY()) == treasury_before + treasury_fee, 'treasury');
    assert(balance(STRK(), GROWTH()) == growth_before + growth_fee, 'growth');
}

#[test]
#[fork("MAINNET")]
fn test_min_out_enforced() {
    let tr = standalone();
    let amount = 1_000 * STRK_UNIT;
    fund(STRK(), USER(), amount.into());
    approve_as(STRK(), USER(), tr, amount.into());
    let key = strk_usdc_key();
    let (_, _, net_in) = instant_fee(amount.into());
    let quoted = quote_out(route(key, STRK()), STRK(), net_in);
    let treasury_before = balance(STRK(), TREASURY());
    let usdc_before = balance(USDC(), USER());

    // One unit above Ekubo's quote fails, and nothing moves.
    expect_err(
        safe_swap_as(tr, USER(), route(key, STRK()), STRK(), amount, USDC(), u128_of(quoted + 1)),
        'CLEAR_AT_LEAST_MINIMUM',
    );
    assert(balance(STRK(), USER()) == amount.into(), 'strk kept');
    assert(balance(USDC(), USER()) == usdc_before, 'no usdc');
    assert(balance(STRK(), TREASURY()) == treasury_before, 'no fee');

    // The quote itself passes.
    let out = swap_as(tr, USER(), route(key, STRK()), STRK(), amount, USDC(), u128_of(quoted));
    assert(out == quoted, 'out');
}

#[test]
#[fork("MAINNET")]
fn test_cannot_pull_from_non_caller() {
    let (tr, meme, key) = launch(GUARD_OPTION_NONE);
    // A holds meme; B holds none.
    let held = buy_meme(tr, USER(), meme, key, 100 * USD);
    assert(held > 0, 'A holds meme');
    assert(balance(meme, OTHER()) == 0, 'B holds none');

    // B asks the TradeRouter to sell A's balance. The pull is from B, whose balance the
    // token's own ERC20 check rejects.
    expect_err(
        safe_swap_as(tr, OTHER(), route(key, meme), meme, u128_of(held), USDC(), 0),
        INSUFFICIENT_BALANCE,
    );
    assert(balance(meme, USER()) == held, 'A balance');
    assert(balance(USDC(), OTHER()) == 0, 'B got nothing');
}

fn transfer_as(token: ContractAddress, from: ContractAddress, to: ContractAddress, amount: u256) {
    start_cheat_caller_address(token, from);
    IERC20Dispatcher { contract_address: token }.transfer(to, amount);
    stop_cheat_caller_address(token);
}

// The fee wallets are exempt from the launch guard. Otherwise anyone could fill the treasury
// to the wallet cap with a donation inside the window, and the meme fee of every later
// TradeRouter sell would trip the cap until the window closed.
#[test]
#[fork("MAINNET")]
fn test_fee_wallet_donation_cannot_block_sells_in_guard_window() {
    let (tr, meme, key) = launch(GUARD_OPTION_30_MIN);
    assert(NOW < ILaunchTokenDispatcher { contract_address: meme }.guard_end(), 'guard open');

    // The attacker buys from two wallets, each under the cap, and tops the treasury up to
    // exactly the cap: the last transfer the guard would allow without the exemption.
    let attacker2 = addr('attacker2');
    for wallet in array![OTHER(), attacker2] {
        fund(USDC(), wallet, (100 * USD).into());
        buy(wallet, key, meme, USDC(), 100 * USD);
    }
    transfer_as(meme, OTHER(), TREASURY(), balance(meme, OTHER()));
    transfer_as(meme, attacker2, TREASURY(), WALLET_CAP - balance(meme, TREASURY()));
    assert(balance(meme, TREASURY()) == WALLET_CAP, 'treasury at cap');

    // An unrelated session-key sell still goes through and pays its meme fee.
    let bought = buy_meme(tr, USER(), meme, key, 10 * USD);
    let (treasury_fee, _, _) = instant_fee(bought);
    assert(treasury_fee > 0, 'fee');
    let out = swap_as(tr, USER(), route(key, meme), meme, u128_of(bought), USDC(), 1);
    assert(out > 0 && balance(meme, USER()) == 0, 'sold');
    assert(balance(meme, TREASURY()) == WALLET_CAP + treasury_fee, 'treasury');
    assert(balance(meme, TREASURY()) > WALLET_CAP, 'treasury above cap');
}

#[test]
#[fork("MAINNET")]
fn test_trade_router_holds_nothing_after_swap() {
    let (tr, meme, key) = launch(GUARD_OPTION_NONE);

    let bought = buy_meme(tr, USER(), meme, key, 100 * USD);
    assert(bought > 0, 'bought');
    assert(balance(USDC(), tr) == 0 && balance(meme, tr) == 0, 'tr after buy');
    assert(balance(USDC(), ROUTER()) == 0 && balance(meme, ROUTER()) == 0, 'router after buy');

    let out = swap_as(tr, USER(), route(key, meme), meme, u128_of(bought), USDC(), 1);
    assert(out > 0, 'sold');
    assert(balance(USDC(), tr) == 0 && balance(meme, tr) == 0, 'tr after sell');
    assert(balance(USDC(), ROUTER()) == 0 && balance(meme, ROUTER()) == 0, 'router after sell');
}

#[test]
#[fork("MAINNET")]
fn test_unspent_input_returns_to_caller() {
    let tr = standalone();
    // About 53,000 USD of STRK, far more than the pool can absorb within the price limit.
    let amount = 1_000_000 * STRK_UNIT;
    fund(STRK(), USER(), amount.into());
    approve_as(STRK(), USER(), tr, amount.into());
    let (treasury_fee, growth_fee, _) = instant_fee(amount.into());
    let treasury_before = balance(STRK(), TREASURY());
    let growth_before = balance(STRK(), GROWTH());

    // Paying STRK (token1) raises the price; stop about one tick above the current price.
    let key = strk_usdc_key();
    let price = ICoreDispatcher { contract_address: CORE() }.get_pool_price(key);
    let limit = price.sqrt_ratio + price.sqrt_ratio / 2_000_000;
    let out = swap_as(
        tr,
        USER(),
        array![RouteNode { pool_key: key, sqrt_ratio_limit: limit, skip_ahead: 0 }],
        STRK(),
        amount,
        USDC(),
        1,
    );

    let refund = balance(STRK(), USER());
    assert(refund > 0 && refund < amount.into(), 'partial fill');
    assert(balance(USDC(), USER()) == out && out > 0, 'caller usdc');
    // The fee is charged on the whole input.
    assert(balance(STRK(), TREASURY()) == treasury_before + treasury_fee, 'treasury');
    assert(balance(STRK(), GROWTH()) == growth_before + growth_fee, 'growth');
    assert(balance(STRK(), tr) == 0 && balance(STRK(), ROUTER()) == 0, 'nothing left');
}

/// Buys meme from two attacker wallets, each under the wallet cap, and sends all of it to
/// the exempt Ekubo Router. Returns the amount donated, which is above the cap.
fn donate_to_ekubo_router(meme: ContractAddress, key: PoolKey) -> u256 {
    let wallets = array![OTHER(), addr('attacker2')];
    // Both buys first: a direct Ekubo buy clears the Router's whole meme balance.
    for wallet in wallets.span() {
        fund(USDC(), *wallet, (100 * USD).into());
        buy(*wallet, key, meme, USDC(), 100 * USD);
    }
    for wallet in wallets.span() {
        transfer_as(meme, *wallet, ROUTER(), balance(meme, *wallet));
    }
    let donated = balance(meme, ROUTER());
    assert(donated > WALLET_CAP, 'donation under cap');
    donated
}

// Meme left in the Ekubo Router is not the trader's. Were it cleared to the trader with
// the output, a donation above the wallet cap would make every TradeRouter buy in the
// guard window revert.
#[test]
#[fork("MAINNET")]
fn test_router_stray_meme_cannot_block_buys_in_guard_window() {
    let (tr, meme, key) = launch(GUARD_OPTION_30_MIN);
    assert(NOW < ILaunchTokenDispatcher { contract_address: meme }.guard_end(), 'guard open');
    let donated = donate_to_ekubo_router(meme, key);

    let amount = 10 * USD;
    fund(USDC(), USER(), amount.into());
    approve_as(USDC(), USER(), tr, amount.into());
    let (_, _, net_in) = instant_fee(amount.into());
    let quoted = quote_out(route(key, USDC()), USDC(), net_in);
    assert(quoted > 0, 'quote');

    // `min_out` applies to the trader's own output: the stray meme cannot make up for it.
    expect_err(
        safe_swap_as(tr, USER(), route(key, USDC()), USDC(), amount, meme, u128_of(quoted + 1)),
        'CLEAR_AT_LEAST_MINIMUM',
    );
    let out = swap_as(tr, USER(), route(key, USDC()), USDC(), amount, meme, u128_of(quoted));

    // The trader gets only the output of their own swap.
    assert(out == quoted, 'out');
    assert(balance(meme, USER()) == out, 'caller meme');
    // The stray meme went to the exempt treasury, and nothing is left behind.
    assert(balance(meme, TREASURY()) == donated, 'treasury');
    assert(balance(meme, ROUTER()) == 0 && balance(meme, tr) == 0, 'meme left');
    assert(balance(USDC(), ROUTER()) == 0 && balance(USDC(), tr) == 0, 'usdc left');
}

// The same donation must not block sells either: the clear of the unspent input would
// sweep the stray meme back to the trader.
#[test]
#[fork("MAINNET")]
fn test_router_stray_meme_cannot_block_sells_in_guard_window() {
    let (tr, meme, key) = launch(GUARD_OPTION_30_MIN);
    assert(NOW < ILaunchTokenDispatcher { contract_address: meme }.guard_end(), 'guard open');
    let bought = buy_meme(tr, USER(), meme, key, 10 * USD);
    let donated = donate_to_ekubo_router(meme, key);

    let (treasury_fee, growth_fee, net_in) = instant_fee(bought);
    let quoted = quote_out(route(key, meme), meme, net_in);
    assert(quoted > 0, 'quote');
    let usdc_before = balance(USDC(), USER());

    let out = swap_as(tr, USER(), route(key, meme), meme, u128_of(bought), USDC(), u128_of(quoted));

    assert(out == quoted, 'out');
    assert(balance(meme, USER()) == 0, 'caller meme');
    assert(balance(USDC(), USER()) == usdc_before + out, 'caller usdc');
    assert(balance(meme, TREASURY()) == donated + treasury_fee, 'treasury');
    assert(balance(meme, GROWTH()) == growth_fee, 'growth');
    assert(balance(meme, ROUTER()) == 0 && balance(meme, tr) == 0, 'meme left');
}

// A two-hop exact-input route: the meme sells into its STRK pool, and the STRK into the
// live STRK/USDC pool. Only USDC reaches the trader; nothing is left in between.
#[test]
#[fork("MAINNET")]
fn test_multihop_sell_meme_to_usdc_via_strk() {
    start_cheat_block_timestamp_global(NOW);
    let stack = deploy_stack();
    let launcher = ILauncherDispatcher { contract_address: stack.launcher };
    let mut p = launch_params(GUARD_OPTION_NONE);
    p.quote_token = STRK();
    let meme = launch_as(launcher, CREATOR(), p);
    let meme_strk = launcher.info(meme).pool_key;
    let tr = stack.trade_router;

    // Buy the meme with STRK first.
    let spend = 1_000 * STRK_UNIT;
    fund(STRK(), USER(), spend.into());
    approve_as(STRK(), USER(), tr, spend.into());
    let bought = swap_as(tr, USER(), route(meme_strk, STRK()), STRK(), spend, meme, 1);
    assert(bought > 0, 'bought');

    let hops = array![*route(meme_strk, meme).at(0), *route(strk_usdc_key(), STRK()).at(0)];
    let (treasury_fee, growth_fee, net_in) = instant_fee(bought);
    let quoted = quote_out(hops.clone(), meme, net_in);
    assert(quoted > 0, 'quote');
    let usdc_before = balance(USDC(), USER());
    let strk_before = balance(STRK(), USER());
    let router_strk = balance(STRK(), ROUTER());
    let router_usdc = balance(USDC(), ROUTER());

    let out = swap_as(tr, USER(), hops, meme, u128_of(bought), USDC(), u128_of(quoted));

    assert(out == quoted, 'out');
    assert(balance(USDC(), USER()) == usdc_before + out, 'caller usdc');
    assert(balance(meme, USER()) == 0, 'caller meme');
    // The intermediate STRK never reaches the trader or stays behind.
    assert(balance(STRK(), USER()) == strk_before, 'caller strk');
    assert(balance(STRK(), ROUTER()) == router_strk, 'router strk');
    assert(balance(USDC(), ROUTER()) == router_usdc, 'router usdc');
    assert(balance(meme, ROUTER()) == 0 && balance(meme, tr) == 0, 'meme left');
    assert(balance(STRK(), tr) == 0 && balance(USDC(), tr) == 0, 'tr balance');
    assert(balance(meme, TREASURY()) == treasury_fee, 'treasury');
    assert(balance(meme, GROWTH()) == growth_fee, 'growth');
}
