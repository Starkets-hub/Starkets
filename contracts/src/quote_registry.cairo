//! Quote token registry.
//!
//! Holds the opening price tick and the enabled flag of every quote token a launch may be
//! paired with. The owner changes a config only through a `QUOTE_TIMELOCK_SECONDS` delay.
//! `set_enabled` is the one instant lever and can only flip `enabled` on an existing
//! config. Ownership moves in two steps and cannot be renounced. The contract holds no
//! funds and has no upgrade path.

#[starknet::contract]
pub mod QuoteRegistry {
    use core::panic_with_felt252;
    use openzeppelin::access::ownable::OwnableComponent;
    use openzeppelin::interfaces::ownable::{IOwnableTwoStep, IOwnableTwoStepCamelOnly};
    use starknet::storage::{Map, StorageMapReadAccess, StorageMapWriteAccess};
    use starknet::{ContractAddress, get_block_timestamp};
    use crate::constants::QUOTE_TIMELOCK_SECONDS;
    use crate::ekubo::i129;
    use crate::interfaces::{IQuoteRegistry, QuoteConfig};

    component!(path: OwnableComponent, storage: ownable, event: OwnableEvent);

    // Two-step ownership that cannot be renounced: the owner-only functions must stay
    // reachable for the life of the contract. Everything but `renounce_ownership` delegates
    // to the OpenZeppelin component.
    impl OwnableTwoStepInnerImpl = OwnableComponent::OwnableTwoStepImpl<ContractState>;
    impl OwnableTwoStepCamelInnerImpl =
        OwnableComponent::OwnableTwoStepCamelOnlyImpl<ContractState>;
    impl OwnableInternalImpl = OwnableComponent::InternalImpl<ContractState>;

    #[abi(embed_v0)]
    impl OwnableTwoStepImpl of IOwnableTwoStep<ContractState> {
        fn owner(self: @ContractState) -> ContractAddress {
            OwnableTwoStepInnerImpl::owner(self)
        }

        fn pending_owner(self: @ContractState) -> ContractAddress {
            OwnableTwoStepInnerImpl::pending_owner(self)
        }

        fn accept_ownership(ref self: ContractState) {
            OwnableTwoStepInnerImpl::accept_ownership(ref self)
        }

        fn transfer_ownership(ref self: ContractState, new_owner: ContractAddress) {
            OwnableTwoStepInnerImpl::transfer_ownership(ref self, new_owner)
        }

        fn renounce_ownership(ref self: ContractState) {
            panic_with_felt252('RENOUNCE_DISABLED')
        }
    }

    #[abi(embed_v0)]
    impl OwnableTwoStepCamelOnlyImpl of IOwnableTwoStepCamelOnly<ContractState> {
        fn pendingOwner(self: @ContractState) -> ContractAddress {
            OwnableTwoStepCamelInnerImpl::pendingOwner(self)
        }

        fn acceptOwnership(ref self: ContractState) {
            OwnableTwoStepCamelInnerImpl::acceptOwnership(ref self)
        }

        fn transferOwnership(ref self: ContractState, newOwner: ContractAddress) {
            OwnableTwoStepCamelInnerImpl::transferOwnership(ref self, newOwner)
        }

        fn renounceOwnership(ref self: ContractState) {
            panic_with_felt252('RENOUNCE_DISABLED')
        }
    }

    #[storage]
    struct Storage {
        #[substorage(v0)]
        ownable: OwnableComponent::Storage,
        configs: Map<ContractAddress, QuoteConfig>,
        // Explicit existence flag, so a config equal to the zero value is still a known quote.
        known: Map<ContractAddress, bool>,
        pending_configs: Map<ContractAddress, QuoteConfig>,
        // 0 means nothing is pending.
        pending_eta: Map<ContractAddress, u64>,
    }

    #[event]
    #[derive(Drop, starknet::Event)]
    pub enum Event {
        #[flat]
        OwnableEvent: OwnableComponent::Event,
        QuoteProposed: QuoteProposed,
        QuoteExecuted: QuoteExecuted,
        QuoteCancelled: QuoteCancelled,
        QuoteEnabled: QuoteEnabled,
    }

    #[derive(Drop, starknet::Event)]
    pub struct QuoteProposed {
        #[key]
        pub token: ContractAddress,
        pub config: QuoteConfig,
        pub eta: u64,
    }

    #[derive(Drop, starknet::Event)]
    pub struct QuoteExecuted {
        #[key]
        pub token: ContractAddress,
        pub config: QuoteConfig,
    }

    #[derive(Drop, starknet::Event)]
    pub struct QuoteCancelled {
        #[key]
        pub token: ContractAddress,
    }

    #[derive(Drop, starknet::Event)]
    pub struct QuoteEnabled {
        #[key]
        pub token: ContractAddress,
        pub enabled: bool,
    }

    fn zero_config() -> QuoteConfig {
        QuoteConfig { start_tick: i129 { mag: 0, sign: false }, is_stock: false, enabled: false }
    }

    /// `initial` configs are live immediately, with no timelock. A zero `owner` is rejected
    /// by the Ownable initializer.
    #[constructor]
    fn constructor(
        ref self: ContractState,
        owner: ContractAddress,
        initial: Span<(ContractAddress, QuoteConfig)>,
    ) {
        self.ownable.initializer(owner);
        for entry in initial {
            let (token, config) = *entry;
            self.configs.write(token, config);
            self.known.write(token, true);
        }
    }

    #[abi(embed_v0)]
    impl QuoteRegistryImpl of IQuoteRegistry<ContractState> {
        fn get_quote(self: @ContractState, token: ContractAddress) -> QuoteConfig {
            self.configs.read(token)
        }

        fn propose(ref self: ContractState, token: ContractAddress, config: QuoteConfig) {
            self.ownable.assert_only_owner();
            let eta = get_block_timestamp() + QUOTE_TIMELOCK_SECONDS;
            self.pending_configs.write(token, config);
            self.pending_eta.write(token, eta);
            self.emit(QuoteProposed { token, config, eta });
        }

        fn execute(ref self: ContractState, token: ContractAddress) {
            let eta = self.pending_eta.read(token);
            assert(eta != 0, 'NO_PENDING');
            assert(get_block_timestamp() >= eta, 'TIMELOCK');
            let config = self.pending_configs.read(token);
            self.configs.write(token, config);
            self.known.write(token, true);
            self.pending_configs.write(token, zero_config());
            self.pending_eta.write(token, 0);
            self.emit(QuoteExecuted { token, config });
        }

        fn cancel(ref self: ContractState, token: ContractAddress) {
            self.ownable.assert_only_owner();
            assert(self.pending_eta.read(token) != 0, 'NO_PENDING');
            self.pending_configs.write(token, zero_config());
            self.pending_eta.write(token, 0);
            self.emit(QuoteCancelled { token });
        }

        fn set_enabled(ref self: ContractState, token: ContractAddress, enabled: bool) {
            self.ownable.assert_only_owner();
            assert(self.known.read(token), 'UNKNOWN_QUOTE');
            let mut config = self.configs.read(token);
            config.enabled = enabled;
            self.configs.write(token, config);
            // A pending proposal would otherwise undo the switch when executed.
            if self.pending_eta.read(token) != 0 {
                self.pending_configs.write(token, zero_config());
                self.pending_eta.write(token, 0);
                self.emit(QuoteCancelled { token });
            }
            self.emit(QuoteEnabled { token, enabled });
        }

        fn pending(self: @ContractState, token: ContractAddress) -> (QuoteConfig, u64) {
            (self.pending_configs.read(token), self.pending_eta.read(token))
        }
    }
}
