use snforge_std::{
    EventSpy, EventSpyAssertionsTrait, EventSpyTrait, EventsFilterTrait, spy_events,
    start_cheat_block_timestamp_global, start_cheat_caller_address, stop_cheat_caller_address,
};
use starkets::ekubo::{IPositionsDispatcher, IPositionsDispatcherTrait};
use starkets::fee_router::FeeRouter;
use starkets::interfaces::{
    IFeeRouterDispatcher, IFeeRouterDispatcherTrait, ILauncherDispatcher, ILauncherDispatcherTrait,
    ILauncherSafeDispatcher, ILauncherSafeDispatcherTrait, LaunchInfo, LaunchParams,
};
use starkets::launcher::Launcher;
use starkets::math::fees::{FeeSplit, split_collected};
use starknet::ContractAddress;
use super::fork_utils::{
    CORE, FEE_OWNER, NOW, OTHER, POSITIONS, Stack, USDC, balance, buy, deploy_stack, fund,
    launch_as, pick_salt, sell, supply,
};

// One USDC in raw units.
const USD: u128 = 1_000_000;
// A creator wallet share that is not half, so the creator and buyback parts differ.
const WALLET_BPS: u16 = 3000;

fn addr(value: felt252) -> ContractAddress {
    value.try_into().unwrap()
}

fn CREATOR() -> ContractAddress {
    addr('creator')
}

fn PAYOUT() -> ContractAddress {
    addr('payout')
}

fn params(salt: felt252) -> LaunchParams {
    LaunchParams {
        name: "Starkets Test Token",
        symbol: "STT",
        metadata_uri: "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
        quote_token: USDC(),
        tax_bps: 100,
        creator_wallet_bps: WALLET_BPS,
        payout_wallet: PAYOUT(),
        guard_seconds: 1800,
        dev_buy_quote_amount: 0,
        dev_buy_min_out: 0,
        salt,
        via_agent: false,
    }
}

fn zero_split() -> FeeSplit {
    FeeSplit {
        creator_meme: 0,
        burn_meme: 0,
        creator_quote: 0,
        creator_buyback_quote: 0,
        protocol_quote: 0,
    }
}

/// Deploys the stack and launches a USDC-quoted token in the requested orientation.
fn launch(token0: bool) -> (Stack, ILauncherDispatcher, ContractAddress, LaunchInfo) {
    start_cheat_block_timestamp_global(NOW);
    let stack = deploy_stack();
    let launcher = ILauncherDispatcher { contract_address: stack.launcher };
    let mut p = params(0);
    pick_salt(stack, CREATOR(), ref p, token0);
    let token = launch_as(launcher, CREATOR(), p);
    let info = launcher.info(token);
    assert(info.meme_is_token0 == token0, 'orientation');
    (stack, launcher, token, info)
}

/// A buy pays the pool fee in USDC; selling part of it back pays the fee in meme. $50 buys
/// about 1.1% of the supply, under the 3% wallet cap of the open guard window.
fn trade(token: ContractAddress, info: LaunchInfo) {
    fund(USDC(), OTHER(), (50 * USD).into());
    let got = buy(OTHER(), info.pool_key, token, USDC(), 50 * USD);
    sell(OTHER(), info.pool_key, token, USDC(), (got / 2).try_into().unwrap());
}

/// Fees the position has accrued, as (meme, quote).
fn accrued(info: LaunchInfo) -> (u256, u256) {
    let pos = IPositionsDispatcher { contract_address: POSITIONS() }
        .get_token_info(info.position_id, info.pool_key, info.bounds);
    if info.meme_is_token0 {
        (pos.fees0.into(), pos.fees1.into())
    } else {
        (pos.fees1.into(), pos.fees0.into())
    }
}

fn collect(launcher: ILauncherDispatcher, token: ContractAddress) -> FeeSplit {
    // Anyone may collect.
    start_cheat_caller_address(launcher.contract_address, OTHER());
    let split = launcher.collect(token);
    stop_cheat_caller_address(launcher.contract_address);
    split
}

/// Sum of the `Transfer`s of `token` from `from` to `to` caught by `spy`. Both the launch
/// token and native USDC emit `Transfer` with keys (selector, from, to) and a u256 amount.
fn transferred(
    ref spy: EventSpy, token: ContractAddress, from: ContractAddress, to: ContractAddress,
) -> u256 {
    let mut total = 0;
    for (_, event) in spy.get_events().emitted_by(token).events.span() {
        if *event.keys.at(0) != selector!("Transfer") {
            continue;
        }
        if *event.keys.at(1) == from.into() && *event.keys.at(2) == to.into() {
            let amount = u256 {
                low: (*event.data.at(0)).try_into().unwrap(),
                high: (*event.data.at(1)).try_into().unwrap(),
            };
            total += amount;
        }
    }
    total
}

/// `accrued - collected == ceil(accrued / 5)`.
fn cut_is_one_fifth(accrued: u256, collected: u256) -> bool {
    collected <= accrued && accrued - collected == (accrued + 4) / 5
}

/// Balances, FeeRouter counters and claimable balances that `collect` and `claim` may change.
#[derive(Copy, Drop, PartialEq, Debug)]
struct Snapshot {
    payout_meme: u256,
    payout_quote: u256,
    meme_supply: u256,
    launcher_meme: u256,
    launcher_quote: u256,
    router_quote: u256,
    pending_creator_buyback: u256,
    unsplit_usdc: u256,
    pending_protocol: u256,
    pending_platform_buyback: u256,
    claimable_quote: u256,
    claimable_meme: u256,
}

fn snapshot(stack: Stack, token: ContractAddress) -> Snapshot {
    let fr = IFeeRouterDispatcher { contract_address: stack.fee_router };
    let (claimable_quote, claimable_meme) = ILauncherDispatcher { contract_address: stack.launcher }
        .claimable(token);
    Snapshot {
        payout_meme: balance(token, PAYOUT()),
        payout_quote: balance(USDC(), PAYOUT()),
        meme_supply: supply(token),
        launcher_meme: balance(token, stack.launcher),
        launcher_quote: balance(USDC(), stack.launcher),
        router_quote: balance(USDC(), stack.fee_router),
        pending_creator_buyback: fr.pending_creator_buyback(token, USDC()),
        unsplit_usdc: fr.unsplit_usdc(),
        pending_protocol: fr.pending_protocol(USDC()),
        pending_platform_buyback: fr.pending_platform_buyback(USDC()),
        claimable_quote,
        claimable_meme,
    }
}

#[test]
#[fork("MAINNET")]
fn test_collect_without_trades_is_noop() {
    let (stack, launcher, token, _) = launch(false);
    let before = snapshot(stack, token);

    let mut spy = spy_events();
    let split = collect(launcher, token);

    assert(split == zero_split(), 'split not zero');
    assert(snapshot(stack, token) == before, 'state changed');
    // No meme moved and nothing was notified.
    assert(spy.get_events().emitted_by(token).events.len() == 0, 'meme event');
    assert(spy.get_events().emitted_by(stack.fee_router).events.len() == 0, 'router event');
    spy
        .assert_emitted(
            @array![
                (
                    stack.launcher,
                    Launcher::Event::FeesCollected(Launcher::FeesCollected { token, split }),
                ),
            ],
        );
}

/// Trades, collects, and checks every recipient against the returned split.
fn check_collect_after_trades(token0: bool) {
    let (stack, launcher, token, info) = launch(token0);
    trade(token, info);

    let (fees_meme, fees_quote) = accrued(info);
    assert(fees_meme > 0 && fees_quote > 0, 'no fees accrued');
    // Nothing free in the Launcher, so every payout below comes from the collected fees.
    assert(balance(token, stack.launcher) == 0, 'launcher meme before');
    assert(balance(USDC(), stack.launcher) == 0, 'launcher usdc before');
    let before = snapshot(stack, token);

    let mut spy = spy_events();
    let split = collect(launcher, token);

    // Ekubo Core pays the fees straight to the Launcher, the caller of `collect_fees`.
    let collected_meme = transferred(ref spy, token, CORE(), stack.launcher);
    let collected_quote = transferred(ref spy, USDC(), CORE(), stack.launcher);
    // Ekubo Positions keeps 20% of the accrued fees, rounded up.
    assert(cut_is_one_fifth(fees_meme, collected_meme), 'ekubo meme cut');
    assert(cut_is_one_fifth(fees_quote, collected_quote), 'ekubo quote cut');
    // The split is the frozen creator share applied to exactly what arrived.
    assert(split == split_collected(collected_meme, collected_quote, WALLET_BPS), 'split');
    assert(split.creator_meme > 0 && split.burn_meme > 0, 'meme parts');
    assert(split.creator_quote > 0, 'creator quote');
    assert(split.creator_buyback_quote > 0 && split.protocol_quote > 0, 'router parts');

    let after = snapshot(stack, token);
    // The creator parts are credited, not paid: the payout wallet receives nothing here.
    assert(after.payout_meme == before.payout_meme, 'payout meme');
    assert(after.payout_quote == before.payout_quote, 'payout quote');
    assert(transferred(ref spy, token, stack.launcher, PAYOUT()) == 0, 'meme paid');
    assert(transferred(ref spy, USDC(), stack.launcher, PAYOUT()) == 0, 'usdc paid');
    assert(after.claimable_meme - before.claimable_meme == split.creator_meme, 'claimable meme');
    assert(
        after.claimable_quote - before.claimable_quote == split.creator_quote, 'claimable quote',
    );
    assert(before.meme_supply - after.meme_supply == split.burn_meme, 'burned');
    assert(
        after.router_quote
            - before.router_quote == split.creator_buyback_quote
            + split.protocol_quote,
        'router quote',
    );
    assert(
        after.pending_creator_buyback
            - before.pending_creator_buyback == split.creator_buyback_quote,
        'pending buyback',
    );
    // USDC protocol fees wait for `split_usdc`.
    assert(after.unsplit_usdc - before.unsplit_usdc == split.protocol_quote, 'unsplit usdc');
    assert(after.pending_protocol == before.pending_protocol, 'pending protocol');
    assert(after.pending_platform_buyback == before.pending_platform_buyback, 'platform');
    // Ekubo paid the Launcher, which keeps exactly the claimable creator parts.
    assert(after.launcher_meme == split.creator_meme, 'launcher meme after');
    assert(after.launcher_quote == split.creator_quote, 'launcher usdc after');
    assert(accrued(info) == (0, 0), 'fees left');

    spy
        .assert_emitted(
            @array![
                (
                    stack.launcher,
                    Launcher::Event::FeesCollected(Launcher::FeesCollected { token, split }),
                ),
            ],
        );
    spy
        .assert_emitted(
            @array![
                (
                    stack.fee_router,
                    FeeRouter::Event::Notified(
                        FeeRouter::Notified {
                            meme: token,
                            quote: USDC(),
                            creator_buyback_quote: split.creator_buyback_quote,
                            protocol_quote: split.protocol_quote,
                        },
                    ),
                ),
            ],
        );
}

#[test]
#[fork("MAINNET")]
fn test_collect_after_buys_and_sells_meme_token0() {
    check_collect_after_trades(true);
}

#[test]
#[fork("MAINNET")]
fn test_collect_after_buys_and_sells_meme_token1() {
    check_collect_after_trades(false);
}

#[test]
#[fork("MAINNET")]
fn test_collect_twice_second_is_noop() {
    let (stack, launcher, token, info) = launch(true);
    trade(token, info);
    let first = collect(launcher, token);
    assert(first != zero_split(), 'first collect empty');

    let before = snapshot(stack, token);
    let mut spy = spy_events();
    let second = collect(launcher, token);
    assert(second == zero_split(), 'second not zero');
    assert(snapshot(stack, token) == before, 'state changed');
    assert(spy.get_events().emitted_by(token).events.len() == 0, 'meme event');
    assert(spy.get_events().emitted_by(stack.fee_router).events.len() == 0, 'router event');
}

// On the platform token's own pools the protocol share buys back the platform token.
#[test]
#[fork("MAINNET")]
fn test_collect_routes_platform_token_protocol_share() {
    let (stack, launcher, token, info) = launch(false);
    start_cheat_caller_address(stack.fee_router, FEE_OWNER());
    IFeeRouterDispatcher { contract_address: stack.fee_router }.set_platform_token(token);
    stop_cheat_caller_address(stack.fee_router);
    trade(token, info);
    let before = snapshot(stack, token);

    let split = collect(launcher, token);
    assert(split.protocol_quote > 0, 'no protocol share');

    let after = snapshot(stack, token);
    assert(
        after.pending_platform_buyback - before.pending_platform_buyback == split.protocol_quote,
        'platform buyback',
    );
    assert(
        after.pending_creator_buyback
            - before.pending_creator_buyback == split.creator_buyback_quote,
        'pending buyback',
    );
    assert(after.unsplit_usdc == before.unsplit_usdc, 'unsplit usdc');
    assert(
        after.router_quote
            - before.router_quote == split.creator_buyback_quote
            + split.protocol_quote,
        'router quote',
    );
}

#[test]
#[should_panic(expected: 'UNKNOWN_TOKEN')]
fn test_collect_unknown_token_panics() {
    let stack = deploy_stack();
    ILauncherDispatcher { contract_address: stack.launcher }.collect(USDC());
}

/// Native USDC's blocklist, part of its deployed ABI.
#[starknet::interface]
trait IBlocklistable<T> {
    fn blocklister(self: @T) -> ContractAddress;
    fn blocklist(ref self: T, address: ContractAddress);
    fn is_blocklisted(self: @T, address: ContractAddress) -> bool;
}

fn blocklist_usdc(account: ContractAddress) {
    let usdc = IBlocklistableDispatcher { contract_address: USDC() };
    start_cheat_caller_address(USDC(), usdc.blocklister());
    usdc.blocklist(account);
    stop_cheat_caller_address(USDC());
    assert(usdc.is_blocklisted(account), 'not blocklisted');
}

// A payout wallet the quote token refuses must not stop `collect`: the protocol share, the
// buyback and the burn of every later collect depend on it.
#[test]
#[fork("MAINNET")]
#[feature("safe_dispatcher")]
fn test_collect_works_with_blocklisted_payout_wallet() {
    let (stack, launcher, token, info) = launch(false);
    trade(token, info);
    blocklist_usdc(PAYOUT());
    let before = snapshot(stack, token);

    let mut spy = spy_events();
    let split = collect(launcher, token);

    assert(split.creator_quote > 0 && split.protocol_quote > 0, 'fees');
    let after = snapshot(stack, token);
    assert(before.meme_supply - after.meme_supply == split.burn_meme, 'burned');
    assert(after.unsplit_usdc - before.unsplit_usdc == split.protocol_quote, 'protocol');
    // Nothing was sent to the payout wallet.
    assert(transferred(ref spy, USDC(), stack.launcher, PAYOUT()) == 0, 'usdc paid');
    assert(transferred(ref spy, token, stack.launcher, PAYOUT()) == 0, 'meme paid');
    assert(after.payout_quote == before.payout_quote, 'payout quote');
    assert(after.payout_meme == before.payout_meme, 'payout meme');

    // Only the claim is blocked, and it leaves the balance in place.
    start_cheat_caller_address(launcher.contract_address, OTHER());
    let result = ILauncherSafeDispatcher { contract_address: launcher.contract_address }
        .claim(token);
    stop_cheat_caller_address(launcher.contract_address);
    match result {
        Result::Ok(_) => panic!("claim paid a blocklisted wallet"),
        Result::Err(data) => assert(*data.at(0) == 'Address is blocklisted', 'wrong error'),
    }
    assert(
        launcher.claimable(token) == (split.creator_quote, split.creator_meme), 'claimable kept',
    );

    // Later collects keep working.
    trade(token, info);
    let next = collect(launcher, token);
    assert(next.protocol_quote > 0, 'second collect');
}

fn claim_as(launcher: ILauncherDispatcher, caller: ContractAddress, token: ContractAddress) {
    start_cheat_caller_address(launcher.contract_address, caller);
    launcher.claim(token);
    stop_cheat_caller_address(launcher.contract_address);
}

#[test]
#[fork("MAINNET")]
fn test_claim_pays_payout_wallet_and_zeroes() {
    let (stack, launcher, token, info) = launch(true);
    trade(token, info);
    let first = collect(launcher, token);
    // A second collect adds to the same balance.
    trade(token, info);
    let second = collect(launcher, token);
    let quote_owed = first.creator_quote + second.creator_quote;
    let meme_owed = first.creator_meme + second.creator_meme;
    assert(quote_owed > 0 && meme_owed > 0, 'nothing owed');
    assert(launcher.claimable(token) == (quote_owed, meme_owed), 'claimable');
    let before = snapshot(stack, token);

    // Anyone may claim, and only the payout wallet is paid.
    let mut spy = spy_events();
    claim_as(launcher, OTHER(), token);

    let after = snapshot(stack, token);
    assert(after.payout_quote - before.payout_quote == quote_owed, 'payout quote');
    assert(after.payout_meme - before.payout_meme == meme_owed, 'payout meme');
    assert(after.claimable_quote == 0 && after.claimable_meme == 0, 'not zeroed');
    assert(after.launcher_quote == before.launcher_quote - quote_owed, 'launcher quote');
    assert(after.launcher_meme == before.launcher_meme - meme_owed, 'launcher meme');
    assert(transferred(ref spy, USDC(), stack.launcher, OTHER()) == 0, 'caller paid usdc');
    assert(transferred(ref spy, token, stack.launcher, OTHER()) == 0, 'caller paid meme');
    spy
        .assert_emitted(
            @array![
                (
                    stack.launcher,
                    Launcher::Event::Claimed(
                        Launcher::Claimed {
                            token, payout_wallet: PAYOUT(), quote: quote_owed, meme: meme_owed,
                        },
                    ),
                ),
            ],
        );

    // A second claim has nothing to pay and changes nothing.
    let mut spy = spy_events();
    claim_as(launcher, PAYOUT(), token);
    assert(snapshot(stack, token) == after, 'second claim');
    assert(spy.get_events().emitted_by(stack.launcher).events.len() == 0, 'second event');
    assert(spy.get_events().emitted_by(token).events.len() == 0, 'meme moved');
}

#[test]
#[should_panic(expected: 'UNKNOWN_TOKEN')]
fn test_claim_unknown_token_panics() {
    let stack = deploy_stack();
    ILauncherDispatcher { contract_address: stack.launcher }.claim(USDC());
}
