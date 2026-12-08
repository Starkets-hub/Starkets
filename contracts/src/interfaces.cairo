//! External interfaces of the Starkets contracts.

use starknet::ContractAddress;
use crate::ekubo::{Bounds, PoolKey, RouteNode, i129};
use crate::math::fees::FeeSplit;

/// Launch token surface beyond standard ERC20 and ERC20 metadata.
#[starknet::interface]
pub trait ILaunchToken<TContractState> {
    /// Burns `amount` tokens from the caller's balance and reduces the total supply.
    fn burn(ref self: TContractState, amount: u256);
    fn metadata_uri(self: @TContractState) -> ByteArray;
    /// Unix timestamp at which the launch guard ends. 0 means the guard was never active.
    fn guard_end(self: @TContractState) -> u64;
    /// Address that received the full supply at deployment.
    fn launcher(self: @TContractState) -> ContractAddress;
    /// Address granted the built-in unlimited allowance over every holder's balance.
    fn trade_router(self: @TContractState) -> ContractAddress;
    /// Whether `account` is on the exempt list fixed at deployment, so the launch guard never
    /// caps it as a recipient. Transfers sent by the launcher are uncapped as well, whatever
    /// this returns.
    fn is_exempt(self: @TContractState, account: ContractAddress) -> bool;
}

/// Launch parameters of one quote token.
#[derive(Copy, Drop, Serde, starknet::Store, PartialEq, Debug)]
pub struct QuoteConfig {
    /// Tick of (quote raw / meme raw) at the target opening FDV, with the meme token as
    /// token0.
    pub start_tick: i129,
    pub is_stock: bool,
    /// Launches against a disabled quote are rejected.
    pub enabled: bool,
}

/// Registry of quote tokens a launch may be paired with.
#[starknet::interface]
pub trait IQuoteRegistry<TContractState> {
    /// Config of `token`. An unknown token returns the zero config, with `enabled == false`.
    fn get_quote(self: @TContractState, token: ContractAddress) -> QuoteConfig;
    /// Owner only. Queues `config` for `token` with eta `now + QUOTE_TIMELOCK_SECONDS`.
    /// Overwrites any pending entry for the token and restarts its eta.
    fn propose(ref self: TContractState, token: ContractAddress, config: QuoteConfig);
    /// Applies the pending config of `token` once the eta has passed. Callable by anyone.
    fn execute(ref self: TContractState, token: ContractAddress);
    /// Owner only. Drops the pending config of `token`.
    fn cancel(ref self: TContractState, token: ContractAddress);
    /// Owner only. Emergency switch: flips `enabled` immediately, without the timelock.
    /// Only valid for a token that already has a live config. Drops any pending config of
    /// the token, which could otherwise undo the switch.
    fn set_enabled(ref self: TContractState, token: ContractAddress, enabled: bool);
    /// Pending config and its eta. Nothing pending returns the zero config and eta 0.
    fn pending(self: @TContractState, token: ContractAddress) -> (QuoteConfig, u64);
}

/// Arguments of `ILauncher::launch`.
#[derive(Drop, Serde)]
pub struct LaunchParams {
    /// 1 to `NAME_MAX_BYTES` bytes.
    pub name: ByteArray,
    /// 1 to `SYMBOL_MAX_BYTES` bytes.
    pub symbol: ByteArray,
    pub metadata_uri: ByteArray,
    /// Must be enabled in the quote registry.
    pub quote_token: ContractAddress,
    /// Pool fee in basis points, fixed for the life of the pool.
    pub tax_bps: u16,
    /// Share of the creator side of fees paid to `payout_wallet`; the rest buys back and burns.
    pub creator_wallet_bps: u16,
    pub payout_wallet: ContractAddress,
    /// One of the guard options in `constants`; 0 disables the launch guard.
    pub guard_seconds: u64,
    /// Quote the caller spends on the dev buy; 0 skips it. Pulled with `transfer_from`.
    pub dev_buy_quote_amount: u128,
    /// Least meme the dev buy must return.
    pub dev_buy_min_out: u128,
    /// Combined with the caller address into the token's deploy salt.
    pub salt: felt252,
    /// Set by agent front ends; recorded only.
    pub via_agent: bool,
}

/// Launch record of one token, frozen at launch except for the graduation fields.
#[derive(Copy, Drop, Serde, starknet::Store)]
pub struct LaunchInfo {
    pub creator: ContractAddress,
    pub payout_wallet: ContractAddress,
    pub quote_token: ContractAddress,
    pub pool_key: PoolKey,
    pub bounds: Bounds,
    /// Ekubo position NFT id. The launcher holds the NFT for good.
    pub position_id: u64,
    pub meme_is_token0: bool,
    pub initial_tick: i129,
    pub tax_bps: u16,
    pub creator_wallet_bps: u16,
    pub launched_at: u64,
    pub graduated: bool,
    pub grad_first_seen: u64,
    pub via_agent: bool,
}

/// Deploys launch tokens and holds their liquidity positions.
#[starknet::interface]
pub trait ILauncher<TContractState> {
    /// Deploys a token, locks its whole supply in a single-sided Ekubo position and runs the
    /// optional dev buy. Returns the token address.
    fn launch(ref self: TContractState, params: LaunchParams) -> ContractAddress;
    /// Launch record of `token`. Panics with `'UNKNOWN_TOKEN'` for a token this launcher did
    /// not deploy.
    fn info(self: @TContractState, token: ContractAddress) -> LaunchInfo;
    /// Callable by anyone. Collects the trading fees of `token`'s position and splits them
    /// by the creator wallet share frozen at launch: the creator parts are credited to the
    /// payout wallet's claimable balance (never transferred here), the rest of the meme
    /// burns, and the buyback and protocol quote go to the FeeRouter. Returns the split; all
    /// zero when no fees have accrued. Panics with `'UNKNOWN_TOKEN'` for a token this
    /// launcher did not deploy.
    fn collect(ref self: TContractState, token: ContractAddress) -> FeeSplit;
    /// Callable by anyone. Pays the whole claimable quote and meme of `token` to its payout
    /// wallet, the only possible recipient, and zeroes both balances first. Does nothing
    /// when both are zero. A payout wallet the quote token refuses blocks only this call,
    /// never `collect`. Panics with `'UNKNOWN_TOKEN'` for a token this launcher did not
    /// deploy.
    fn claim(ref self: TContractState, token: ContractAddress);
    /// Creator fees of `token` collected and not yet claimed, as (quote, meme). Panics with
    /// `'UNKNOWN_TOKEN'` for a token this launcher did not deploy.
    fn claimable(self: @TContractState, token: ContractAddress) -> (u256, u256);
    /// Callable by anyone. Advances the graduation check of `token` and returns whether it
    /// has graduated. The check passes when the pool tick sits `GRAD_TICK_DELTA` ticks
    /// beyond the launch tick in the meme-raising direction (a 17x price). The first poke
    /// that sees it records the time; a later poke at least `GRAD_CONFIRM_SECONDS` after
    /// that, with the tick still beyond the threshold, sets the permanent `graduated` flag.
    /// A poke below the threshold clears a recorded time. Graduation is a milestone only:
    /// it moves no funds and changes no pool or position. Panics with `'UNKNOWN_TOKEN'` for
    /// a token this launcher did not deploy.
    fn poke_graduation(ref self: TContractState, token: ContractAddress) -> bool;
}

/// Receives the protocol and creator-buyback shares of trading fees and turns them into
/// USDC paid to treasury and growth, and into burns of creator tokens and the platform
/// token. Funds are tracked by pending counters only; tokens sent to the contract any other
/// way are never spent. No function sends a token to an address chosen by its caller.
#[starknet::interface]
pub trait IFeeRouter<TContractState> {
    /// Owner only, once (`'ALREADY_SET'`). The only address allowed to call `notify`.
    fn set_launcher(ref self: TContractState, launcher: ContractAddress);
    /// Owner only, once (`'ALREADY_SET'`). Protocol fees of this token's own pools buy it
    /// back, and so does the buyback share of every USDC split. The token must be a launch
    /// of the launcher, so the launcher must be set first (`'NO_LAUNCHER'`, then the
    /// Launcher's `'UNKNOWN_TOKEN'`).
    fn set_platform_token(ref self: TContractState, token: ContractAddress);
    /// Owner only. Replaces the address allowed to run the swap functions.
    fn set_keeper(ref self: TContractState, keeper: ContractAddress);
    /// Owner only. Replaces the wallets `split_usdc` pays and the TradeRouter charges its fee
    /// to. Both must be non-zero (`'ZERO_ADDRESS'`). Tokens launched from then on exempt the
    /// new wallets from the launch guard; earlier tokens keep the wallets they launched with.
    fn set_fee_wallets(
        ref self: TContractState, treasury: ContractAddress, growth: ContractAddress,
    );
    /// Launcher only (`'ONLY_LAUNCHER'`). Credits fees the Launcher has already transferred
    /// to this contract: `creator_buyback_quote` to the creator buyback of `meme`, and
    /// `protocol_quote` to the platform buyback (on the platform token's own pools), to the
    /// unsplit USDC (USDC pools) or to the pending protocol share of `quote`.
    fn notify(
        ref self: TContractState,
        meme: ContractAddress,
        quote: ContractAddress,
        creator_buyback_quote: u256,
        protocol_quote: u256,
    );
    /// Callable by anyone. Splits all unsplit USDC with the stage in force at the start of
    /// the call: pays treasury and growth, and adds the buyback part to the platform
    /// buyback of USDC. Advances to stage 2, for good, once the cumulative treasury inflow
    /// reaches the threshold. Does nothing when there is nothing to split.
    fn split_usdc(ref self: TContractState);
    /// Keeper only. Swaps the whole pending protocol share of `quote` to USDC along `route`
    /// and adds the output to the unsplit USDC. Unspent input stays pending.
    fn convert_protocol(
        ref self: TContractState,
        quote: ContractAddress,
        route: Array<RouteNode>,
        min_usdc_out: u256,
    );
    /// Keeper only. Swaps the whole pending creator buyback of (`meme`, `quote`) to `meme`
    /// along `route` and burns the output. Unspent input stays pending.
    fn execute_creator_buyback(
        ref self: TContractState,
        meme: ContractAddress,
        quote: ContractAddress,
        route: Array<RouteNode>,
        min_out: u256,
    );
    /// Keeper only. Swaps the whole pending platform buyback of `token_in` to the platform
    /// token along `route` and burns the output. Unspent input stays pending.
    fn execute_platform_buyback(
        ref self: TContractState, token_in: ContractAddress, route: Array<RouteNode>, min_out: u256,
    );
    /// 1 until the treasury inflow threshold is reached, then 2.
    fn stage(self: @TContractState) -> u8;
    /// USDC paid to treasury by `split_usdc` so far.
    fn treasury_inflow_usdc(self: @TContractState) -> u256;
    /// USDC waiting for `split_usdc`.
    fn unsplit_usdc(self: @TContractState) -> u256;
    fn pending_protocol(self: @TContractState, quote: ContractAddress) -> u256;
    fn pending_creator_buyback(
        self: @TContractState, meme: ContractAddress, quote: ContractAddress,
    ) -> u256;
    fn pending_platform_buyback(self: @TContractState, token: ContractAddress) -> u256;
    /// Zero until set.
    fn launcher(self: @TContractState) -> ContractAddress;
    /// Zero until set.
    fn platform_token(self: @TContractState) -> ContractAddress;
    fn keeper(self: @TContractState) -> ContractAddress;
    /// Receives the treasury part of USDC splits and of the TradeRouter fee.
    fn treasury(self: @TContractState) -> ContractAddress;
    /// Receives the growth part of USDC splits and of the TradeRouter fee.
    fn growth(self: @TContractState) -> ContractAddress;
}

/// Instant-trading entry point, and the only contract a trading session key may call. Swaps
/// through the Ekubo Router for a flat `INSTANT_FEE_BPS` fee taken in the input token and
/// split between the FeeRouter's treasury and growth wallets, read on every swap. Tokens
/// are pulled only from the caller, and the output and any unspent input go only to the caller.
#[starknet::interface]
pub trait ITradeRouter<TContractState> {
    /// Pulls `amount_in` of `token_in` from the caller, pays the fee, swaps the rest along
    /// `route` and sends the `token_out` it receives, at least `min_out`, to the caller
    /// (Ekubo panics `'CLEAR_AT_LEAST_MINIMUM'` otherwise). Input the route leaves unspent
    /// goes back to the caller; the fee is charged on the full `amount_in`. Returns the
    /// amount of `token_out` sent.
    ///
    /// Only the swap's own output and unspent input reach the caller. Tokens the Ekubo
    /// Router held before the call are swept to the treasury.
    ///
    /// Needs an allowance on `token_in`, except for Starkets launch tokens, which grant this
    /// contract a built-in one. `route` must chain `token_in` to `token_out` hop by hop
    /// (`'BAD_ROUTE'`), and `amount_in` must be non-zero (`'ZERO_AMOUNT'`).
    fn swap(
        ref self: TContractState,
        route: Array<RouteNode>,
        token_in: ContractAddress,
        amount_in: u128,
        token_out: ContractAddress,
        min_out: u128,
    ) -> u256;
    /// Receives the treasury part of the fee: the FeeRouter's `treasury()`.
    fn treasury(self: @TContractState) -> ContractAddress;
    /// Receives the growth part of the fee: the FeeRouter's `growth()`.
    fn growth(self: @TContractState) -> ContractAddress;
}
