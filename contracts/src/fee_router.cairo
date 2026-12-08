//! FeeRouter. Turns the protocol and creator-buyback shares of trading fees into USDC paid
//! to treasury and growth, and into burns.
//!
//! - The Launcher transfers fees in and then calls `notify`, which credits pending counters.
//!   Every spend is bounded by a counter, never by the contract's balance, so tokens sent
//!   here any other way stay inert.
//! - The keeper runs the swaps through the Ekubo Router. Each swap function fixes its output
//!   token (USDC, the creator's token or the platform token), checks the keeper's route
//!   against it and clears the output to this contract. Swapped creator and platform tokens
//!   are burned in the same call.
//! - USDC leaves only through `split_usdc`, to the treasury and growth wallets. No function
//!   sends a token to an address chosen by its caller.
//! - There is no withdraw, sweep or upgrade path. The owner can only set the launcher and
//!   the platform token once each, replace the keeper and replace the fee wallets. The
//!   TradeRouter and the Launcher read the fee wallets from here.

#[starknet::contract]
pub mod FeeRouter {
    use core::num::traits::Zero;
    use core::panic_with_felt252;
    use openzeppelin::access::ownable::OwnableComponent;
    use openzeppelin::interfaces::ownable::{IOwnableTwoStep, IOwnableTwoStepCamelOnly};
    use openzeppelin::interfaces::token::erc20::{IERC20Dispatcher, IERC20DispatcherTrait};
    use starknet::storage::{
        Map, StorageMapReadAccess, StorageMapWriteAccess, StoragePointerReadAccess,
        StoragePointerWriteAccess,
    };
    use starknet::{ContractAddress, get_caller_address, get_contract_address};
    use crate::ekubo::{
        IClearDispatcher, IClearDispatcherTrait, IRouterDispatcher, IRouterDispatcherTrait,
        RouteNode, TokenAmount, i129,
    };
    use crate::interfaces::{
        IFeeRouter, ILaunchTokenDispatcher, ILaunchTokenDispatcherTrait, ILauncherDispatcher,
        ILauncherDispatcherTrait,
    };
    use crate::math::fees::split_protocol_usdc;
    use crate::route::assert_route;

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
            panic_with_felt252(Errors::RENOUNCE_DISABLED)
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
            panic_with_felt252(Errors::RENOUNCE_DISABLED)
        }
    }

    pub mod Errors {
        pub const ZERO_ADDRESS: felt252 = 'ZERO_ADDRESS';
        pub const ALREADY_SET: felt252 = 'ALREADY_SET';
        pub const NO_LAUNCHER: felt252 = 'NO_LAUNCHER';
        pub const RENOUNCE_DISABLED: felt252 = 'RENOUNCE_DISABLED';
        pub const PLATFORM_IS_USDC: felt252 = 'PLATFORM_IS_USDC';
        pub const ONLY_LAUNCHER: felt252 = 'ONLY_LAUNCHER';
        pub const ONLY_KEEPER: felt252 = 'ONLY_KEEPER';
        pub const NOTHING_PENDING: felt252 = 'NOTHING_PENDING';
        pub const NO_PLATFORM_TOKEN: felt252 = 'NO_PLATFORM_TOKEN';
        pub const ALREADY_USDC: felt252 = 'ALREADY_USDC';
        pub const AMOUNT_TOO_LARGE: felt252 = 'AMOUNT_TOO_LARGE';
        pub const TRANSFER_FAILED: felt252 = 'TRANSFER_FAILED';
    }

    #[storage]
    struct Storage {
        #[substorage(v0)]
        ownable: OwnableComponent::Storage,
        // Fixed at deployment.
        usdc: ContractAddress,
        stage_threshold_usdc: u256,
        ekubo_router: ContractAddress,
        // Replaceable by the owner.
        treasury: ContractAddress,
        growth: ContractAddress,
        keeper: ContractAddress,
        // Set once by the owner.
        launcher: ContractAddress,
        platform_token: ContractAddress,
        // 1 or 2. Only ever moves from 1 to 2.
        stage: u8,
        treasury_inflow_usdc: u256,
        unsplit_usdc: u256,
        pending_protocol: Map<ContractAddress, u256>,
        // (meme, quote) -> quote waiting to buy back and burn `meme`.
        pending_creator_buyback: Map<(ContractAddress, ContractAddress), u256>,
        // token_in -> amount waiting to buy back and burn the platform token.
        pending_platform_buyback: Map<ContractAddress, u256>,
    }

    #[event]
    #[derive(Drop, starknet::Event)]
    pub enum Event {
        #[flat]
        OwnableEvent: OwnableComponent::Event,
        LauncherSet: LauncherSet,
        PlatformTokenSet: PlatformTokenSet,
        KeeperSet: KeeperSet,
        FeeWalletsUpdated: FeeWalletsUpdated,
        Notified: Notified,
        Split: Split,
        StageAdvanced: StageAdvanced,
        ProtocolConverted: ProtocolConverted,
        BuybackBurned: BuybackBurned,
    }

    #[derive(Drop, starknet::Event)]
    pub struct LauncherSet {
        pub launcher: ContractAddress,
    }

    #[derive(Drop, starknet::Event)]
    pub struct PlatformTokenSet {
        pub token: ContractAddress,
    }

    #[derive(Drop, starknet::Event)]
    pub struct KeeperSet {
        pub keeper: ContractAddress,
    }

    #[derive(Drop, starknet::Event)]
    pub struct FeeWalletsUpdated {
        pub treasury: ContractAddress,
        pub growth: ContractAddress,
    }

    #[derive(Drop, starknet::Event)]
    pub struct Notified {
        #[key]
        pub meme: ContractAddress,
        #[key]
        pub quote: ContractAddress,
        pub creator_buyback_quote: u256,
        pub protocol_quote: u256,
    }

    #[derive(Drop, starknet::Event)]
    pub struct Split {
        pub stage: u8,
        pub buyback: u256,
        pub treasury: u256,
        pub growth: u256,
    }

    #[derive(Drop, starknet::Event)]
    pub struct StageAdvanced {
        pub at_inflow: u256,
    }

    #[derive(Drop, starknet::Event)]
    pub struct ProtocolConverted {
        #[key]
        pub quote: ContractAddress,
        pub amount_in: u256,
        pub usdc_out: u256,
    }

    /// `amount_in` is the input actually spent; any unspent input went back to its pending
    /// counter.
    #[derive(Drop, starknet::Event)]
    pub struct BuybackBurned {
        #[key]
        pub token: ContractAddress,
        pub token_in: ContractAddress,
        pub amount_in: u256,
        pub burned: u256,
    }

    /// Starts in stage 1 with no launcher and no platform token.
    #[constructor]
    fn constructor(
        ref self: ContractState,
        owner: ContractAddress,
        usdc: ContractAddress,
        treasury: ContractAddress,
        growth: ContractAddress,
        stage_threshold_usdc: u256,
        keeper: ContractAddress,
        ekubo_router: ContractAddress,
    ) {
        for address in array![owner, usdc, treasury, growth, keeper, ekubo_router] {
            assert(address.is_non_zero(), Errors::ZERO_ADDRESS);
        }
        self.ownable.initializer(owner);
        self.usdc.write(usdc);
        self.treasury.write(treasury);
        self.growth.write(growth);
        self.stage_threshold_usdc.write(stage_threshold_usdc);
        self.ekubo_router.write(ekubo_router);
        self.keeper.write(keeper);
        self.stage.write(1);
    }

    #[abi(embed_v0)]
    impl FeeRouterImpl of IFeeRouter<ContractState> {
        fn set_launcher(ref self: ContractState, launcher: ContractAddress) {
            self.ownable.assert_only_owner();
            assert(launcher.is_non_zero(), Errors::ZERO_ADDRESS);
            assert(self.launcher.read().is_zero(), Errors::ALREADY_SET);
            self.launcher.write(launcher);
            self.emit(LauncherSet { launcher });
        }

        fn set_platform_token(ref self: ContractState, token: ContractAddress) {
            self.ownable.assert_only_owner();
            assert(token.is_non_zero(), Errors::ZERO_ADDRESS);
            // USDC is the buyback input; it cannot also be the burned output.
            assert(token != self.usdc.read(), Errors::PLATFORM_IS_USDC);
            assert(self.platform_token.read().is_zero(), Errors::ALREADY_SET);
            // The platform token is burned through `ILaunchToken::burn`, so it must be a Starkets
            // launch. `info` panics `'UNKNOWN_TOKEN'` for any other token.
            let launcher = self.launcher.read();
            assert(launcher.is_non_zero(), Errors::NO_LAUNCHER);
            let _ = ILauncherDispatcher { contract_address: launcher }.info(token);
            self.platform_token.write(token);
            self.emit(PlatformTokenSet { token });
        }

        fn set_keeper(ref self: ContractState, keeper: ContractAddress) {
            self.ownable.assert_only_owner();
            assert(keeper.is_non_zero(), Errors::ZERO_ADDRESS);
            self.keeper.write(keeper);
            self.emit(KeeperSet { keeper });
        }

        fn set_fee_wallets(
            ref self: ContractState, treasury: ContractAddress, growth: ContractAddress,
        ) {
            self.ownable.assert_only_owner();
            assert(treasury.is_non_zero() && growth.is_non_zero(), Errors::ZERO_ADDRESS);
            self.treasury.write(treasury);
            self.growth.write(growth);
            self.emit(FeeWalletsUpdated { treasury, growth });
        }

        fn notify(
            ref self: ContractState,
            meme: ContractAddress,
            quote: ContractAddress,
            creator_buyback_quote: u256,
            protocol_quote: u256,
        ) {
            let launcher = self.launcher.read();
            assert(
                launcher.is_non_zero() && get_caller_address() == launcher, Errors::ONLY_LAUNCHER,
            );

            let key = (meme, quote);
            self
                .pending_creator_buyback
                .write(key, self.pending_creator_buyback.read(key) + creator_buyback_quote);

            // A zero platform token never matches: launch tokens have non-zero addresses.
            if meme == self.platform_token.read() {
                self
                    .pending_platform_buyback
                    .write(quote, self.pending_platform_buyback.read(quote) + protocol_quote);
            } else if quote == self.usdc.read() {
                self.unsplit_usdc.write(self.unsplit_usdc.read() + protocol_quote);
            } else {
                self
                    .pending_protocol
                    .write(quote, self.pending_protocol.read(quote) + protocol_quote);
            }

            self.emit(Notified { meme, quote, creator_buyback_quote, protocol_quote });
        }

        fn split_usdc(ref self: ContractState) {
            let amount = self.unsplit_usdc.read();
            if amount == 0 {
                return;
            }
            let stage = self.stage.read();
            let (buyback, treasury, growth) = split_protocol_usdc(amount, stage);
            let usdc = self.usdc.read();

            self.unsplit_usdc.write(0);
            self
                .pending_platform_buyback
                .write(usdc, self.pending_platform_buyback.read(usdc) + buyback);
            let inflow = self.treasury_inflow_usdc.read() + treasury;
            self.treasury_inflow_usdc.write(inflow);
            let advance = stage == 1 && inflow >= self.stage_threshold_usdc.read();
            if advance {
                self.stage.write(2);
            }

            let token = IERC20Dispatcher { contract_address: usdc };
            if treasury > 0 {
                assert(token.transfer(self.treasury.read(), treasury), Errors::TRANSFER_FAILED);
            }
            if growth > 0 {
                assert(token.transfer(self.growth.read(), growth), Errors::TRANSFER_FAILED);
            }

            self.emit(Split { stage, buyback, treasury, growth });
            if advance {
                self.emit(StageAdvanced { at_inflow: inflow });
            }
        }

        fn convert_protocol(
            ref self: ContractState,
            quote: ContractAddress,
            route: Array<RouteNode>,
            min_usdc_out: u256,
        ) {
            self.assert_only_keeper();
            let usdc = self.usdc.read();
            assert(quote != usdc, Errors::ALREADY_USDC);
            let amount = self.pending_protocol.read(quote);
            assert(amount > 0, Errors::NOTHING_PENDING);

            self.pending_protocol.write(quote, 0);
            let (refund, out) = self.swap(quote, usdc, amount, route, min_usdc_out);
            self.pending_protocol.write(quote, self.pending_protocol.read(quote) + refund);
            self.unsplit_usdc.write(self.unsplit_usdc.read() + out);

            self.emit(ProtocolConverted { quote, amount_in: spent(amount, refund), usdc_out: out });
        }

        fn execute_creator_buyback(
            ref self: ContractState,
            meme: ContractAddress,
            quote: ContractAddress,
            route: Array<RouteNode>,
            min_out: u256,
        ) {
            self.assert_only_keeper();
            let key = (meme, quote);
            let amount = self.pending_creator_buyback.read(key);
            // A non-zero counter exists only for pairs the Launcher notified, so `meme` is a
            // Starkets launch token.
            assert(amount > 0, Errors::NOTHING_PENDING);

            self.pending_creator_buyback.write(key, 0);
            let (refund, out) = self.swap(quote, meme, amount, route, min_out);
            self
                .pending_creator_buyback
                .write(key, self.pending_creator_buyback.read(key) + refund);
            self.burn(meme, quote, spent(amount, refund), out);
        }

        fn execute_platform_buyback(
            ref self: ContractState,
            token_in: ContractAddress,
            route: Array<RouteNode>,
            min_out: u256,
        ) {
            self.assert_only_keeper();
            let platform = self.platform_token.read();
            assert(platform.is_non_zero(), Errors::NO_PLATFORM_TOKEN);
            let amount = self.pending_platform_buyback.read(token_in);
            assert(amount > 0, Errors::NOTHING_PENDING);

            self.pending_platform_buyback.write(token_in, 0);
            let (refund, out) = self.swap(token_in, platform, amount, route, min_out);
            self
                .pending_platform_buyback
                .write(token_in, self.pending_platform_buyback.read(token_in) + refund);
            self.burn(platform, token_in, spent(amount, refund), out);
        }

        fn stage(self: @ContractState) -> u8 {
            self.stage.read()
        }

        fn treasury_inflow_usdc(self: @ContractState) -> u256 {
            self.treasury_inflow_usdc.read()
        }

        fn unsplit_usdc(self: @ContractState) -> u256 {
            self.unsplit_usdc.read()
        }

        fn pending_protocol(self: @ContractState, quote: ContractAddress) -> u256 {
            self.pending_protocol.read(quote)
        }

        fn pending_creator_buyback(
            self: @ContractState, meme: ContractAddress, quote: ContractAddress,
        ) -> u256 {
            self.pending_creator_buyback.read((meme, quote))
        }

        fn pending_platform_buyback(self: @ContractState, token: ContractAddress) -> u256 {
            self.pending_platform_buyback.read(token)
        }

        fn launcher(self: @ContractState) -> ContractAddress {
            self.launcher.read()
        }

        fn platform_token(self: @ContractState) -> ContractAddress {
            self.platform_token.read()
        }

        fn keeper(self: @ContractState) -> ContractAddress {
            self.keeper.read()
        }

        fn treasury(self: @ContractState) -> ContractAddress {
            self.treasury.read()
        }

        fn growth(self: @ContractState) -> ContractAddress {
            self.growth.read()
        }
    }

    #[generate_trait]
    impl InternalImpl of InternalTrait {
        fn assert_only_keeper(self: @ContractState) {
            assert(get_caller_address() == self.keeper.read(), Errors::ONLY_KEEPER);
        }

        /// Swaps exactly `amount` of `token_in` for `token_out` through the Ekubo Router.
        /// The input goes to the Router, the swap runs along `route`, the output is cleared
        /// to this contract (Ekubo panics `'CLEAR_AT_LEAST_MINIMUM'` below `min_out`) and the
        /// unspent input is cleared back here. Returns (refund, out). Callers zero their
        /// counter before the swap and add the refund to it afterwards, never overwrite it,
        /// so a credit that lands while the swap runs is kept.
        ///
        /// Each clear sweeps the Router's whole balance of that token, so both values can
        /// include tokens someone else left in the Router. They are real tokens received by
        /// this contract, so crediting them keeps every counter backed.
        fn swap(
            ref self: ContractState,
            token_in: ContractAddress,
            token_out: ContractAddress,
            amount: u256,
            route: Array<RouteNode>,
            min_out: u256,
        ) -> (u256, u256) {
            assert_route(route.span(), token_in, token_out);
            let mag: u128 = amount.try_into().expect(Errors::AMOUNT_TOO_LARGE);
            let router = self.ekubo_router.read();
            let this = get_contract_address();

            assert(
                IERC20Dispatcher { contract_address: token_in }.transfer(router, amount),
                Errors::TRANSFER_FAILED,
            );
            IRouterDispatcher { contract_address: router }
                .multihop_swap(
                    route, TokenAmount { token: token_in, amount: i129 { mag, sign: false } },
                );
            let clear = IClearDispatcher { contract_address: router };
            let out = clear.clear_minimum_to_recipient(token_out, min_out, this);
            let refund = clear.clear_minimum_to_recipient(token_in, 0, this);
            (refund, out)
        }

        /// Burns `burned` of `token`, all of which this contract just received from a swap.
        fn burn(
            ref self: ContractState,
            token: ContractAddress,
            token_in: ContractAddress,
            amount_in: u256,
            burned: u256,
        ) {
            if burned > 0 {
                ILaunchTokenDispatcher { contract_address: token }.burn(burned);
            }
            self.emit(BuybackBurned { token, token_in, amount_in, burned });
        }
    }

    /// Input actually spent. A refund above `amount` (stray Router balance) means none.
    fn spent(amount: u256, refund: u256) -> u256 {
        if refund >= amount {
            0
        } else {
            amount - refund
        }
    }
}
