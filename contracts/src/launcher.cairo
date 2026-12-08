//! Launcher. Deploys launch tokens and holds their Ekubo liquidity positions.
//!
//! One `launch` deploys a token, opens its Ekubo pool against a registry quote token at the
//! registry's opening price, and deposits the whole supply single-sided into one position.
//! The Launcher keeps the position NFT for good: it has no owner, no setter, no upgrade
//! path, and never calls an Ekubo withdraw or moves or approves a position NFT, so launch
//! liquidity can never be removed. The only Ekubo call on a live position is `collect_fees`,
//! which pays out trading fees and leaves the principal in place.

#[starknet::contract]
pub mod Launcher {
    use core::num::traits::Zero;
    use core::pedersen::pedersen;
    use openzeppelin::interfaces::token::erc20::{IERC20Dispatcher, IERC20DispatcherTrait};
    use starknet::storage::{
        Map, StorageMapReadAccess, StorageMapWriteAccess, StoragePointerReadAccess,
        StoragePointerWriteAccess,
    };
    use starknet::syscalls::deploy_syscall;
    use starknet::{
        ClassHash, ContractAddress, SyscallResultTrait, get_block_timestamp, get_caller_address,
        get_contract_address,
    };
    use crate::constants::{
        BPS_DENOMINATOR, DEV_BUY_MAX_OUT, GRAD_CONFIRM_SECONDS, LAUNCH_MAX_RETURNED, MAX_SQRT_RATIO,
        MIN_SQRT_RATIO, NAME_MAX_BYTES, SYMBOL_MAX_BYTES, TICK_SPACING, TOTAL_SUPPLY,
        is_guard_option,
    };
    use crate::ekubo::{
        IClearDispatcher, IClearDispatcherTrait, ICoreDispatcher, ICoreDispatcherTrait,
        IPositionsDispatcher, IPositionsDispatcherTrait, IRouterDispatcher, IRouterDispatcherTrait,
        PoolKey, RouteNode, TokenAmount, i129,
    };
    use crate::interfaces::{
        IFeeRouterDispatcher, IFeeRouterDispatcherTrait, ILaunchTokenDispatcher,
        ILaunchTokenDispatcherTrait, ILauncher, IQuoteRegistryDispatcher,
        IQuoteRegistryDispatcherTrait, LaunchInfo, LaunchParams,
    };
    use crate::math::fees::{FeeSplit, split_collected, tax_bps_to_pool_fee};
    use crate::math::ticks;

    pub mod Errors {
        pub const NAME_LENGTH: felt252 = 'NAME_LENGTH';
        pub const SYMBOL_LENGTH: felt252 = 'SYMBOL_LENGTH';
        pub const WALLET_BPS: felt252 = 'WALLET_BPS';
        pub const GUARD_OPTION: felt252 = 'GUARD_OPTION';
        pub const ZERO_PAYOUT: felt252 = 'ZERO_PAYOUT';
        pub const QUOTE_DISABLED: felt252 = 'QUOTE_DISABLED';
        pub const POOL_PRICE_MISMATCH: felt252 = 'POOL_PRICE_MISMATCH';
        pub const DEV_BUY_CAP: felt252 = 'DEV_BUY_CAP';
        pub const UNKNOWN_TOKEN: felt252 = 'UNKNOWN_TOKEN';
        pub const TRANSFER_FAILED: felt252 = 'TRANSFER_FAILED';
    }

    #[storage]
    struct Storage {
        token_class_hash: ClassHash,
        quote_registry: ContractAddress,
        fee_router: ContractAddress,
        trade_router: ContractAddress,
        ekubo_core: ContractAddress,
        ekubo_positions: ContractAddress,
        ekubo_router: ContractAddress,
        infos: Map<ContractAddress, LaunchInfo>,
        launched: Map<ContractAddress, bool>,
        // (launch token, asset) -> creator fees the payout wallet can claim. The asset is the
        // launch token itself or its quote token.
        claimable: Map<(ContractAddress, ContractAddress), u256>,
    }

    #[event]
    #[derive(Drop, starknet::Event)]
    pub enum Event {
        TokenLaunched: TokenLaunched,
        FeesCollected: FeesCollected,
        Claimed: Claimed,
        GradArmed: GradArmed,
        GradReset: GradReset,
        Graduated: Graduated,
    }

    #[derive(Drop, starknet::Event)]
    pub struct TokenLaunched {
        #[key]
        pub token: ContractAddress,
        #[key]
        pub creator: ContractAddress,
        pub quote_token: ContractAddress,
        pub tax_bps: u16,
        pub creator_wallet_bps: u16,
        pub guard_seconds: u64,
        pub position_id: u64,
        pub initial_tick: i129,
        pub meme_is_token0: bool,
        pub dev_buy_out: u256,
        pub via_agent: bool,
    }

    /// `split.creator_meme` and `split.creator_quote` were credited to the payout wallet's
    /// claimable balance, not paid; `Claimed` reports the payment.
    #[derive(Drop, starknet::Event)]
    pub struct FeesCollected {
        #[key]
        pub token: ContractAddress,
        pub split: FeeSplit,
    }

    /// The whole claimable balance of `token` was paid to its payout wallet.
    #[derive(Drop, starknet::Event)]
    pub struct Claimed {
        #[key]
        pub token: ContractAddress,
        #[key]
        pub payout_wallet: ContractAddress,
        pub quote: u256,
        pub meme: u256,
    }

    /// The price first sat beyond the graduation threshold; the confirmation timer started.
    #[derive(Drop, starknet::Event)]
    pub struct GradArmed {
        #[key]
        pub token: ContractAddress,
        pub at: u64,
    }

    /// The price fell back under the threshold before confirmation; the timer was cleared.
    #[derive(Drop, starknet::Event)]
    pub struct GradReset {
        #[key]
        pub token: ContractAddress,
    }

    /// The price held beyond the threshold for the confirmation period. Emitted once.
    #[derive(Drop, starknet::Event)]
    pub struct Graduated {
        #[key]
        pub token: ContractAddress,
        pub at: u64,
    }

    /// Every address is fixed for the life of the contract. The fee wallets are not stored:
    /// each launch reads them from the FeeRouter.
    #[constructor]
    fn constructor(
        ref self: ContractState,
        token_class_hash: ClassHash,
        quote_registry: ContractAddress,
        fee_router: ContractAddress,
        trade_router: ContractAddress,
        ekubo_core: ContractAddress,
        ekubo_positions: ContractAddress,
        ekubo_router: ContractAddress,
    ) {
        self.token_class_hash.write(token_class_hash);
        self.quote_registry.write(quote_registry);
        self.fee_router.write(fee_router);
        self.trade_router.write(trade_router);
        self.ekubo_core.write(ekubo_core);
        self.ekubo_positions.write(ekubo_positions);
        self.ekubo_router.write(ekubo_router);
    }

    #[abi(embed_v0)]
    impl LauncherImpl of ILauncher<ContractState> {
        fn launch(ref self: ContractState, params: LaunchParams) -> ContractAddress {
            // 1. Validate.
            let name_len = params.name.len();
            assert(name_len >= 1 && name_len <= NAME_MAX_BYTES, Errors::NAME_LENGTH);
            let symbol_len = params.symbol.len();
            assert(symbol_len >= 1 && symbol_len <= SYMBOL_MAX_BYTES, Errors::SYMBOL_LENGTH);
            let wallet_bps: u128 = params.creator_wallet_bps.into();
            assert(wallet_bps <= BPS_DENOMINATOR, Errors::WALLET_BPS);
            assert(is_guard_option(params.guard_seconds), Errors::GUARD_OPTION);
            // Creator fees are claimed to the payout wallet; a zero wallet could never claim.
            assert(params.payout_wallet.is_non_zero(), Errors::ZERO_PAYOUT);
            let quote = params.quote_token;
            let config = IQuoteRegistryDispatcher { contract_address: self.quote_registry.read() }
                .get_quote(quote);
            assert(config.enabled, Errors::QUOTE_DISABLED);
            // Panics 'TAX_RANGE' or 'TAX_STEP'.
            let fee = tax_bps_to_pool_fee(params.tax_bps);

            let creator = get_caller_address();
            let launcher = get_contract_address();
            let now = get_block_timestamp();
            let core = self.ekubo_core.read();
            let positions = self.ekubo_positions.read();
            let router = self.ekubo_router.read();

            // 2. Deploy the token. It mints the whole supply to this contract.
            let guard_end = if params.guard_seconds == 0 {
                0
            } else {
                now + params.guard_seconds
            };
            // Every address that holds meme in transit: Ekubo Core, Positions and Router,
            // this contract, and the two Starkets routers. Also the fee wallets, as the
            // FeeRouter holds them now, which receive meme on every TradeRouter sell: capped,
            // a donation filling either one to the wallet cap would block those sells until
            // the window closed.
            let fee_router = self.fee_router.read();
            let fees = IFeeRouterDispatcher { contract_address: fee_router };
            let exempt = array![
                core, positions, router, launcher, self.trade_router.read(), fee_router,
                fees.treasury(), fees.growth(),
            ];
            let mut calldata = array![];
            params.name.serialize(ref calldata);
            params.symbol.serialize(ref calldata);
            params.metadata_uri.serialize(ref calldata);
            launcher.serialize(ref calldata);
            self.trade_router.read().serialize(ref calldata);
            guard_end.serialize(ref calldata);
            exempt.span().serialize(ref calldata);
            let (token, _) = deploy_syscall(
                self.token_class_hash.read(),
                pedersen(creator.into(), params.salt),
                calldata.span(),
                false,
            )
                .unwrap_syscall();

            // 3. Open the pool at the registry price. Ekubo orders tokens by address value.
            let meme_is_token0 = address_below(token, quote);
            let (token0, token1) = if meme_is_token0 {
                (token, quote)
            } else {
                (quote, token)
            };
            let pool_key = PoolKey {
                token0, token1, fee, tick_spacing: TICK_SPACING, extension: Zero::zero(),
            };
            let (initial_tick, bounds) = ticks::launch_geometry(config.start_tick, meme_is_token0);
            let core_dispatcher = ICoreDispatcher { contract_address: core };
            // Pool initialisation is permissionless and the token address is predictable, so
            // the pool may already be open. It must then sit at the launch tick.
            let _ = core_dispatcher.maybe_initialize_pool(pool_key, initial_tick);
            let price = core_dispatcher.get_pool_price(pool_key);
            assert(ticks::eq(price.tick, initial_tick), Errors::POOL_PRICE_MISMATCH);

            // 4. Deposit the whole supply single-sided. Positions mints the NFT to this
            // contract and clears unused tokens back to it.
            let meme = IERC20Dispatcher { contract_address: token };
            assert(meme.transfer(positions, TOTAL_SUPPLY), Errors::TRANSFER_FAILED);
            // The quote cleared back is only what Positions held before this call (the
            // position takes none); it stays in this contract.
            let (position_id, _, cleared0, cleared1) = IPositionsDispatcher {
                contract_address: positions,
            }
                .mint_and_deposit_and_clear_both(pool_key, bounds, 0);
            let meme_returned = if meme_is_token0 {
                cleared0
            } else {
                cleared1
            };
            // Only rounding dust may come back. A price inside the launch tick, not on its
            // boundary, would leave most of the supply undeposited.
            assert(meme_returned <= LAUNCH_MAX_RETURNED, Errors::POOL_PRICE_MISMATCH);
            if meme_returned > 0 {
                ILaunchTokenDispatcher { contract_address: token }.burn(meme_returned);
            }

            // 5. Dev buy: the caller's quote goes to the Ekubo Router, which swaps it in the
            // new pool. The meme is cleared to this contract first, so the transfer to the
            // caller comes from the launcher and the launch guard does not cap it.
            let mut dev_buy_out = 0;
            if params.dev_buy_quote_amount > 0 {
                let amount = params.dev_buy_quote_amount;
                assert(
                    IERC20Dispatcher { contract_address: quote }
                        .transfer_from(creator, router, amount.into()),
                    Errors::TRANSFER_FAILED,
                );
                // Ekubo prices token1 in token0. Buying token0 raises the price, buying
                // token1 lowers it; the limit is the extreme in that direction.
                let sqrt_ratio_limit = if meme_is_token0 {
                    MAX_SQRT_RATIO
                } else {
                    MIN_SQRT_RATIO
                };
                IRouterDispatcher { contract_address: router }
                    .multihop_swap(
                        array![RouteNode { pool_key, sqrt_ratio_limit, skip_ahead: 0 }],
                        TokenAmount { token: quote, amount: i129 { mag: amount, sign: false } },
                    );
                let clear = IClearDispatcher { contract_address: router };
                // Panics 'CLEAR_AT_LEAST_MINIMUM' below the caller's minimum.
                dev_buy_out = clear
                    .clear_minimum_to_recipient(token, params.dev_buy_min_out.into(), launcher);
                // Unspent quote goes back to the caller.
                clear.clear_minimum_to_recipient(quote, 0, creator);
                assert(dev_buy_out <= DEV_BUY_MAX_OUT, Errors::DEV_BUY_CAP);
                assert(meme.transfer(creator, dev_buy_out), Errors::TRANSFER_FAILED);
            }

            // 6. Record.
            self
                .infos
                .write(
                    token,
                    LaunchInfo {
                        creator,
                        payout_wallet: params.payout_wallet,
                        quote_token: quote,
                        pool_key,
                        bounds,
                        position_id,
                        meme_is_token0,
                        initial_tick,
                        tax_bps: params.tax_bps,
                        creator_wallet_bps: params.creator_wallet_bps,
                        launched_at: now,
                        graduated: false,
                        grad_first_seen: 0,
                        via_agent: params.via_agent,
                    },
                );
            self.launched.write(token, true);
            self
                .emit(
                    TokenLaunched {
                        token,
                        creator,
                        quote_token: quote,
                        tax_bps: params.tax_bps,
                        creator_wallet_bps: params.creator_wallet_bps,
                        guard_seconds: params.guard_seconds,
                        position_id,
                        initial_tick,
                        meme_is_token0,
                        dev_buy_out,
                        via_agent: params.via_agent,
                    },
                );
            token
        }

        fn info(self: @ContractState, token: ContractAddress) -> LaunchInfo {
            assert(self.launched.read(token), Errors::UNKNOWN_TOKEN);
            self.infos.read(token)
        }

        fn collect(ref self: ContractState, token: ContractAddress) -> FeeSplit {
            let info = self.info(token);

            // Ekubo pays the fees to the caller, this contract. Only the amounts it reports
            // are paid on: quote cleared back at launch also sits here and is never spent.
            let (amount0, amount1) = IPositionsDispatcher {
                contract_address: self.ekubo_positions.read(),
            }
                .collect_fees(info.position_id, info.pool_key, info.bounds);
            let (meme_amount, quote_amount) = if info.meme_is_token0 {
                (amount0, amount1)
            } else {
                (amount1, amount0)
            };
            let split = split_collected(
                meme_amount.into(), quote_amount.into(), info.creator_wallet_bps,
            );

            // The creator parts stay here until `claim`. Pushed to the payout wallet, a wallet
            // the quote token refuses (a stablecoin blocklist) would stop every collect of
            // this launch, and with it the burn, the buyback and the protocol share.
            self.credit(token, token, split.creator_meme);
            self.credit(token, info.quote_token, split.creator_quote);
            let quote = IERC20Dispatcher { contract_address: info.quote_token };
            if split.burn_meme > 0 {
                ILaunchTokenDispatcher { contract_address: token }.burn(split.burn_meme);
            }
            // The FeeRouter credits only what `notify` reports, so the transfer comes first.
            let to_router = split.creator_buyback_quote + split.protocol_quote;
            if to_router > 0 {
                let fee_router = self.fee_router.read();
                assert(quote.transfer(fee_router, to_router), Errors::TRANSFER_FAILED);
                IFeeRouterDispatcher { contract_address: fee_router }
                    .notify(
                        token, info.quote_token, split.creator_buyback_quote, split.protocol_quote,
                    );
            }

            self.emit(FeesCollected { token, split });
            split
        }

        fn claim(ref self: ContractState, token: ContractAddress) {
            let info = self.info(token);
            let quote_key = (token, info.quote_token);
            let meme_key = (token, token);
            let quote_amount = self.claimable.read(quote_key);
            let meme_amount = self.claimable.read(meme_key);
            if quote_amount == 0 && meme_amount == 0 {
                return;
            }

            // Zeroed before any transfer.
            self.claimable.write(quote_key, 0);
            self.claimable.write(meme_key, 0);
            // Sent from this contract, so the launch guard never caps the meme.
            if meme_amount > 0 {
                assert(
                    IERC20Dispatcher { contract_address: token }
                        .transfer(info.payout_wallet, meme_amount),
                    Errors::TRANSFER_FAILED,
                );
            }
            if quote_amount > 0 {
                assert(
                    IERC20Dispatcher { contract_address: info.quote_token }
                        .transfer(info.payout_wallet, quote_amount),
                    Errors::TRANSFER_FAILED,
                );
            }
            self
                .emit(
                    Claimed {
                        token,
                        payout_wallet: info.payout_wallet,
                        quote: quote_amount,
                        meme: meme_amount,
                    },
                );
        }

        fn claimable(self: @ContractState, token: ContractAddress) -> (u256, u256) {
            let info = self.info(token);
            (self.claimable.read((token, info.quote_token)), self.claimable.read((token, token)))
        }

        fn poke_graduation(ref self: ContractState, token: ContractAddress) -> bool {
            let mut info = self.info(token);
            if info.graduated {
                return true;
            }
            let tick = ICoreDispatcher { contract_address: self.ekubo_core.read() }
                .get_pool_price(info.pool_key)
                .tick;
            if !ticks::graduated_tick_reached(tick, info.initial_tick, info.meme_is_token0) {
                // A dip restarts the confirmation; storage is written only if a timer ran.
                if info.grad_first_seen != 0 {
                    info.grad_first_seen = 0;
                    self.infos.write(token, info);
                    self.emit(GradReset { token });
                }
                return false;
            }
            let now = get_block_timestamp();
            if info.grad_first_seen == 0 {
                info.grad_first_seen = now;
                self.infos.write(token, info);
                self.emit(GradArmed { token, at: now });
                return false;
            }
            if now - info.grad_first_seen < GRAD_CONFIRM_SECONDS {
                return false;
            }
            info.graduated = true;
            self.infos.write(token, info);
            self.emit(Graduated { token, at: now });
            true
        }
    }

    #[generate_trait]
    impl InternalImpl of InternalTrait {
        /// Adds `amount` of `asset` to what the payout wallet of `token` can claim.
        fn credit(
            ref self: ContractState, token: ContractAddress, asset: ContractAddress, amount: u256,
        ) {
            if amount > 0 {
                let key = (token, asset);
                self.claimable.write(key, self.claimable.read(key) + amount);
            }
        }
    }

    /// `a < b` as unsigned address values, the order Ekubo requires of token0 and token1.
    fn address_below(a: ContractAddress, b: ContractAddress) -> bool {
        let a: felt252 = a.into();
        let b: felt252 = b.into();
        let a: u256 = a.into();
        a < b.into()
    }
}
