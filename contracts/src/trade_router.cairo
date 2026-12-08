//! TradeRouter. The instant-trading entry point, and the only contract a trading session key
//! may call.
//!
//! - Every launch token grants this contract an unlimited, irrevocable allowance over every
//!   holder's balance. So `swap` pulls tokens only from its own caller: the one
//!   `transfer_from` in this contract has `from == get_caller_address()`.
//! - There is no recipient parameter. The output and any unspent input are cleared from the
//!   Ekubo Router straight to the caller.
//! - The fee, `INSTANT_FEE_BPS` of the input, is paid in the input token to the treasury and
//!   growth addresses fixed at deployment.
//! - Tokens rest here only between the pull and the transfer to the Ekubo Router within one
//!   call. There is no owner, setter, sweep or upgrade path, and no Ekubo lock callback.

#[starknet::contract]
pub mod TradeRouter {
    use core::num::traits::Zero;
    use openzeppelin::interfaces::token::erc20::{IERC20Dispatcher, IERC20DispatcherTrait};
    use starknet::storage::{StoragePointerReadAccess, StoragePointerWriteAccess};
    use starknet::{ContractAddress, get_caller_address, get_contract_address};
    use crate::ekubo::{
        IClearDispatcher, IClearDispatcherTrait, IRouterDispatcher, IRouterDispatcherTrait,
        RouteNode, TokenAmount, i129,
    };
    use crate::interfaces::ITradeRouter;
    use crate::math::fees::instant_fee;
    use crate::route::assert_route;

    pub mod Errors {
        pub const ZERO_ADDRESS: felt252 = 'ZERO_ADDRESS';
        pub const ZERO_AMOUNT: felt252 = 'ZERO_AMOUNT';
        pub const TRANSFER_FAILED: felt252 = 'TRANSFER_FAILED';
    }

    #[storage]
    struct Storage {
        // Fixed at deployment.
        treasury: ContractAddress,
        growth: ContractAddress,
        ekubo_router: ContractAddress,
    }

    #[event]
    #[derive(Drop, starknet::Event)]
    pub enum Event {
        Swapped: Swapped,
    }

    /// `amount_in` is the full input pulled from the trader, fee included. `fee` is the
    /// treasury and growth parts together, in `token_in`.
    #[derive(Drop, starknet::Event)]
    pub struct Swapped {
        #[key]
        pub trader: ContractAddress,
        #[key]
        pub token_in: ContractAddress,
        pub amount_in: u256,
        #[key]
        pub token_out: ContractAddress,
        pub amount_out: u256,
        pub fee: u256,
    }

    #[constructor]
    fn constructor(
        ref self: ContractState,
        treasury: ContractAddress,
        growth: ContractAddress,
        ekubo_router: ContractAddress,
    ) {
        for address in array![treasury, growth, ekubo_router] {
            assert(address.is_non_zero(), Errors::ZERO_ADDRESS);
        }
        self.treasury.write(treasury);
        self.growth.write(growth);
        self.ekubo_router.write(ekubo_router);
    }

    #[abi(embed_v0)]
    impl TradeRouterImpl of ITradeRouter<ContractState> {
        fn swap(
            ref self: ContractState,
            route: Array<RouteNode>,
            token_in: ContractAddress,
            amount_in: u128,
            token_out: ContractAddress,
            min_out: u128,
        ) -> u256 {
            // The only source of tokens and the only destination of the output.
            let caller = get_caller_address();
            assert(amount_in > 0, Errors::ZERO_AMOUNT);
            assert_route(route.span(), token_in, token_out);
            let amount: u256 = amount_in.into();
            let router = self.ekubo_router.read();
            let token = IERC20Dispatcher { contract_address: token_in };

            assert(
                token.transfer_from(caller, get_contract_address(), amount),
                Errors::TRANSFER_FAILED,
            );

            // On a launch-token sell inside the guard window, this contract and both fee
            // wallets are guard-exempt recipients: the Launcher adds the wallets to every
            // token's exempt list. Were a wallet capped, anyone could fill it to the cap with a
            // donation and make the meme fee of every later sell revert until the window closed.
            let (treasury_fee, growth_fee, net_in) = instant_fee(amount);
            if treasury_fee > 0 {
                assert(token.transfer(self.treasury.read(), treasury_fee), Errors::TRANSFER_FAILED);
            }
            if growth_fee > 0 {
                assert(token.transfer(self.growth.read(), growth_fee), Errors::TRANSFER_FAILED);
            }

            // `net_in <= amount_in`, so it fits in a u128.
            assert(token.transfer(router, net_in), Errors::TRANSFER_FAILED);
            IRouterDispatcher { contract_address: router }
                .multihop_swap(
                    route,
                    TokenAmount {
                        token: token_in,
                        amount: i129 { mag: net_in.try_into().unwrap(), sign: false },
                    },
                );

            // Each clear sweeps the Router's whole balance of that token to the caller, so
            // `amount_out` can include tokens someone else left in the Router. Ekubo panics
            // `'CLEAR_AT_LEAST_MINIMUM'` below `min_out`.
            let clear = IClearDispatcher { contract_address: router };
            let amount_out = clear.clear_minimum_to_recipient(token_out, min_out.into(), caller);
            clear.clear_minimum_to_recipient(token_in, 0, caller);

            self
                .emit(
                    Swapped {
                        trader: caller,
                        token_in,
                        amount_in: amount,
                        token_out,
                        amount_out,
                        fee: treasury_fee + growth_fee,
                    },
                );
            amount_out
        }

        fn treasury(self: @ContractState) -> ContractAddress {
            self.treasury.read()
        }

        fn growth(self: @ContractState) -> ContractAddress {
            self.growth.read()
        }
    }
}
