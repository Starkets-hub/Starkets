use snforge_std::{
    EventSpyAssertionsTrait, EventSpyTrait, spy_events, start_cheat_block_timestamp_global,
    start_cheat_caller_address, stop_cheat_caller_address,
};
use starkets::constants::GRAD_CONFIRM_SECONDS;
use starkets::ekubo::{ICoreDispatcher, ICoreDispatcherTrait, i129};
use starkets::interfaces::{ILauncherDispatcher, ILauncherDispatcherTrait, LaunchInfo, LaunchParams};
use starkets::launcher::Launcher;
use starkets::math::ticks;
use starknet::ContractAddress;
use super::fork_utils::{
    CORE, NOW, OTHER, Stack, USDC, buy, deploy_stack, fund, launch_as, pick_salt, sell,
};

// One USDC in raw units.
const USD: u128 = 1_000_000;

// Opening FDV is $4,500 on a 1,000,000,000 supply held in a single-sided full-range
// position. A 17x price is a sqrt price ratio of sqrt(17) = 4.123, so the buyer must put
// in about supply * P0 * (sqrt(17) - 1) = 4,500 * 3.123 = $14,054 of USDC, plus the pool
// fee (1% tax tier). $20,000 clears the threshold with margin.
const PUMP_USD: u128 = 20_000;

fn addr(value: felt252) -> ContractAddress {
    value.try_into().unwrap()
}

fn CREATOR() -> ContractAddress {
    addr('creator')
}

fn params(salt: felt252) -> LaunchParams {
    LaunchParams {
        name: "Starkets Test Token",
        symbol: "STT",
        metadata_uri: "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
        quote_token: USDC(),
        tax_bps: 100,
        creator_wallet_bps: 3000,
        payout_wallet: addr('payout'),
        // No launch guard: a single large buy is not capped.
        guard_seconds: 0,
        dev_buy_quote_amount: 0,
        dev_buy_min_out: 0,
        salt,
        via_agent: false,
    }
}

#[derive(Copy, Drop)]
struct Ctx {
    stack: Stack,
    launcher: ILauncherDispatcher,
    token: ContractAddress,
    info: LaunchInfo,
    // Meme bought by the pump, to sell back for a dip.
    bought: u128,
}

fn launch(token0: bool) -> Ctx {
    start_cheat_block_timestamp_global(NOW);
    let stack = deploy_stack();
    let launcher = ILauncherDispatcher { contract_address: stack.launcher };
    let mut p = params(0);
    pick_salt(stack, CREATOR(), ref p, token0);
    let token = launch_as(launcher, CREATOR(), p);
    let info = launcher.info(token);
    assert(info.meme_is_token0 == token0, 'orientation');
    Ctx { stack, launcher, token, info, bought: 0 }
}

fn current_tick(ctx: @Ctx) -> i129 {
    ICoreDispatcher { contract_address: CORE() }.get_pool_price(*ctx.info.pool_key).tick
}

fn reached(ctx: @Ctx) -> bool {
    ticks::graduated_tick_reached(
        current_tick(ctx), *ctx.info.initial_tick, *ctx.info.meme_is_token0,
    )
}

/// Buys $20,000 of meme, enough to move the price past 17x of the opening price.
fn pump(ref ctx: Ctx) {
    fund(USDC(), OTHER(), (PUMP_USD * USD).into());
    let got = buy(OTHER(), ctx.info.pool_key, ctx.token, USDC(), PUMP_USD * USD);
    ctx.bought = got.try_into().unwrap();
    assert(reached(@ctx), 'pump too small');
}

/// Sells all the meme the pump bought, which returns the price below the threshold.
fn dump(ref ctx: Ctx) {
    sell(OTHER(), ctx.info.pool_key, ctx.token, USDC(), ctx.bought);
    assert(!reached(@ctx), 'dump too small');
}

fn warp(seconds_after_launch: u64) {
    start_cheat_block_timestamp_global(NOW + seconds_after_launch);
}

fn poke(ctx: @Ctx) -> bool {
    // Anyone may poke.
    start_cheat_caller_address(*ctx.launcher.contract_address, OTHER());
    let result = ctx.launcher.poke_graduation(*ctx.token);
    stop_cheat_caller_address(*ctx.launcher.contract_address);
    result
}

fn stored(ctx: @Ctx) -> LaunchInfo {
    ctx.launcher.info(*ctx.token)
}

fn graduates_after_two_pokes(token0: bool) {
    let mut ctx = launch(token0);
    pump(ref ctx);
    warp(100);
    let mut spy = spy_events();
    assert(!poke(@ctx), 'first poke graduated');
    let armed = stored(@ctx);
    assert(armed.grad_first_seen == NOW + 100, 'not armed');
    assert(!armed.graduated, 'early flag');

    warp(100 + GRAD_CONFIRM_SECONDS);
    assert(poke(@ctx), 'second poke');
    let done = stored(@ctx);
    assert(done.graduated, 'flag');
    assert(done.grad_first_seen == NOW + 100, 'first seen kept');
    spy
        .assert_emitted(
            @array![
                (
                    ctx.stack.launcher,
                    Launcher::Event::GradArmed(
                        Launcher::GradArmed { token: ctx.token, at: NOW + 100 },
                    ),
                ),
                (
                    ctx.stack.launcher,
                    Launcher::Event::Graduated(
                        Launcher::Graduated {
                            token: ctx.token, at: NOW + 100 + GRAD_CONFIRM_SECONDS,
                        },
                    ),
                ),
            ],
        );
}

fn dip_resets_timer(token0: bool) {
    let mut ctx = launch(token0);
    pump(ref ctx);
    warp(100);
    assert(!poke(@ctx), 'arm');
    assert(stored(@ctx).grad_first_seen == NOW + 100, 'armed');

    // The price dips under the threshold; the next poke clears the timer.
    dump(ref ctx);
    warp(100 + GRAD_CONFIRM_SECONDS);
    let mut spy = spy_events();
    assert(!poke(@ctx), 'poke during dip');
    assert(stored(@ctx).grad_first_seen == 0, 'not reset');
    spy
        .assert_emitted(
            @array![
                (
                    ctx.stack.launcher,
                    Launcher::Event::GradReset(Launcher::GradReset { token: ctx.token }),
                ),
            ],
        );

    // Back over the threshold, the old arming time does not count: the timer starts over.
    pump(ref ctx);
    warp(100 + GRAD_CONFIRM_SECONDS + 10);
    assert(!poke(@ctx), 're-arm poke graduated');
    let rearmed = stored(@ctx);
    assert(rearmed.grad_first_seen == NOW + 100 + GRAD_CONFIRM_SECONDS + 10, 'rearm time');
    assert(!rearmed.graduated, 'graduated early');
}

fn below_threshold_false(token0: bool) {
    let ctx = launch(token0);
    assert(!reached(@ctx), 'start reached');
    warp(100);
    assert(!poke(@ctx), 'poke at launch price');
    assert(stored(@ctx).grad_first_seen == 0, 'armed below');
    // A small buy moves the price but stays far under 17x.
    fund(USDC(), OTHER(), (100 * USD).into());
    buy(OTHER(), ctx.info.pool_key, ctx.token, USDC(), 100 * USD);
    assert(!reached(@ctx), 'small buy reached');
    warp(100 + GRAD_CONFIRM_SECONDS * 2);
    assert(!poke(@ctx), 'poke after small buy');
    let info = stored(@ctx);
    assert(!info.graduated && info.grad_first_seen == 0, 'state');
}

fn graduated_is_permanent(token0: bool) {
    let mut ctx = launch(token0);
    pump(ref ctx);
    warp(100);
    poke(@ctx);
    warp(100 + GRAD_CONFIRM_SECONDS);
    assert(poke(@ctx), 'graduate');

    dump(ref ctx);
    let mut spy = spy_events();
    warp(100 + GRAD_CONFIRM_SECONDS * 5);
    assert(poke(@ctx), 'flag lost');
    let info = stored(@ctx);
    assert(info.graduated, 'flag cleared');
    assert(info.grad_first_seen == NOW + 100, 'first seen changed');
    // No second Graduated and no reset.
    let events = spy.get_events().events.span();
    assert(events.len() == 0, 'event after graduation');
}

fn exact_boundary(token0: bool) {
    let mut ctx = launch(token0);
    pump(ref ctx);
    warp(1000);
    assert(!poke(@ctx), 'arm');
    // One second short of the confirmation period.
    warp(1000 + GRAD_CONFIRM_SECONDS - 1);
    assert(!poke(@ctx), 'graduated at 599s');
    assert(!stored(@ctx).graduated, 'flag at 599s');
    assert(stored(@ctx).grad_first_seen == NOW + 1000, 'timer moved');
    // Exactly the confirmation period.
    warp(1000 + GRAD_CONFIRM_SECONDS);
    assert(poke(@ctx), 'not graduated at 600s');
}

#[test]
#[fork("MAINNET")]
fn test_graduates_after_two_pokes_600s_apart_meme_token0() {
    graduates_after_two_pokes(true);
}

#[test]
#[fork("MAINNET")]
fn test_graduates_after_two_pokes_600s_apart_meme_token1() {
    graduates_after_two_pokes(false);
}

#[test]
#[fork("MAINNET")]
fn test_dip_between_pokes_resets_meme_token0() {
    dip_resets_timer(true);
}

#[test]
#[fork("MAINNET")]
fn test_dip_between_pokes_resets_meme_token1() {
    dip_resets_timer(false);
}

#[test]
#[fork("MAINNET")]
fn test_poke_below_threshold_false_meme_token0() {
    below_threshold_false(true);
}

#[test]
#[fork("MAINNET")]
fn test_poke_below_threshold_false_meme_token1() {
    below_threshold_false(false);
}

#[test]
#[fork("MAINNET")]
fn test_graduated_is_permanent_meme_token0() {
    graduated_is_permanent(true);
}

#[test]
#[fork("MAINNET")]
fn test_graduated_is_permanent_meme_token1() {
    graduated_is_permanent(false);
}

#[test]
#[fork("MAINNET")]
fn test_boundary_599_no_600_yes_meme_token0() {
    exact_boundary(true);
}

#[test]
#[fork("MAINNET")]
fn test_boundary_599_no_600_yes_meme_token1() {
    exact_boundary(false);
}

#[test]
#[should_panic(expected: 'UNKNOWN_TOKEN')]
fn test_poke_unknown_token_panics() {
    let stack = deploy_stack();
    ILauncherDispatcher { contract_address: stack.launcher }.poke_graduation(USDC());
}
