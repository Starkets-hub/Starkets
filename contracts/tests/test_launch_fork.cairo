use openzeppelin::interfaces::token::erc20::{
    IERC20Dispatcher, IERC20DispatcherTrait, IERC20MetadataDispatcher,
    IERC20MetadataDispatcherTrait, IERC20SafeDispatcher, IERC20SafeDispatcherTrait,
};
use openzeppelin::interfaces::token::erc721::{IERC721Dispatcher, IERC721DispatcherTrait};
use snforge_std::{
    EventSpy, EventSpyAssertionsTrait, EventSpyTrait, EventsFilterTrait, spy_events,
    start_cheat_block_timestamp_global, start_cheat_caller_address, start_mock_call,
    stop_cheat_caller_address,
};
use starkets::constants::{DEV_BUY_MAX_OUT, TICK_SPACING, TOTAL_SUPPLY, WAD, WALLET_CAP};
use starkets::ekubo::{
    ICoreDispatcher, ICoreDispatcherTrait, IPositionsDispatcher, IPositionsDispatcherTrait,
    IRouterDispatcher, IRouterDispatcherTrait, PoolKey, RouteNode, TokenAmount, i129,
};
use starkets::interfaces::{
    IFeeRouterDispatcher, IFeeRouterDispatcherTrait, ILaunchTokenDispatcher,
    ILaunchTokenDispatcherTrait, ILauncherDispatcher, ILauncherDispatcherTrait, LaunchInfo,
    LaunchParams,
};
use starkets::launcher::Launcher;
use starkets::math::fees::tax_bps_to_pool_fee;
use starkets::math::ticks;
use starknet::ContractAddress;
use super::fork_utils::{
    CORE, ETH, FEE_OWNER, NOW, OTHER, POSITIONS, POSITIONS_NFT, ROUTER, STRK, Stack, TREASURY, USDC,
    USDC_START_TICK, balance, below, buy, deploy_stack, exempt, fund, launch_as, pick_salt, predict,
    sell, supply,
};

const GUARD_SECONDS: u64 = 1800;
const TAX_BPS: u16 = 100;
// One USDC in raw units.
const USD: u128 = 1_000_000;

fn addr(value: felt252) -> ContractAddress {
    value.try_into().unwrap()
}

fn CREATOR() -> ContractAddress {
    addr('creator')
}

fn PAYOUT() -> ContractAddress {
    addr('payout')
}

fn params(quote: ContractAddress, salt: felt252) -> LaunchParams {
    LaunchParams {
        name: "Starkets Test Token",
        symbol: "STT",
        metadata_uri: "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
        quote_token: quote,
        tax_bps: TAX_BPS,
        creator_wallet_bps: 5000,
        payout_wallet: PAYOUT(),
        guard_seconds: GUARD_SECONDS,
        dev_buy_quote_amount: 0,
        dev_buy_min_out: 0,
        salt,
        via_agent: false,
    }
}

fn setup() -> (Stack, ILauncherDispatcher) {
    start_cheat_block_timestamp_global(NOW);
    let stack = deploy_stack();
    (stack, ILauncherDispatcher { contract_address: stack.launcher })
}

/// Asserts every `Transfer` of `token` caught by `spy` goes to one of `allowed`.
fn assert_recipients(ref spy: EventSpy, token: ContractAddress, allowed: Span<ContractAddress>) {
    let events = spy.get_events().emitted_by(token);
    let mut seen = 0_u32;
    for (_, event) in events.events.span() {
        if *event.keys.at(0) != selector!("Transfer") {
            continue;
        }
        let to: ContractAddress = (*event.keys.at(2)).try_into().unwrap();
        let mut ok = false;
        for a in allowed {
            if *a == to {
                ok = true;
                break;
            }
        }
        if !ok {
            println!("unexpected meme recipient {:?}", to);
        }
        assert(ok, 'unexpected meme recipient');
        seen += 1;
    }
    assert(seen > 0, 'no transfers seen');
}

fn zero() -> ContractAddress {
    0.try_into().unwrap()
}

/// Launches a USDC-quoted token in the requested orientation and checks the locked position.
fn check_orientation(token0: bool) {
    let (stack, launcher) = setup();
    let mut p = params(USDC(), 0);
    pick_salt(stack, CREATOR(), ref p, token0);
    let predicted = predict(stack, CREATOR(), @p);

    let mut spy = spy_events();
    let token = launch_as(launcher, CREATOR(), p);
    assert(token == predicted, 'address');

    let info = launcher.info(token);
    assert(info.meme_is_token0 == token0, 'orientation');
    assert(info.creator == CREATOR(), 'creator');
    assert(info.payout_wallet == PAYOUT(), 'payout');
    assert(info.quote_token == USDC(), 'quote');
    assert(info.tax_bps == TAX_BPS, 'tax');
    assert(info.creator_wallet_bps == 5000, 'wallet bps');
    assert(info.launched_at == NOW, 'launched_at');
    assert(!info.graduated && info.grad_first_seen == 0, 'graduation');
    assert(!info.via_agent, 'via_agent');

    let expected_key = if token0 {
        PoolKey {
            token0: token,
            token1: USDC(),
            fee: tax_bps_to_pool_fee(TAX_BPS),
            tick_spacing: TICK_SPACING,
            extension: zero(),
        }
    } else {
        PoolKey {
            token0: USDC(),
            token1: token,
            fee: tax_bps_to_pool_fee(TAX_BPS),
            tick_spacing: TICK_SPACING,
            extension: zero(),
        }
    };
    assert(info.pool_key == expected_key, 'pool key');
    let (initial_tick, bounds) = ticks::launch_geometry(USDC_START_TICK, token0);
    assert(info.initial_tick == initial_tick, 'initial tick');
    assert(info.bounds == bounds, 'bounds');

    // The token exists and the position NFT belongs to the Launcher.
    let meta = IERC20MetadataDispatcher { contract_address: token };
    assert(meta.symbol() == "STT", 'symbol');
    let nft = IERC721Dispatcher { contract_address: POSITIONS_NFT() };
    assert(nft.owner_of(info.position_id.into()) == stack.launcher, 'nft owner');

    // The pool opens at the launch tick.
    let price = ICoreDispatcher { contract_address: CORE() }.get_pool_price(info.pool_key);
    assert(ticks::eq(price.tick, info.initial_tick), 'pool tick');

    // The position holds the whole supply, single-sided.
    let pos = IPositionsDispatcher { contract_address: POSITIONS() }
        .get_token_info(info.position_id, info.pool_key, info.bounds);
    let (amount_meme, amount_quote) = if token0 {
        (pos.amount0, pos.amount1)
    } else {
        (pos.amount1, pos.amount0)
    };
    assert(amount_quote == 0, 'quote in position');
    let amount_meme: u256 = amount_meme.into();
    assert(amount_meme <= TOTAL_SUPPLY && TOTAL_SUPPLY - amount_meme < WAD, 'meme in position');

    // No free meme anywhere: the live supply sits in Core as the position's principal, and
    // whatever the deposit did not take was burned.
    assert(balance(token, stack.launcher) == 0, 'launcher holds meme');
    assert(balance(token, POSITIONS()) == 0, 'positions holds meme');
    assert(balance(token, CORE()) == supply(token), 'core balance');
    assert(supply(token) - amount_meme < WAD, 'principal');

    // Meme only ever moved between the Launcher, Positions and Core (plus the burn).
    assert_recipients(ref spy, token, array![stack.launcher, POSITIONS(), CORE(), zero()].span());

    if token0 {
        spy
            .assert_emitted(
                @array![
                    (
                        stack.launcher,
                        Launcher::Event::TokenLaunched(
                            Launcher::TokenLaunched {
                                token,
                                creator: CREATOR(),
                                quote_token: USDC(),
                                tax_bps: TAX_BPS,
                                creator_wallet_bps: 5000,
                                guard_seconds: GUARD_SECONDS,
                                position_id: info.position_id,
                                initial_tick,
                                meme_is_token0: true,
                                dev_buy_out: 0,
                                via_agent: false,
                            },
                        ),
                    ),
                ],
            );
    }
}

#[test]
#[fork("MAINNET")]
fn test_launch_usdc_token0_orientation() {
    check_orientation(true);
}

#[test]
#[fork("MAINNET")]
fn test_launch_usdc_token1_orientation() {
    check_orientation(false);
}

/// Launches against `quote` and checks the whole supply sits single-sided at the pool price.
fn check_quote(launcher: ILauncherDispatcher, quote: ContractAddress, salt: felt252) {
    let token = launch_as(launcher, CREATOR(), params(quote, salt));
    let info = launcher.info(token);
    let price = ICoreDispatcher { contract_address: CORE() }.get_pool_price(info.pool_key);
    assert(ticks::eq(price.tick, info.initial_tick), 'pool tick');
    let pos = IPositionsDispatcher { contract_address: POSITIONS() }
        .get_token_info(info.position_id, info.pool_key, info.bounds);
    let (amount_meme, amount_quote) = if info.meme_is_token0 {
        (pos.amount0, pos.amount1)
    } else {
        (pos.amount1, pos.amount0)
    };
    let amount_meme: u256 = amount_meme.into();
    assert(amount_quote == 0, 'quote in position');
    assert(TOTAL_SUPPLY - amount_meme < WAD, 'meme in position');
}

#[test]
#[fork("MAINNET")]
fn test_launch_strk_and_eth_quotes() {
    let (_, launcher) = setup();
    // The quote is not part of the token's calldata, so each launch needs its own salt.
    check_quote(launcher, STRK(), 1);
    check_quote(launcher, ETH(), 2);
}

/// Launches with a dev buy of `amount` USDC in the requested orientation. Returns the
/// stack, the token and its launch record.
fn launch_with_dev_buy(amount: u128, token0: bool) -> (Stack, ContractAddress, LaunchInfo) {
    let (stack, launcher) = setup();
    fund(USDC(), CREATOR(), amount.into());
    start_cheat_caller_address(USDC(), CREATOR());
    IERC20Dispatcher { contract_address: USDC() }.approve(stack.launcher, amount.into());
    stop_cheat_caller_address(USDC());

    let mut p = params(USDC(), 0);
    p.dev_buy_quote_amount = amount;
    p.dev_buy_min_out = 1;
    pick_salt(stack, CREATOR(), ref p, token0);
    let token = launch_as(launcher, CREATOR(), p);
    (stack, token, launcher.info(token))
}

fn check_dev_buy(token0: bool) {
    let core_usdc_before = balance(USDC(), CORE());
    let mut spy = spy_events();
    let (stack, token, info) = launch_with_dev_buy(100 * USD, token0);
    assert(info.meme_is_token0 == token0, 'orientation');

    let got = balance(token, CREATOR());
    assert(got > 0, 'no meme');
    assert(got <= DEV_BUY_MAX_OUT, 'over cap');
    // The full amount was spent, and exactly that amount entered the pool.
    let spent: u256 = (100 * USD).into() - balance(USDC(), CREATOR());
    assert(spent == (100 * USD).into(), 'spent');
    assert(balance(USDC(), CORE()) - core_usdc_before == spent, 'quote delta');
    // Nothing left in transit.
    assert(balance(token, stack.launcher) == 0, 'launcher meme');
    assert(balance(token, ROUTER()) == 0, 'router meme');
    assert(balance(USDC(), stack.launcher) == 0, 'launcher usdc');

    assert_recipients(
        ref spy,
        token,
        array![stack.launcher, POSITIONS(), CORE(), ROUTER(), CREATOR(), zero()].span(),
    );
    spy
        .assert_emitted(
            @array![
                (
                    stack.launcher,
                    Launcher::Event::TokenLaunched(
                        Launcher::TokenLaunched {
                            token,
                            creator: CREATOR(),
                            quote_token: USDC(),
                            tax_bps: TAX_BPS,
                            creator_wallet_bps: 5000,
                            guard_seconds: GUARD_SECONDS,
                            position_id: info.position_id,
                            initial_tick: info.initial_tick,
                            meme_is_token0: token0,
                            dev_buy_out: got,
                            via_agent: false,
                        },
                    ),
                ),
            ],
        );
}

#[test]
#[fork("MAINNET")]
fn test_launch_dev_buy_paid_to_creator() {
    check_dev_buy(false);
}

#[test]
#[fork("MAINNET")]
fn test_launch_dev_buy_paid_to_creator_token0() {
    check_dev_buy(true);
}

// The dev buy may exceed the 3% wallet cap inside the guard window: the meme is cleared to
// the exempt Launcher and sent on from the launcher, which the guard never caps.
// The position holds the supply S from the opening price to the top tick, so y USD of quote
// after the pool fee buys S * y / (FDV + y). At the $4,500 opening FDV and the 1% tax, $200
// nets $198 and buys 198 / 4698 = about 4.2% of supply: above 3%, below 5%.
#[test]
#[fork("MAINNET")]
fn test_launch_dev_buy_above_wallet_cap_in_guard_window() {
    let (stack, token, info) = launch_with_dev_buy(200 * USD, false);
    assert(guard_end_of(token) == NOW + GUARD_SECONDS, 'guard not active');
    assert(info.launched_at < guard_end_of(token), 'outside window');
    let got = balance(token, CREATOR());
    assert(got > WALLET_CAP, 'not above wallet cap');
    assert(got <= DEV_BUY_MAX_OUT, 'over dev buy cap');
    assert(balance(token, stack.launcher) == 0, 'launcher meme');
}

fn guard_end_of(token: ContractAddress) -> u64 {
    ILaunchTokenDispatcher { contract_address: token }.guard_end()
}

// $300 at a $4,500 opening FDV buys over 5% of the supply.
#[test]
#[fork("MAINNET")]
#[should_panic(expected: 'DEV_BUY_CAP')]
fn test_launch_dev_buy_over_cap_reverts() {
    launch_with_dev_buy(300 * USD, false);
}

#[test]
#[fork("MAINNET")]
#[should_panic(expected: 'CLEAR_AT_LEAST_MINIMUM')]
fn test_launch_dev_buy_min_out_enforced() {
    let (stack, launcher) = setup();
    fund(USDC(), CREATOR(), (100 * USD).into());
    start_cheat_caller_address(USDC(), CREATOR());
    IERC20Dispatcher { contract_address: USDC() }.approve(stack.launcher, (100 * USD).into());
    stop_cheat_caller_address(USDC());
    let mut p = params(USDC(), 1);
    p.dev_buy_quote_amount = 100 * USD;
    p.dev_buy_min_out = DEV_BUY_MAX_OUT.try_into().unwrap();
    launch_as(launcher, CREATOR(), p);
}

// Validation runs before any Ekubo call, so these need no fork.

#[test]
#[should_panic(expected: 'QUOTE_DISABLED')]
fn test_launch_rejects_disabled_quote() {
    let (_, launcher) = setup();
    launch_as(launcher, CREATOR(), params(addr('NOT_A_QUOTE'), 1));
}

#[test]
#[should_panic(expected: 'TAX_RANGE')]
fn test_launch_rejects_tax_25() {
    let (_, launcher) = setup();
    let mut p = params(USDC(), 1);
    p.tax_bps = 25;
    launch_as(launcher, CREATOR(), p);
}

#[test]
#[should_panic(expected: 'WALLET_BPS')]
fn test_launch_rejects_creator_wallet_bps_over_10000() {
    let (_, launcher) = setup();
    let mut p = params(USDC(), 1);
    p.creator_wallet_bps = 10001;
    launch_as(launcher, CREATOR(), p);
}

#[test]
#[should_panic(expected: 'GUARD_OPTION')]
fn test_launch_rejects_guard_120() {
    let (_, launcher) = setup();
    let mut p = params(USDC(), 1);
    p.guard_seconds = 120;
    launch_as(launcher, CREATOR(), p);
}

#[test]
#[should_panic(expected: 'SYMBOL_LENGTH')]
fn test_launch_rejects_empty_symbol() {
    let (_, launcher) = setup();
    let mut p = params(USDC(), 1);
    p.symbol = "";
    launch_as(launcher, CREATOR(), p);
}

#[test]
#[should_panic(expected: 'SYMBOL_LENGTH')]
fn test_launch_rejects_11_byte_symbol() {
    let (_, launcher) = setup();
    let mut p = params(USDC(), 1);
    p.symbol = "ABCDEFGHIJK";
    launch_as(launcher, CREATOR(), p);
}

#[test]
#[should_panic(expected: 'NAME_LENGTH')]
fn test_launch_rejects_empty_name() {
    let (_, launcher) = setup();
    let mut p = params(USDC(), 1);
    p.name = "";
    launch_as(launcher, CREATOR(), p);
}

#[test]
#[should_panic(expected: 'NAME_LENGTH')]
fn test_launch_rejects_33_byte_name() {
    let (_, launcher) = setup();
    let mut p = params(USDC(), 1);
    p.name = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456";
    launch_as(launcher, CREATOR(), p);
}

#[test]
#[should_panic(expected: 'ZERO_PAYOUT')]
fn test_launch_rejects_zero_payout_wallet() {
    let (_, launcher) = setup();
    let mut p = params(USDC(), 1);
    p.payout_wallet = zero();
    launch_as(launcher, CREATOR(), p);
}

#[test]
#[should_panic(expected: 'UNKNOWN_TOKEN')]
fn test_info_unknown_token_panics() {
    let (_, launcher) = setup();
    launcher.info(USDC());
}

/// Pool key and launch tick the Launcher will use for `p`, given its predicted token.
fn planned_pool(stack: Stack, p: @LaunchParams) -> (PoolKey, i129) {
    let token = predict(stack, CREATOR(), p);
    let token0 = below(token, *p.quote_token);
    let (t0, t1) = if token0 {
        (token, *p.quote_token)
    } else {
        (*p.quote_token, token)
    };
    let key = PoolKey {
        token0: t0,
        token1: t1,
        fee: tax_bps_to_pool_fee(*p.tax_bps),
        tick_spacing: TICK_SPACING,
        extension: zero(),
    };
    let (initial_tick, _) = ticks::launch_geometry(USDC_START_TICK, token0);
    (key, initial_tick)
}

// Anyone can initialise the pool key before the launch, since the token address is
// predictable. A pool opened at another price must stop the launch.
#[test]
#[fork("MAINNET")]
#[should_panic(expected: 'POOL_PRICE_MISMATCH')]
fn test_launch_rejects_preinitialized_pool() {
    let (stack, launcher) = setup();
    let p = params(USDC(), 1);
    let (key, initial_tick) = planned_pool(stack, @p);
    let hostile = ticks::add(initial_tick, i129 { mag: 10 * TICK_SPACING, sign: false });
    let _ = ICoreDispatcher { contract_address: CORE() }.maybe_initialize_pool(key, hostile);
    launch_as(launcher, CREATOR(), p);
}

// A pool already opened at the launch tick is harmless.
#[test]
#[fork("MAINNET")]
fn test_launch_accepts_pool_preinitialized_at_launch_tick() {
    let (stack, launcher) = setup();
    let p = params(USDC(), 1);
    let (key, initial_tick) = planned_pool(stack, @p);
    let _ = ICoreDispatcher { contract_address: CORE() }.maybe_initialize_pool(key, initial_tick);
    let token = launch_as(launcher, CREATOR(), p);
    let info = launcher.info(token);
    let pos = IPositionsDispatcher { contract_address: POSITIONS() }
        .get_token_info(info.position_id, info.pool_key, info.bounds);
    let amount_meme: u256 = if info.meme_is_token0 {
        pos.amount0.into()
    } else {
        pos.amount1.into()
    };
    assert(TOTAL_SUPPLY - amount_meme < WAD, 'meme in position');
}

#[test]
#[fork("MAINNET")]
fn test_buy_after_launch_through_ekubo_router() {
    let (stack, launcher) = setup();
    let token = launch_as(launcher, CREATOR(), params(USDC(), 1));
    let info = launcher.info(token);
    fund(USDC(), OTHER(), (50 * USD).into());

    let mut spy = spy_events();
    let got = buy(OTHER(), info.pool_key, token, USDC(), 50 * USD);
    assert(got > 0 && balance(token, OTHER()) == got, 'buy');
    assert(got <= WALLET_CAP, 'buy under cap');

    // Sell it all back inside the guard window.
    let back = sell(OTHER(), info.pool_key, token, USDC(), got.try_into().unwrap());
    assert(back > 0 && balance(USDC(), OTHER()) == back, 'sell');
    assert(balance(token, OTHER()) == 0, 'meme left');
    assert(balance(token, ROUTER()) == 0, 'router meme');

    // The buyer and the exempt Ekubo contracts are the only meme recipients.
    let mut allowed = exempt(stack);
    allowed.append(OTHER());
    assert_recipients(ref spy, token, allowed.span());
}

// $200 at a $4,500 opening FDV buys about 4.2% of the supply, over the 3% wallet cap.
#[test]
#[fork("MAINNET")]
#[should_panic(expected: 'LAUNCH_GUARD_CAP')]
fn test_guard_blocks_large_buy_in_window() {
    let (_, launcher) = setup();
    let token = launch_as(launcher, CREATOR(), params(USDC(), 1));
    let info = launcher.info(token);
    fund(USDC(), OTHER(), (200 * USD).into());
    buy(OTHER(), info.pool_key, token, USDC(), 200 * USD);
}


// With the pool pre-opened at the launch tick, a zero-liquidity swap moves the price inside
// the tick for free while the tick stays the same. A meme-as-token0 position would then need
// quote to deposit, so nearly all the supply would come back. The launch must refuse.
#[test]
#[fork("MAINNET")]
#[should_panic(expected: 'POOL_PRICE_MISMATCH')]
fn test_launch_rejects_price_nudged_inside_launch_tick() {
    let (stack, launcher) = setup();
    let mut p = params(USDC(), 0);
    pick_salt(stack, CREATOR(), ref p, true);
    let (key, initial_tick) = planned_pool(stack, @p);
    let core = ICoreDispatcher { contract_address: CORE() };
    let _ = core.maybe_initialize_pool(key, initial_tick);
    let opened = core.get_pool_price(key);

    fund(USDC(), OTHER(), 1);
    start_cheat_caller_address(USDC(), OTHER());
    IERC20Dispatcher { contract_address: USDC() }.transfer(ROUTER(), 1);
    stop_cheat_caller_address(USDC());
    IRouterDispatcher { contract_address: ROUTER() }
        .multihop_swap(
            array![
                RouteNode {
                    pool_key: key, sqrt_ratio_limit: opened.sqrt_ratio + 1_000_000, skip_ahead: 0,
                },
            ],
            TokenAmount { token: USDC(), amount: i129 { mag: 1, sign: false } },
        );
    let nudged = core.get_pool_price(key);
    assert(nudged.sqrt_ratio > opened.sqrt_ratio, 'not nudged');
    assert(ticks::eq(nudged.tick, initial_tick), 'tick moved');

    launch_as(launcher, CREATOR(), p);
}

// The Launcher reads the fee wallets from the FeeRouter at each launch, so a token launched
// after a rotation exempts the new wallets and no longer the old ones.
#[test]
#[fork("MAINNET")]
#[feature("safe_dispatcher")]
fn test_launch_after_fee_wallet_rotation_exempts_new_wallets() {
    let (stack, launcher) = setup();
    let new_treasury = addr('new_treasury');
    let new_growth = addr('new_growth');
    start_cheat_caller_address(stack.fee_router, FEE_OWNER());
    IFeeRouterDispatcher { contract_address: stack.fee_router }
        .set_fee_wallets(new_treasury, new_growth);
    stop_cheat_caller_address(stack.fee_router);

    let p = params(USDC(), 1);
    let expected = exempt(stack);
    assert(*expected.at(6) == new_treasury && *expected.at(7) == new_growth, 'exempt list');
    let predicted = predict(stack, CREATOR(), @p);
    let token = launch_as(launcher, CREATOR(), p);
    // The address commits to the constructor calldata, exempt list included.
    assert(token == predicted, 'address');
    let launch_token = ILaunchTokenDispatcher { contract_address: token };
    for account in expected.span() {
        assert(launch_token.is_exempt(*account), 'not exempt');
    }
    assert(!launch_token.is_exempt(TREASURY()), 'old treasury exempt');
    assert(launch_token.trade_router() == stack.trade_router, 'trade router');

    // Inside the window, the new wallets take more than the cap; the old treasury does not.
    let info = launcher.info(token);
    let wallets = array![OTHER(), addr('buyer2')];
    for wallet in wallets.span() {
        fund(USDC(), *wallet, (100 * USD).into());
        buy(*wallet, info.pool_key, token, USDC(), 100 * USD);
    }
    for wallet in wallets.span() {
        transfer_as(token, *wallet, new_treasury, balance(token, *wallet));
    }
    let held = balance(token, new_treasury);
    assert(held > WALLET_CAP, 'treasury under cap');
    transfer_as(token, new_treasury, new_growth, held);
    assert(balance(token, new_growth) == held, 'growth');

    start_cheat_caller_address(token, new_growth);
    let result = IERC20SafeDispatcher { contract_address: token }.transfer(TREASURY(), held);
    stop_cheat_caller_address(token);
    match result {
        Result::Ok(_) => panic!("old treasury took more than the cap"),
        Result::Err(data) => assert(*data.at(0) == 'LAUNCH_GUARD_CAP', 'wrong error'),
    }
}

fn transfer_as(token: ContractAddress, from: ContractAddress, to: ContractAddress, amount: u256) {
    start_cheat_caller_address(token, from);
    IERC20Dispatcher { contract_address: token }.transfer(to, amount);
    stop_cheat_caller_address(token);
}

// `launch` checks every ERC20 return value, as `collect` does. A quote token whose
// `transfer_from` reports failure without reverting must not let the dev buy go on.
#[test]
#[fork("MAINNET")]
#[should_panic(expected: 'TRANSFER_FAILED')]
fn test_launch_dev_buy_rejects_failed_quote_pull() {
    start_mock_call(USDC(), selector!("transfer_from"), false);
    launch_with_dev_buy(100 * USD, false);
}

// The same for the supply deposit: a `false` from the token stops the launch.
#[test]
#[fork("MAINNET")]
#[should_panic(expected: 'TRANSFER_FAILED')]
fn test_launch_rejects_failed_supply_transfer() {
    let (stack, launcher) = setup();
    let p = params(USDC(), 1);
    start_mock_call(predict(stack, CREATOR(), @p), selector!("transfer"), false);
    launch_as(launcher, CREATOR(), p);
}
