//! TradeRouter. The instant-trading entry point, and the only contract a trading session key
//! may call.
//!
//! - Every launch token grants this contract an unlimited, irrevocable allowance over every
//!   holder's balance. So `swap` pulls tokens only from its own caller: the one
//!   `transfer_from` in this contract has `from == get_caller_address()`.
//! - There is no recipient parameter. The output and any unspent input of the caller's own
//!   swap go to the caller and nowhere else.
//! - The Ekubo Router's clear sweeps its whole balance of a token, including tokens someone
//!   else left there. So both tokens are cleared to this contract, the caller is paid only
//!   the change in the Router's balance over the swap, and the stray part goes to the
//!   treasury. This contract and the treasury are guard-exempt on every launch token.
//! - The fee, `INSTANT_FEE_BPS` of the input, is paid in the input token to the treasury and
//!   growth wallets of the FeeRouter, read on every swap, so a rotation there applies here.
//! - Tokens rest here only within one call. There is no owner, setter, sweep or upgrade
//!   path, and no Ekubo lock callback.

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
    use crate::interfaces::{IFeeRouterDispatcher, IFeeRouterDispatcherTrait, ITradeRouter};
    use crate::math::fees::instant_fee;
    use crate::route::assert_route;

    pub mod Errors {
        pub const ZERO_ADDRESS: felt252 = 'ZERO_ADDRESS';
        pub const ZERO_AMOUNT: felt252 = 'ZERO_AMOUNT';
        pub const TRANSFER_FAILED: felt252 = 'TRANSFER_FAILED';
    }

    #[storage]
    struct Storage {
        // Fixed at deployment. The fee wallets are read from the FeeRouter.
        fee_router: ContractAddress,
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
        ref self: ContractState, fee_router: ContractAddress, ekubo_router: ContractAddress,
    ) {
        for address in array![fee_router, ekubo_router] {
            assert(address.is_non_zero(), Errors::ZERO_ADDRESS);
        }
        self.fee_router.write(fee_router);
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
            let this = get_contract_address();
            let token = IERC20Dispatcher { contract_address: token_in };
            let out_token = IERC20Dispatcher { contract_address: token_out };

            assert(token.transfer_from(caller, this, amount), Errors::TRANSFER_FAILED);

            // On a launch-token sell inside the guard window, this contract and both fee
            // wallets are guard-exempt recipients: the Launcher adds the wallets to every
            // token's exempt list. Were a wallet capped, anyone could fill it to the cap with a
            // donation and make the meme fee of every later sell revert until the window closed.
            let fees = IFeeRouterDispatcher { contract_address: self.fee_router.read() };
            let treasury = fees.treasury();
            let growth = fees.growth();
            let (treasury_fee, growth_fee, net_in) = instant_fee(amount);
            if treasury_fee > 0 {
                assert(token.transfer(treasury, treasury_fee), Errors::TRANSFER_FAILED);
            }
            if growth_fee > 0 {
                assert(token.transfer(growth, growth_fee), Errors::TRANSFER_FAILED);
            }

            // Whatever the Ekubo Router already holds is not the caller's. It is read before
            // the input arrives, so only the change over this swap is paid out.
            let stray_in = token.balance_of(router);
            let stray_out = out_token.balance_of(router);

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

            // Each clear sweeps the Router's whole balance of that token, stray part
            // included, to this contract. The minimum on the output is the stray part plus
            // `min_out`, so Ekubo panics `'CLEAR_AT_LEAST_MINIMUM'` exactly when the caller's
            // own output is below `min_out`.
            //
            // Swaps sent to the Ekubo Router directly stay exposed to stray balances: their
            // clear to a capped wallet can trip the launch guard. Anyone can lift that by
            // clearing the Router's meme to a guard-exempt address.
            let clear = IClearDispatcher { contract_address: router };
            let cleared_out = clear
                .clear_minimum_to_recipient(token_out, stray_out + min_out.into(), this);
            let cleared_in = clear.clear_minimum_to_recipient(token_in, 0, this);
            let amount_out = cleared_out - stray_out;
            let refund = cleared_in - stray_in;

            if amount_out > 0 {
                assert(out_token.transfer(caller, amount_out), Errors::TRANSFER_FAILED);
            }
            if refund > 0 {
                assert(token.transfer(caller, refund), Errors::TRANSFER_FAILED);
            }
            // The stray part goes to the guard-exempt treasury, never to the caller.
            if stray_out > 0 {
                assert(out_token.transfer(treasury, stray_out), Errors::TRANSFER_FAILED);
            }
            if stray_in > 0 {
                assert(token.transfer(treasury, stray_in), Errors::TRANSFER_FAILED);
            }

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
            IFeeRouterDispatcher { contract_address: self.fee_router.read() }.treasury()
        }

        fn growth(self: @ContractState) -> ContractAddress {
            IFeeRouterDispatcher { contract_address: self.fee_router.read() }.growth()
        }
    }
}
