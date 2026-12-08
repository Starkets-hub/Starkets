//! Launch token. One instance per launched memecoin.
//!
//! - Fixed supply: the constructor mints `TOTAL_SUPPLY` to the launcher. There is no other
//!   mint path, no owner, no setter and no upgrade path.
//! - Launch guard: while `now < guard_end`, a transfer that is not sent by the launcher may
//!   not leave a non-exempt recipient above `WALLET_CAP`.
//! - Built-in router allowance: the trade router may move any holder's tokens through
//!   `transfer_from` / `transferFrom` without a prior `approve`, and
//!   `allowance(_, trade_router)` reports `u256::MAX`. The trade router only ever pulls
//!   tokens from its own caller.

#[starknet::contract]
pub mod LaunchToken {
    use core::num::traits::{Bounded, Zero};
    use openzeppelin::interfaces::token::erc20::{IERC20, IERC20CamelOnly, IERC20Metadata};
    use openzeppelin::token::erc20::{DefaultConfig, ERC20Component};
    use starknet::storage::{
        Map, StorageMapReadAccess, StorageMapWriteAccess, StoragePointerReadAccess,
        StoragePointerWriteAccess,
    };
    use starknet::{ContractAddress, get_block_timestamp, get_caller_address};
    use crate::constants::{TOTAL_SUPPLY, WALLET_CAP};
    use crate::interfaces::ILaunchToken;

    component!(path: ERC20Component, storage: erc20, event: ERC20Event);

    // Only the component's internal functions are used. The external ERC20 surface is
    // implemented below so that the router allowance holds on every entry point.
    impl ERC20InternalImpl = ERC20Component::InternalImpl<ContractState>;

    pub mod Errors {
        pub const LAUNCH_GUARD_CAP: felt252 = 'LAUNCH_GUARD_CAP';
        pub const ZERO_LAUNCHER: felt252 = 'ZERO_LAUNCHER';
        pub const ZERO_TRADE_ROUTER: felt252 = 'ZERO_TRADE_ROUTER';
    }

    #[storage]
    struct Storage {
        #[substorage(v0)]
        erc20: ERC20Component::Storage,
        metadata_uri: ByteArray,
        launcher: ContractAddress,
        trade_router: ContractAddress,
        guard_end: u64,
        exempt: Map<ContractAddress, bool>,
    }

    #[event]
    #[derive(Drop, starknet::Event)]
    enum Event {
        #[flat]
        ERC20Event: ERC20Component::Event,
    }

    /// `guard_end` is an absolute Unix timestamp; 0 disables the guard. `exempt` lists
    /// recipients the guard never caps, such as Ekubo Core.
    #[constructor]
    fn constructor(
        ref self: ContractState,
        name: ByteArray,
        symbol: ByteArray,
        metadata_uri: ByteArray,
        launcher: ContractAddress,
        trade_router: ContractAddress,
        guard_end: u64,
        exempt: Span<ContractAddress>,
    ) {
        assert(launcher.is_non_zero(), Errors::ZERO_LAUNCHER);
        // A zero router would grant the built-in allowance to the zero address.
        assert(trade_router.is_non_zero(), Errors::ZERO_TRADE_ROUTER);

        self.erc20.initializer(name, symbol);
        self.metadata_uri.write(metadata_uri);
        self.launcher.write(launcher);
        self.trade_router.write(trade_router);
        self.guard_end.write(guard_end);
        for address in exempt {
            self.exempt.write(*address, true);
        }

        // The only mint. `after_update` never caps it (`from` is zero).
        self.erc20.mint(launcher, TOTAL_SUPPLY);
    }

    impl ERC20HooksImpl of ERC20Component::ERC20HooksTrait<ContractState> {
        /// Runs after every balance change. While the guard window is open, a transfer that
        /// is not sent by the launcher may not leave a non-exempt recipient above
        /// `WALLET_CAP`. Burns (recipient zero) and the constructor mint (from zero) are
        /// never capped.
        fn after_update(
            ref self: ERC20Component::ComponentState<ContractState>,
            from: ContractAddress,
            recipient: ContractAddress,
            amount: u256,
        ) {
            if recipient.is_zero() || from.is_zero() {
                return;
            }
            let contract = self.get_contract();
            let guard_end = contract.guard_end.read();
            if guard_end == 0 || get_block_timestamp() >= guard_end {
                return;
            }
            if from == contract.launcher.read() {
                return;
            }
            if contract.exempt.read(recipient) {
                return;
            }
            assert(self.ERC20_balances.read(recipient) <= WALLET_CAP, Errors::LAUNCH_GUARD_CAP);
        }
    }

    #[abi(embed_v0)]
    impl ERC20Impl of IERC20<ContractState> {
        fn total_supply(self: @ContractState) -> u256 {
            self.erc20.ERC20_total_supply.read()
        }

        fn balance_of(self: @ContractState, account: ContractAddress) -> u256 {
            self.erc20.ERC20_balances.read(account)
        }

        /// Returns `u256::MAX` for the trade router regardless of any stored value. An
        /// `approve(trade_router, x)` still succeeds and stores `x`, but that value is never
        /// read: the router's allowance is always unlimited.
        fn allowance(
            self: @ContractState, owner: ContractAddress, spender: ContractAddress,
        ) -> u256 {
            if spender == self.trade_router.read() {
                return Bounded::MAX;
            }
            self.erc20.ERC20_allowances.read((owner, spender))
        }

        fn transfer(ref self: ContractState, recipient: ContractAddress, amount: u256) -> bool {
            let sender = get_caller_address();
            self.erc20._transfer(sender, recipient, amount);
            true
        }

        fn transfer_from(
            ref self: ContractState,
            sender: ContractAddress,
            recipient: ContractAddress,
            amount: u256,
        ) -> bool {
            self._transfer_from(sender, recipient, amount)
        }

        fn approve(ref self: ContractState, spender: ContractAddress, amount: u256) -> bool {
            let caller = get_caller_address();
            self.erc20._approve(caller, spender, amount);
            true
        }
    }

    #[abi(embed_v0)]
    impl ERC20MetadataImpl of IERC20Metadata<ContractState> {
        fn name(self: @ContractState) -> ByteArray {
            self.erc20.ERC20_name.read()
        }

        fn symbol(self: @ContractState) -> ByteArray {
            self.erc20.ERC20_symbol.read()
        }

        fn decimals(self: @ContractState) -> u8 {
            DefaultConfig::DECIMALS
        }
    }

    /// camelCase entry points. Each delegates to its snake_case counterpart.
    #[abi(embed_v0)]
    impl ERC20CamelOnlyImpl of IERC20CamelOnly<ContractState> {
        fn totalSupply(self: @ContractState) -> u256 {
            ERC20Impl::total_supply(self)
        }

        fn balanceOf(self: @ContractState, account: ContractAddress) -> u256 {
            ERC20Impl::balance_of(self, account)
        }

        fn transferFrom(
            ref self: ContractState,
            sender: ContractAddress,
            recipient: ContractAddress,
            amount: u256,
        ) -> bool {
            ERC20Impl::transfer_from(ref self, sender, recipient, amount)
        }
    }

    #[abi(embed_v0)]
    impl LaunchTokenImpl of ILaunchToken<ContractState> {
        fn burn(ref self: ContractState, amount: u256) {
            self.erc20.burn(get_caller_address(), amount);
        }

        fn metadata_uri(self: @ContractState) -> ByteArray {
            self.metadata_uri.read()
        }

        fn guard_end(self: @ContractState) -> u64 {
            self.guard_end.read()
        }

        fn launcher(self: @ContractState) -> ContractAddress {
            self.launcher.read()
        }

        fn trade_router(self: @ContractState) -> ContractAddress {
            self.trade_router.read()
        }

        fn is_exempt(self: @ContractState, account: ContractAddress) -> bool {
            self.exempt.read(account)
        }
    }

    #[generate_trait]
    impl InternalImpl of InternalTrait {
        /// Moves tokens on behalf of `sender`. The trade router skips allowance spending;
        /// every other caller goes through the standard OpenZeppelin spend path.
        fn _transfer_from(
            ref self: ContractState,
            sender: ContractAddress,
            recipient: ContractAddress,
            amount: u256,
        ) -> bool {
            let caller = get_caller_address();
            if caller != self.trade_router.read() {
                self.erc20._spend_allowance(sender, caller, amount);
            }
            self.erc20._transfer(sender, recipient, amount);
            true
        }
    }
}
