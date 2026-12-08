use openzeppelin::interfaces::ownable::{
    IOwnableTwoStepCamelOnlySafeDispatcher, IOwnableTwoStepCamelOnlySafeDispatcherTrait,
    IOwnableTwoStepDispatcher, IOwnableTwoStepDispatcherTrait, IOwnableTwoStepSafeDispatcher,
    IOwnableTwoStepSafeDispatcherTrait,
};
use snforge_std::{
    ContractClassTrait, DeclareResultTrait, EventSpyAssertionsTrait, declare, spy_events,
    start_cheat_block_timestamp, start_cheat_caller_address,
};
use starkets::constants::QUOTE_TIMELOCK_SECONDS;
use starkets::ekubo::i129;
use starkets::interfaces::{IQuoteRegistryDispatcher, IQuoteRegistryDispatcherTrait, QuoteConfig};
use starkets::quote_registry::QuoteRegistry;
use starknet::ContractAddress;

const START: u64 = 1_000_000;

fn addr(value: felt252) -> ContractAddress {
    value.try_into().unwrap()
}

fn OWNER() -> ContractAddress {
    addr('owner')
}

fn STRANGER() -> ContractAddress {
    addr('stranger')
}

fn STRK() -> ContractAddress {
    addr('strk')
}

fn USDC() -> ContractAddress {
    addr('usdc')
}

fn NEW_QUOTE() -> ContractAddress {
    addr('new_quote')
}

fn tick(mag: u128, sign: bool) -> i129 {
    i129 { mag, sign }
}

fn strk_config() -> QuoteConfig {
    QuoteConfig { start_tick: tick(1_000_000, false), is_stock: false, enabled: true }
}

fn usdc_config() -> QuoteConfig {
    QuoteConfig { start_tick: tick(250_000, true), is_stock: false, enabled: true }
}

fn stock_config() -> QuoteConfig {
    QuoteConfig { start_tick: tick(5_000, false), is_stock: true, enabled: true }
}

fn deploy_with(
    owner: ContractAddress, initial: Array<(ContractAddress, QuoteConfig)>,
) -> (IQuoteRegistryDispatcher, ContractAddress) {
    let class = declare("QuoteRegistry").unwrap().contract_class();
    let mut calldata = array![];
    owner.serialize(ref calldata);
    initial.span().serialize(ref calldata);
    let (address, _) = class.deploy(@calldata).unwrap();
    (IQuoteRegistryDispatcher { contract_address: address }, address)
}

fn deploy() -> (IQuoteRegistryDispatcher, ContractAddress) {
    deploy_with(OWNER(), array![(STRK(), strk_config()), (USDC(), usdc_config())])
}

#[test]
fn test_initial_configs_live() {
    let (registry, _) = deploy();
    assert(registry.get_quote(STRK()) == strk_config(), 'STRK');
    assert(registry.get_quote(USDC()) == usdc_config(), 'USDC');
}

#[test]
fn test_unknown_quote_disabled() {
    let (registry, _) = deploy();
    let config = registry.get_quote(NEW_QUOTE());
    assert(!config.enabled, 'enabled');
    assert(!config.is_stock, 'stock');
    assert(config.start_tick == tick(0, false), 'tick');
}

#[test]
fn test_propose_then_execute_after_72h() {
    let (registry, address) = deploy();
    start_cheat_block_timestamp(address, START);
    start_cheat_caller_address(address, OWNER());
    let mut spy = spy_events();

    registry.propose(NEW_QUOTE(), stock_config());
    let eta = START + QUOTE_TIMELOCK_SECONDS;
    assert(registry.pending(NEW_QUOTE()) == (stock_config(), eta), 'pending');
    assert(!registry.get_quote(NEW_QUOTE()).enabled, 'live early');

    // Anyone may execute once the eta has passed.
    start_cheat_caller_address(address, STRANGER());
    start_cheat_block_timestamp(address, eta + 1);
    registry.execute(NEW_QUOTE());

    assert(registry.get_quote(NEW_QUOTE()) == stock_config(), 'not live');
    assert(registry.pending(NEW_QUOTE()) == (zero_config(), 0), 'pending kept');
    spy
        .assert_emitted(
            @array![
                (
                    address,
                    QuoteRegistry::Event::QuoteProposed(
                        QuoteRegistry::QuoteProposed {
                            token: NEW_QUOTE(), config: stock_config(), eta,
                        },
                    ),
                ),
                (
                    address,
                    QuoteRegistry::Event::QuoteExecuted(
                        QuoteRegistry::QuoteExecuted { token: NEW_QUOTE(), config: stock_config() },
                    ),
                ),
            ],
        );
}

fn zero_config() -> QuoteConfig {
    QuoteConfig { start_tick: tick(0, false), is_stock: false, enabled: false }
}

#[test]
fn test_execute_at_exact_eta() {
    let (registry, address) = deploy();
    start_cheat_block_timestamp(address, START);
    start_cheat_caller_address(address, OWNER());
    registry.propose(NEW_QUOTE(), stock_config());
    start_cheat_block_timestamp(address, START + QUOTE_TIMELOCK_SECONDS);
    registry.execute(NEW_QUOTE());
    assert(registry.get_quote(NEW_QUOTE()) == stock_config(), 'not live');
}

#[test]
#[should_panic(expected: 'TIMELOCK')]
fn test_execute_before_eta_panics() {
    let (registry, address) = deploy();
    start_cheat_block_timestamp(address, START);
    start_cheat_caller_address(address, OWNER());
    registry.propose(NEW_QUOTE(), stock_config());
    start_cheat_block_timestamp(address, START + QUOTE_TIMELOCK_SECONDS - 1);
    registry.execute(NEW_QUOTE());
}

#[test]
#[should_panic(expected: 'NO_PENDING')]
fn test_execute_without_pending_panics() {
    let (registry, _) = deploy();
    registry.execute(STRK());
}

#[test]
fn test_reproposal_restarts_eta() {
    let (registry, address) = deploy();
    start_cheat_caller_address(address, OWNER());
    start_cheat_block_timestamp(address, START);
    registry.propose(NEW_QUOTE(), stock_config());
    let later = START + 1000;
    start_cheat_block_timestamp(address, later);
    registry.propose(NEW_QUOTE(), usdc_config());
    assert(
        registry.pending(NEW_QUOTE()) == (usdc_config(), later + QUOTE_TIMELOCK_SECONDS),
        'overwrite',
    );
}

#[test]
#[should_panic(expected: 'TIMELOCK')]
fn test_reproposal_old_eta_no_longer_valid() {
    let (registry, address) = deploy();
    start_cheat_caller_address(address, OWNER());
    start_cheat_block_timestamp(address, START);
    registry.propose(NEW_QUOTE(), stock_config());
    start_cheat_block_timestamp(address, START + 1000);
    registry.propose(NEW_QUOTE(), usdc_config());
    start_cheat_block_timestamp(address, START + QUOTE_TIMELOCK_SECONDS);
    registry.execute(NEW_QUOTE());
}

#[test]
fn test_cancel_clears_pending() {
    let (registry, address) = deploy();
    start_cheat_caller_address(address, OWNER());
    start_cheat_block_timestamp(address, START);
    let mut spy = spy_events();
    registry.propose(NEW_QUOTE(), stock_config());
    registry.cancel(NEW_QUOTE());
    assert(registry.pending(NEW_QUOTE()) == (zero_config(), 0), 'pending kept');
    spy
        .assert_emitted(
            @array![
                (
                    address,
                    QuoteRegistry::Event::QuoteCancelled(
                        QuoteRegistry::QuoteCancelled { token: NEW_QUOTE() },
                    ),
                ),
            ],
        );
}

#[test]
#[should_panic(expected: 'NO_PENDING')]
fn test_cancelled_proposal_cannot_execute() {
    let (registry, address) = deploy();
    start_cheat_caller_address(address, OWNER());
    start_cheat_block_timestamp(address, START);
    registry.propose(NEW_QUOTE(), stock_config());
    registry.cancel(NEW_QUOTE());
    start_cheat_block_timestamp(address, START + QUOTE_TIMELOCK_SECONDS);
    registry.execute(NEW_QUOTE());
}

#[test]
#[should_panic(expected: 'NO_PENDING')]
fn test_cancel_without_pending_panics() {
    let (registry, address) = deploy();
    start_cheat_caller_address(address, OWNER());
    registry.cancel(STRK());
}

#[test]
#[should_panic(expected: 'Caller is not the owner')]
fn test_non_owner_cannot_propose() {
    let (registry, address) = deploy();
    start_cheat_caller_address(address, STRANGER());
    registry.propose(NEW_QUOTE(), stock_config());
}

#[test]
#[should_panic(expected: 'Caller is not the owner')]
fn test_non_owner_cannot_cancel() {
    let (registry, address) = deploy();
    start_cheat_caller_address(address, STRANGER());
    registry.cancel(STRK());
}

#[test]
#[should_panic(expected: 'Caller is not the owner')]
fn test_non_owner_cannot_set_enabled() {
    let (registry, address) = deploy();
    start_cheat_caller_address(address, STRANGER());
    registry.set_enabled(STRK(), false);
}

#[test]
fn test_set_enabled_is_instant_and_keeps_other_fields() {
    let (registry, address) = deploy();
    start_cheat_caller_address(address, OWNER());
    let mut spy = spy_events();
    registry.set_enabled(USDC(), false);
    let config = registry.get_quote(USDC());
    assert(!config.enabled, 'still enabled');
    assert(config.start_tick == usdc_config().start_tick, 'tick changed');
    assert(config.is_stock == usdc_config().is_stock, 'stock changed');
    spy
        .assert_emitted(
            @array![
                (
                    address,
                    QuoteRegistry::Event::QuoteEnabled(
                        QuoteRegistry::QuoteEnabled { token: USDC(), enabled: false },
                    ),
                ),
            ],
        );
    registry.set_enabled(USDC(), true);
    assert(registry.get_quote(USDC()) == usdc_config(), 're-enable');
}

#[test]
#[should_panic(expected: 'UNKNOWN_QUOTE')]
fn test_set_enabled_requires_existing_config() {
    let (registry, address) = deploy();
    start_cheat_caller_address(address, OWNER());
    registry.set_enabled(NEW_QUOTE(), true);
}

#[test]
#[should_panic(expected: 'UNKNOWN_QUOTE')]
fn test_set_enabled_does_not_use_pending_config() {
    let (registry, address) = deploy();
    start_cheat_caller_address(address, OWNER());
    registry.propose(NEW_QUOTE(), stock_config());
    registry.set_enabled(NEW_QUOTE(), true);
}

#[test]
fn test_zero_config_quote_is_known_after_execute() {
    let (registry, address) = deploy();
    start_cheat_caller_address(address, OWNER());
    start_cheat_block_timestamp(address, START);
    registry.propose(NEW_QUOTE(), zero_config());
    start_cheat_block_timestamp(address, START + QUOTE_TIMELOCK_SECONDS);
    registry.execute(NEW_QUOTE());
    registry.set_enabled(NEW_QUOTE(), true);
    assert(registry.get_quote(NEW_QUOTE()).enabled, 'not enabled');
}

#[test]
fn test_ownership_transfer_is_two_step() {
    let (registry, address) = deploy();
    let ownable = IOwnableTwoStepDispatcher { contract_address: address };
    assert(ownable.owner() == OWNER(), 'owner');
    start_cheat_caller_address(address, OWNER());
    ownable.transfer_ownership(STRANGER());
    // Nothing changes until the new owner accepts.
    assert(ownable.owner() == OWNER(), 'transferred early');
    assert(ownable.pending_owner() == STRANGER(), 'pending');
    registry.set_enabled(USDC(), false);

    start_cheat_caller_address(address, STRANGER());
    ownable.accept_ownership();
    assert(ownable.owner() == STRANGER(), 'transferred');
    assert(ownable.pending_owner() == 0.try_into().unwrap(), 'pending kept');
    registry.set_enabled(USDC(), true);
}

#[test]
#[feature("safe_dispatcher")]
fn test_renounce_ownership_disabled() {
    let (_, address) = deploy();
    start_cheat_caller_address(address, OWNER());
    let result = IOwnableTwoStepSafeDispatcher { contract_address: address }.renounce_ownership();
    match result {
        Ok(_) => panic!("renounced"),
        Err(data) => assert(*data.at(0) == 'RENOUNCE_DISABLED', 'wrong error'),
    }
    let result = IOwnableTwoStepCamelOnlySafeDispatcher { contract_address: address }
        .renounceOwnership();
    match result {
        Ok(_) => panic!("renounced"),
        Err(data) => assert(*data.at(0) == 'RENOUNCE_DISABLED', 'wrong error'),
    }
    assert(IOwnableTwoStepDispatcher { contract_address: address }.owner() == OWNER(), 'owner');
}

#[test]
fn test_constructor_rejects_zero_owner() {
    let class = declare("QuoteRegistry").unwrap().contract_class();
    let zero: ContractAddress = 0.try_into().unwrap();
    let mut calldata = array![];
    zero.serialize(ref calldata);
    let initial: Array<(ContractAddress, QuoteConfig)> = array![];
    initial.span().serialize(ref calldata);
    match class.deploy(@calldata) {
        Ok(_) => panic!("zero owner accepted"),
        Err(data) => assert(*data.at(0) == 'New owner is the zero address', 'wrong error'),
    }
}

// The emergency switch must stick: a pending proposal with `enabled: true` could otherwise
// be executed to undo it.
#[test]
#[should_panic(expected: 'NO_PENDING')]
fn test_set_enabled_clears_pending_proposal() {
    let (registry, address) = deploy();
    start_cheat_caller_address(address, OWNER());
    start_cheat_block_timestamp(address, START);
    registry.propose(USDC(), usdc_config());
    let mut spy = spy_events();
    registry.set_enabled(USDC(), false);

    assert(registry.pending(USDC()) == (zero_config(), 0), 'pending kept');
    spy
        .assert_emitted(
            @array![
                (
                    address,
                    QuoteRegistry::Event::QuoteCancelled(
                        QuoteRegistry::QuoteCancelled { token: USDC() },
                    ),
                ),
            ],
        );
    start_cheat_block_timestamp(address, START + QUOTE_TIMELOCK_SECONDS);
    registry.execute(USDC());
}
