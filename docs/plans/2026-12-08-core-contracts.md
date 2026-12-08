# Core Contracts Implementation Plan

**Goal:** Ship the Starkets on-chain core: a one-transaction launch of a fixed-supply token into a permanently locked, single-sided Ekubo position, priced in STRK, USDC, ETH or a stock token, with frozen fee splits, buyback & burn, graduation and a fee-charging trade router.

**Architecture:** Five Cairo contracts in one Scarb package. `Launcher` is immutable: it deploys `LaunchToken`, initialises the Ekubo pool, deposits 100% of supply single-sided, owns every position NFT forever (no withdraw path exists), runs the dev buy and splits collected fees. `QuoteRegistry` (owner + 72h timelock) holds per-quote start prices. `FeeRouter` receives protocol and creator-buyback balances and turns them into burns, treasury and growth. `TradeRouter` swaps through the Ekubo Router for a 0.3% fee and is the only contract Instant Trading session keys may call. Integration tests fork Starknet mainnet and hit the real Ekubo contracts.

**Tech Stack:** Cairo (edition `2024_07`), Scarb 2.22.0, Starknet Foundry 0.65.0 (snforge, sncast), OpenZeppelin Contracts for Cairo 4.0.1, Ekubo (mainnet), Python 3 for test-vector generation.

**Spec:** `docs/specs/2026-12-07-starknet-stock-launchpad-design.md` (§5.2–§5.6, §5.10, §5.11 TradeRouter, §6.1, §6.3)

## Global Constraints

- Same git rules as Plan 0: brand identity only, micro commits, no other authors or trailers, English only.
- **No contract holding funds is upgradeable.** None of the five contracts has an upgrade path.
- **Launch liquidity is withdrawable by no one, ever.** `Launcher` never calls any Ekubo `withdraw*`, `unsafe_burn`, NFT `transfer*` or `approve` on a position.
- Do not vendor Ekubo source (proprietary licence). `src/ekubo.cairo` declares our own ABI-compatible structs and interface subsets.
- Ekubo Starknet mainnet: Core `0x00000005dd3D2F4429AF886cD1a3b08289DBcEa99A294197E9eB43b0e0325b4b`, Positions `0x02e0af29598b407c8716b17f6d2795eca1b471413fa03fb145a5e33722184067`, Positions NFT `0x07b696af58c967c1b14c9dde0ace001720635a660a8e90c565ea459345318b30`, Router v3.0.13 `0x0199741822c2dc722f6f605204f35e56dbc23bceed54818168c4c49e4fb8737e`.
- Ekubo facts: `PoolKey { token0 < token1, fee: u128 (0.128 fixed point, 1% = 2**128/100), tick_spacing, extension }`; price = 1.000001^tick; `MAX_TICK_MAGNITUDE = 88722883`; usable max bound = `(88722883 / spacing) * spacing`; Positions takes 20% of collected fees.
- Pinned values (`src/constants.cairo`):

| Constant | Value |
|---|---|
| `TOTAL_SUPPLY` | `1_000_000_000 * 10^18` (18 decimals) |
| `WALLET_CAP` | `30_000_000 * 10^18` (3%) |
| `DEV_BUY_MAX_OUT` | `50_000_000 * 10^18` (5%) |
| `TAX_MIN_BPS` / `TAX_MAX_BPS` / `TAX_STEP_BPS` | `30` / `500` / `10` |
| `TICK_SPACING` | `1000` |
| `GUARD_OPTIONS_SECONDS` | `0, 300, 600, 1800` |
| `CREATOR_SIDE_BPS` | `5000` of post-Ekubo fees |
| `STAGE1_BPS` (buyback, treasury, growth) | `4000, 3500, 2500` |
| `STAGE2_BPS` | `6000, 2000, 2000` |
| `INSTANT_FEE_BPS` | `30`, split `5000/5000` treasury/growth |
| `GRAD_TICK_DELTA` | `2833215` (= ceil(ln 17 / ln 1.000001)) |
| `GRAD_CONFIRM_SECONDS` | `600` |
| `QUOTE_TIMELOCK_SECONDS` | `259200` (72h) |
| `NAME_MAX_BYTES` / `SYMBOL_MAX_BYTES` | `32` / `10` |

- Rounding always favours burn and protocol, never the creator or the caller. Every split's parts must sum exactly to its input.

## Review Focus

1. **Meme address sorts above the quote address.** Then the meme is `token1`, the position must sit *below* the price, and "price up" means "tick down". Both orientations must launch single-sided, trade, collect and graduate. Task 5 and Task 8 force both orientations with chosen salts.
2. **A session key tries to send trade output elsewhere.** `TradeRouter` has no recipient parameter: output and leftovers always go to the caller, and it pulls only from the caller. Task 9 tests a call where `caller ≠ token owner` that must revert.
3. **Launch guard edge cases.** Sells during the window must work (recipient is Ekubo Core, exempt). Transfers after the window are unrestricted. Guard `0` means no cap. The dev buy above 3% is allowed. A plain wallet-to-wallet transfer that pushes a wallet over 3% inside the window reverts. Task 3 and Task 5 cover each case.
4. **Collect with zero or dust fees.** `collect` on a token with no trades must succeed and move nothing. Fuzzed splits must sum exactly, with no stuck dust. Task 2 (fuzz) and Task 7 cover this.
5. **Keeper abuse.** Keeper-only swap functions can only swap into a burn or into USDC held by `FeeRouter`, must reject non-keepers, and must enforce `min_out`. No function in `FeeRouter` transfers an arbitrary token to an arbitrary address. Task 6 tests the access control and the fixed destinations.

## File structure

```
contracts/
  Scarb.toml                 package `starkets`, deps, snforge fork config
  src/lib.cairo              module tree
  src/constants.cairo        pinned values above
  src/ekubo.cairo            i129, PoolKey, Bounds, PoolPrice, Delta, RouteNode, TokenAmount,
                             ICore (subset), IPositions (subset), IRouter (subset), IClear
  src/interfaces.cairo       ILaunchToken, IQuoteRegistry, ILauncher, IFeeRouter, ITradeRouter + structs
  src/math/fees.cairo        pure fee math
  src/math/ticks.cairo       pure tick math
  src/token.cairo            LaunchToken
  src/quote_registry.cairo   QuoteRegistry
  src/launcher.cairo         Launcher
  src/fee_router.cairo       FeeRouter
  src/trade_router.cairo     TradeRouter
  tests/fork_utils.cairo     mainnet addresses, fund(), deploy_stack(), buy()/sell() helpers
  tests/test_*.cairo         one file per task
  scripts/deploy_sepolia.sh  sncast declare/deploy + smoke launch
```

---

### Task 1: Package, Ekubo ABI and fork harness

**Files:**
- Create: `contracts/Scarb.toml`, `contracts/src/lib.cairo`, `contracts/src/constants.cairo`, `contracts/src/ekubo.cairo`, `contracts/tests/fork_utils.cairo`, `contracts/tests/test_fork_harness.cairo`

**Interfaces:**
- Produces: `ekubo::{i129, PoolKey, Bounds, PoolPrice, Delta, RouteNode, TokenAmount}` with field order identical to Ekubo's (`i129 { mag: u128, sign: bool }`).
- Produces: dispatchers for `ICore { get_pool_price, maybe_initialize_pool(pool_key, initial_tick: i129) -> Option<u256> }`, `IPositions { get_nft_address, mint_and_deposit_and_clear_both(pool_key, bounds, min_liquidity: u128) -> (u64, u128, u256, u256), collect_fees(id: u64, pool_key, bounds) -> (u128, u128), get_token_info(id, pool_key, bounds) }`, `IRouter { multihop_swap(route: Array<RouteNode>, token_amount: TokenAmount) -> Array<Delta>, quote_multihop_swap }` and `IClear { clear_minimum_to_recipient(token, minimum: u256, recipient) -> u256 }`.
- Produces (tests): `fork_utils::{CORE, POSITIONS, ROUTER, STRK, ETH, USDC, fund(token, to, amount: u256)}`.

- [ ] **Step 1: `Scarb.toml`.** Package `starkets`, edition `2024_07`; deps `starknet = "2.22.0"` and the OpenZeppelin 4.0.1 packages needed (`openzeppelin_token`, `openzeppelin_access`, `openzeppelin_utils`, or the umbrella `openzeppelin` if that resolves cleanly with Scarb 2.22.0); dev-dep `snforge_std = "0.65.0"`; `[[target.starknet-contract]] sierra = true, casm = true`; one `[[tool.snforge.fork]] name = "MAINNET"` with a public Starknet mainnet RPC whose spec version snforge 0.65.0 accepts, pinned to a recent `block_id.number` (record the number in a comment).
- [ ] **Step 2: Pin quote tokens.** STRK `0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d`, ETH `0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7`, and the USDC that holds the deepest Ekubo liquidity today (check native USDC vs bridged USDC.e on Ekubo's token list and record the reason in a comment).
- [ ] **Step 3: Write the failing test `test_fork_reads_ekubo`.**
  ```cairo
  #[test]
  #[fork("MAINNET")]
  fn test_fork_reads_ekubo() {
      let positions = IPositionsDispatcher { contract_address: POSITIONS() };
      assert(positions.get_nft_address() == POSITIONS_NFT(), 'nft address');
  }
  #[test]
  #[fork("MAINNET")]
  fn test_fund_sets_balance() {
      fund(USDC(), USER(), 1_000_000_000);
      assert(IERC20Dispatcher { contract_address: USDC() }.balance_of(USER()) == 1_000_000_000, 'funded');
  }
  ```
- [ ] **Step 4: Run** `snforge test test_fork` in `contracts/`. Expected: FAIL (modules missing).
- [ ] **Step 5: Implement** `ekubo.cairo` and `fork_utils.cairo`. `fund` writes the ERC20 balance map with snforge `store` at `map_entry_address(selector!("ERC20_balances"), [to])` (u256 low/high). If a token uses another storage name, discover it from its class ABI or source and branch per token.
- [ ] **Step 6: Run** `snforge test test_fork`. Expected: 2 passed.
- [ ] **Step 7: Commit:** `git commit -m "chore(contracts): scaffold package, Ekubo ABI and mainnet fork harness"`

### Task 2: Pure fee and tick math

**Files:**
- Create: `contracts/src/math/fees.cairo`, `contracts/src/math/ticks.cairo`, `contracts/tests/test_math.cairo`, `contracts/scripts/start_ticks.py`

**Interfaces:**
- Produces (`fees`):
  - `fn tax_bps_to_pool_fee(tax_bps: u16) -> u128`: asserts the bounds and step (`'TAX_RANGE'`, `'TAX_STEP'`), returns `floor(tax_bps * 2**128 / 10000)`.
  - `#[derive(Copy, Drop, Serde, PartialEq, Debug)] struct FeeSplit { creator_meme: u256, burn_meme: u256, creator_quote: u256, creator_buyback_quote: u256, protocol_quote: u256 }`
  - `fn split_collected(meme: u256, quote: u256, creator_wallet_bps: u16) -> FeeSplit`: `creator_side = floor(x * 5000 / 10000)`; creator wallet = `floor(creator_side * w / 10000)`; meme: the remainder burns; quote: the creator-side remainder goes to `creator_buyback_quote`, the rest to `protocol_quote`.
  - `fn split_protocol_usdc(amount: u256, stage: u8) -> (u256, u256, u256)`: (buyback, treasury, growth) using `STAGE1_BPS`/`STAGE2_BPS`. Treasury and growth are floored; buyback takes the remainder.
  - `fn instant_fee(amount_in: u256) -> (u256, u256, u256)`: (treasury_fee, growth_fee, net_in), with `fee = floor(amount_in * 30 / 10000)`, `treasury = floor(fee / 2)`, `growth = fee - treasury`.
- Produces (`ticks`):
  - `fn align(t: i129) -> i129`: rounds toward zero to a multiple of `TICK_SPACING`.
  - `fn launch_geometry(start_tick: i129, meme_is_token0: bool) -> (i129, Bounds)`: returns (initial_tick, bounds). For token0: `init = align(start)`, `bounds = [init, max_usable]`. For token1: `init = -align(start)`, `bounds = [-max_usable, init]`.
  - `fn graduated_tick_reached(current: i129, initial: i129, meme_is_token0: bool) -> bool`: token0 `current >= initial + GRAD_TICK_DELTA`; token1 `current <= initial - GRAD_TICK_DELTA`.
  - `i129` helpers `neg`, `add`, `sub`, `lt`, `le` in `ticks.cairo` (only what these functions need).
- Produces (tooling): `scripts/start_ticks.py <quote_price_usd> <quote_decimals> [fdv_usd=4500]`, which prints the meme-as-token0 `start_tick` as `mag sign` from `ln((fdv * 10^quote_decimals / quote_price) / 10^27) / ln(1.000001)`, rounded toward zero. Tasks 5 and 10 use it.

- [ ] **Step 1: Write the failing tests:**
  - `test_pool_fee_vectors`: `30 → 1020847100762815390390123822295304634`, `100 → 3402823669209384634633746074317682114`, `500 → 17014118346046923173168730371588410572`.
  - `test_pool_fee_rejects` (`#[should_panic]`): cases `29`, `501`, `105`.
  - `test_split_collected_example`: `split_collected(1000, 1000, 5000) == FeeSplit { creator_meme: 250, burn_meme: 750, creator_quote: 250, creator_buyback_quote: 250, protocol_quote: 500 }`.
  - `test_split_collected_fuzz(meme: u128, quote: u128, w: u16)` (`#[fuzzer(runs: 512)]`, with `w % 10001`): parts sum exactly to each input, `creator_meme <= meme / 2` and `creator_quote <= quote / 2`.
  - `test_split_protocol_stages`: `split_protocol_usdc(10000, 1) == (4000, 3500, 2500)`, `split_protocol_usdc(10000, 2) == (6000, 2000, 2000)`, `split_protocol_usdc(7, 1)` sums to 7.
  - `test_instant_fee`: `instant_fee(1_000_000) == (1500, 1500, 997_000)`, `instant_fee(1) == (0, 0, 1)`.
  - `test_launch_geometry_both_orientations`: for `start = -39942474` (USDC example), token0 gives `init.mag == 39942000, init.sign == true` and `bounds.upper.mag == 88722000`; token1 gives `init == +39942000` and `bounds.lower == -88722000`.
  - `test_graduation_threshold`: token0 `initial=-39942000`: `-37108785` → true, `-37108786` → false. Token1 mirrored.
- [ ] **Step 2: Run** `snforge test test_math`. Expected: FAIL (functions missing).
- [ ] **Step 3: Implement** both files to the signatures above.
- [ ] **Step 4: Run** `snforge test test_math` and `python scripts/start_ticks.py 1 6`. Expected: all tests passed; the script prints `39942474 true`.
- [ ] **Step 5: Commit** (two commits): `feat(contracts): fee math with exact-sum splits` and `feat(contracts): tick math for single-sided launch geometry`

### Task 3: LaunchToken

**Files:**
- Create: `contracts/src/token.cairo`, `contracts/src/interfaces.cairo` (`ILaunchToken` part), `contracts/tests/test_token.cairo`

**Interfaces:**
- Produces: constructor `(name: ByteArray, symbol: ByteArray, metadata_uri: ByteArray, launcher: ContractAddress, trade_router: ContractAddress, guard_end: u64, exempt: Span<ContractAddress>)`. It mints `TOTAL_SUPPLY` to `launcher`. No other mint path exists.
- Produces: `ILaunchToken { fn burn(ref self, amount: u256); fn metadata_uri(self) -> ByteArray; fn guard_end(self) -> u64; fn launcher(self) -> ContractAddress }` plus the standard ERC20 + metadata (OZ ERC20 component, 18 decimals).
- Behaviour: in the ERC20 `after_update` hook, when `now < guard_end`, `recipient` is non-zero and not in `exempt`, and `from != launcher`, assert `balance_of(recipient) <= WALLET_CAP` (`'LAUNCH_GUARD_CAP'`).
- Behaviour: `allowance(owner, trade_router)` returns `u256::MAX` and `transfer_from` by `trade_router` skips allowance spending. This built-in approval is what lets session keys sell Starkets tokens without an `approve` call.

- [ ] **Step 1: Write the failing tests** (plain unit tests, no fork; `launcher` and `exempt` are test addresses):
  - `test_supply_and_metadata`: `total_supply == TOTAL_SUPPLY`, launcher balance `== TOTAL_SUPPLY`, `decimals == 18`, name, symbol and `metadata_uri` round-trip.
  - `test_burn_reduces_supply`: a holder burns 10; supply and balance both drop by 10.
  - `test_guard_blocks_over_cap_in_window` (`#[should_panic(expected: 'LAUNCH_GUARD_CAP')]`): transfer from a non-launcher holder that leaves the recipient at `WALLET_CAP + 1` while `now < guard_end`.
  - `test_guard_allows_from_launcher_over_cap`: the launcher sends `DEV_BUY_MAX_OUT` to a creator inside the window.
  - `test_guard_allows_exempt_recipient`: an exempt address receives `WALLET_CAP * 2` inside the window.
  - `test_guard_lifts_after_window`: after `guard_end`, a recipient reaches `WALLET_CAP * 2`.
  - `test_guard_zero_means_off`: with `guard_end = 0`, no cap applies.
  - `test_trade_router_builtin_allowance`: `allowance(user, trade_router) == u256::MAX`, and a `transfer_from` by `trade_router` succeeds with no `approve`; a `transfer_from` by any other spender without approval panics.
- [ ] **Step 2: Run** `snforge test test_token`. Expected: FAIL.
- [ ] **Step 3: Implement** with the OZ 4.0.1 ERC20 component and a custom `ERC20HooksTrait` impl; store `exempt` as a `Map<ContractAddress, bool>`.
- [ ] **Step 4: Run** `snforge test test_token`. Expected: all passed.
- [ ] **Step 5: Commit:** `feat(contracts): LaunchToken with fixed supply, burn, launch guard and router allowance`

### Task 4: QuoteRegistry

**Files:**
- Create: `contracts/src/quote_registry.cairo`, `contracts/tests/test_quote_registry.cairo`
- Modify: `contracts/src/interfaces.cairo` (`IQuoteRegistry`)

**Interfaces:**
- Produces: `#[derive(Copy, Drop, Serde, starknet::Store, PartialEq)] struct QuoteConfig { start_tick: i129, is_stock: bool, enabled: bool }`. `start_tick` is the tick of (quote raw / meme raw) at the target opening FDV, in meme-as-token0 orientation.
- Produces: constructor `(owner: ContractAddress, initial: Span<(ContractAddress, QuoteConfig)>)` (configs take effect immediately at deploy).
- Produces: `IQuoteRegistry { fn get_quote(self, token) -> QuoteConfig; fn propose(ref self, token, config: QuoteConfig); fn execute(ref self, token); fn cancel(ref self, token); fn set_enabled(ref self, token, enabled: bool); fn pending(self, token) -> (QuoteConfig, u64) }`.
- Rules: `propose`, `cancel` and `set_enabled` are owner-only. `execute` is callable by anyone once `now >= eta = propose_time + QUOTE_TIMELOCK_SECONDS`. `set_enabled` only toggles tokens that already have a config. An unknown token returns `enabled: false`.
- Events: `QuoteProposed { token, config, eta }`, `QuoteExecuted { token, config }`, `QuoteEnabled { token, enabled }`.

- [ ] **Step 1: Write the failing tests:** `test_initial_configs_live`; `test_propose_then_execute_after_72h`; `test_execute_before_eta_panics` (`'TIMELOCK'`); `test_non_owner_cannot_propose`; `test_set_enabled_requires_existing_config` (`'UNKNOWN_QUOTE'`); `test_unknown_quote_disabled`.
- [ ] **Step 2: Run** `snforge test test_quote_registry`. Expected: FAIL.
- [ ] **Step 3: Implement** with the OZ `OwnableComponent`.
- [ ] **Step 4: Run** the same command. Expected: all passed.
- [ ] **Step 5: Commit:** `feat(contracts): QuoteRegistry with 72h timelock and enable switch`

### Task 5: Launcher · launch and dev buy

**Files:**
- Create: `contracts/src/launcher.cairo`, `contracts/tests/test_launch_fork.cairo`
- Modify: `contracts/src/interfaces.cairo` (`ILauncher`), `contracts/tests/fork_utils.cairo` (`deploy_stack()`)

**Interfaces:**
- Consumes: Task 2 `tax_bps_to_pool_fee`, `launch_geometry`; Task 3 `LaunchToken` class hash and constructor; Task 4 `IQuoteRegistry.get_quote`; Task 1 Ekubo dispatchers.
- Produces:
  ```cairo
  #[derive(Drop, Serde)]
  pub struct LaunchParams {
      pub name: ByteArray, pub symbol: ByteArray, pub metadata_uri: ByteArray,
      pub quote_token: ContractAddress, pub tax_bps: u16, pub creator_wallet_bps: u16,
      pub payout_wallet: ContractAddress, pub guard_seconds: u64,
      pub dev_buy_quote_amount: u128, pub dev_buy_min_out: u128,
      pub salt: felt252, pub via_agent: bool,
  }
  #[derive(Copy, Drop, Serde, starknet::Store)]
  pub struct LaunchInfo {
      pub creator: ContractAddress, pub payout_wallet: ContractAddress, pub quote_token: ContractAddress,
      pub pool_key: PoolKey, pub bounds: Bounds, pub position_id: u64, pub meme_is_token0: bool,
      pub initial_tick: i129, pub tax_bps: u16, pub creator_wallet_bps: u16, pub launched_at: u64,
      pub graduated: bool, pub grad_first_seen: u64, pub via_agent: bool,
  }
  ILauncher {
      fn launch(ref self, params: LaunchParams) -> ContractAddress;
      fn info(self, token: ContractAddress) -> LaunchInfo;
  }
  ```
- Constructor: `(token_class_hash: ClassHash, quote_registry, fee_router, trade_router, ekubo_core, ekubo_positions, ekubo_router)`. No owner, no setters.
- Event: `TokenLaunched { token, creator, quote_token, tax_bps, creator_wallet_bps, guard_seconds, position_id, initial_tick: i129, meme_is_token0, dev_buy_out: u256, via_agent }`.
- `launch` sequence:
  1. Validate: name 1–32 bytes, symbol 1–10 bytes, `creator_wallet_bps <= 10000`, `guard_seconds` in `GUARD_OPTIONS_SECONDS`, quote enabled (`'QUOTE_DISABLED'`), and `tax_bps_to_pool_fee` checks the tax.
  2. Deploy the token with `deploy_syscall(class_hash, pedersen(caller, salt), …)`. `exempt = [core, positions, router, launcher, trade_router, fee_router]`; `guard_end = 0` if `guard_seconds == 0`, else `now + guard_seconds`.
  3. Sort the two tokens into a `PoolKey` with `TICK_SPACING` and zero extension, compute the geometry, then `maybe_initialize_pool(pool_key, initial_tick)`.
  4. Transfer `TOTAL_SUPPLY` to Positions, call `mint_and_deposit_and_clear_both(pool_key, bounds, 0)` and burn any meme returned.
  5. Dev buy if `dev_buy_quote_amount > 0`: `transfer_from(caller → ekubo router)`, `multihop_swap([RouteNode { pool_key, sqrt_ratio_limit: price-limit extreme for the direction, skip_ahead: 0 }], TokenAmount { quote, +amount })`, then `clear_minimum_to_recipient(meme, dev_buy_min_out, launcher)` and `clear_minimum_to_recipient(quote, 0, caller)`. Assert out `<= DEV_BUY_MAX_OUT` (`'DEV_BUY_CAP'`), then transfer the meme out to the caller.
  6. Store `LaunchInfo` and emit `TokenLaunched`.

- [ ] **Step 1: Write the failing fork tests** (`deploy_stack()` declares and deploys the registry (STRK, USDC, ETH enabled; `start_tick`s computed by `scripts/start_ticks.py` for a $4,500 FDV at the fork-block price), and the Launcher. Until Tasks 6 and 9 land, `fee_router` and `trade_router` are fixed placeholder addresses (`'FEE_ROUTER'`, `'TRADE_ROUTER'` as contract addresses); `launch` only uses them as exempt addresses):
  - `test_launch_usdc_token0_orientation` and `test_launch_usdc_token1_orientation`: pick salts so the meme sorts below and above USDC. Assert the token exists and the position NFT's owner is the Launcher. Assert `get_token_info(id, key, bounds)` shows `amount_meme ≈ TOTAL_SUPPLY` (within 1e18) and `amount_quote == 0`. Assert the pool tick equals the stored `initial_tick`, `info().meme_is_token0` matches the orientation, and the meme balance of Positions and the Launcher equals the position principal (Launcher holds 0 free meme).
  - `test_launch_dev_buy_paid_to_creator`: a $100 USDC dev buy. The creator holds `> 0` meme and `<= DEV_BUY_MAX_OUT`, and the USDC spent equals the quote delta.
  - `test_launch_dev_buy_over_cap_reverts` (`'DEV_BUY_CAP'`).
  - `test_launch_rejects`: one `#[should_panic]` per rule: disabled quote, tax `25`, `creator_wallet_bps = 10001`, `guard_seconds = 120`, empty symbol, 11-byte symbol.
  - `test_buy_after_launch_through_ekubo_router`: a third party buys $50 of meme via the Ekubo Router and receives meme. Then they sell it back inside the guard window and it succeeds.
  - `test_guard_blocks_large_buy_in_window` (`'LAUNCH_GUARD_CAP'`): a buy that would leave the buyer above 3% inside the window, via the Ekubo Router with output cleared to the buyer.
- [ ] **Step 2: Run** `snforge test test_launch_fork`. Expected: FAIL.
- [ ] **Step 3: Implement** `launch` and `info` per the sequence above. `sqrt_ratio_limit` is Ekubo's min or max sqrt ratio for the swap direction (exact values in Task 1 constants).
- [ ] **Step 4: Run** the same command. Expected: all passed.
- [ ] **Step 5: Commit** (two commits): `feat(contracts): Launcher deploys token and locks single-sided Ekubo position` and `feat(contracts): dev buy inside the launch transaction`

### Task 6: FeeRouter

**Files:**
- Create: `contracts/src/fee_router.cairo`, `contracts/tests/test_fee_router_fork.cairo`
- Modify: `contracts/src/interfaces.cairo` (`IFeeRouter`), `contracts/tests/fork_utils.cairo` (`deploy_stack()` deploys the real FeeRouter and calls `set_launcher`)

**Interfaces:**
- Consumes: Task 2 `split_protocol_usdc`; Task 1 Ekubo Router and IClear.
- Produces: constructor `(owner, usdc, treasury, growth, stage_threshold_usdc: u256, keeper, ekubo_router)`.
- Produces:
  ```cairo
  IFeeRouter {
      fn set_launcher(ref self, launcher: ContractAddress);           // owner, once ('ALREADY_SET')
      fn set_platform_token(ref self, token: ContractAddress);        // owner, once
      fn set_keeper(ref self, keeper: ContractAddress);               // owner
      fn notify(ref self, meme: ContractAddress, quote: ContractAddress,
                creator_buyback_quote: u256, protocol_quote: u256);   // launcher only; funds already transferred
      fn split_usdc(ref self);                                        // anyone: splits unsplit USDC by stage
      fn convert_protocol(ref self, quote: ContractAddress, route: Array<RouteNode>, min_usdc_out: u256); // keeper
      fn execute_creator_buyback(ref self, meme: ContractAddress, quote: ContractAddress,
                                 route: Array<RouteNode>, min_out: u256);             // keeper; output burned
      fn execute_platform_buyback(ref self, token_in: ContractAddress,
                                  route: Array<RouteNode>, min_out: u256);            // keeper; output burned
      fn stage(self) -> u8;
      fn treasury_inflow_usdc(self) -> u256;
      fn pending_protocol(self, quote: ContractAddress) -> u256;
      fn pending_creator_buyback(self, meme: ContractAddress, quote: ContractAddress) -> u256;
      fn pending_platform_buyback(self, token: ContractAddress) -> u256;
  }
  ```
- Rules:
  - `notify` adds `creator_buyback_quote` to `pending_creator_buyback[meme][quote]`. If `meme == platform_token`, `protocol_quote` goes to `pending_platform_buyback[quote]`. Otherwise, if `quote == usdc` it is added to the unsplit USDC, else to `pending_protocol[quote]`.
  - `convert_protocol` swaps the whole `pending_protocol[quote]` to USDC (output cleared to self) and adds it to the unsplit USDC.
  - `split_usdc` applies the current stage. It pays treasury and growth directly and adds the buyback part to `pending_platform_buyback[usdc]`. It then increases `treasury_inflow_usdc` and flips to stage 2 when that reaches `stage_threshold_usdc`. The flip is one-way.
  - Before `set_platform_token`, the buyback parts simply accumulate.
- Events: `Notified`, `Split { stage, buyback, treasury, growth }`, `StageAdvanced { at_inflow }`, `BuybackBurned { token, amount_in, burned }`.

- [ ] **Step 1: Write the failing tests:** `test_notify_only_launcher`; `test_split_usdc_stage1_amounts` (10,000 USDC → treasury 3,500, growth 2,500, pending buyback 4,000); `test_stage_flips_once_at_threshold` (flips at exactly `threshold`, stays 2 after further splits, `StageAdvanced` emitted once); `test_convert_protocol_strk_to_usdc_fork` (real swap; `min_usdc_out` above the quote panics); `test_creator_buyback_burns_meme_fork` (meme `total_supply` falls by the burned amount); `test_platform_buyback_burns_fork`; `test_keeper_only` (each keeper fn panics for a non-keeper); `test_platform_pool_protocol_goes_to_buyback`; `test_set_once_guards`.
- [ ] **Step 2: Run** `snforge test test_fee_router`. Expected: FAIL.
- [ ] **Step 3: Implement.** Burns call `ILaunchToken.burn` on the swap output held by the FeeRouter.
- [ ] **Step 4: Run** the same command. Expected: all passed.
- [ ] **Step 5: Commit:** `feat(contracts): FeeRouter with two-stage split and keeper-run buyback & burn`

### Task 7: Launcher · collect

**Files:**
- Modify: `contracts/src/launcher.cairo`, `contracts/src/interfaces.cairo`
- Create: `contracts/tests/test_collect_fork.cairo`

**Interfaces:**
- Consumes: Task 2 `split_collected`; Task 6 `IFeeRouter.notify`.
- Produces: `ILauncher.collect(ref self, token: ContractAddress) -> FeeSplit` (anyone may call). It calls `Positions.collect_fees(position_id, pool_key, bounds)`, maps `(amount0, amount1)` to `(meme, quote)` by orientation and splits. Then it pays `creator_meme` and `creator_quote` to `payout_wallet`, burns `burn_meme`, transfers `creator_buyback_quote + protocol_quote` to the FeeRouter and calls `notify`.
- Event: `FeesCollected { token, split: FeeSplit }`.

- [ ] **Step 1: Write the failing tests:** `test_collect_without_trades_is_noop` (returns all-zero split, no transfers, no panic); `test_collect_after_buys_and_sells_both_orientations` (run trades, then `collect`: the payout wallet receives exactly `creator_meme` and `creator_quote`, the meme supply falls by `burn_meme`, and FeeRouter pending balances rise by the notified amounts); `test_collect_unknown_token_panics` (`'UNKNOWN_TOKEN'`).
- [ ] **Step 2: Run** `snforge test test_collect_fork`. Expected: FAIL.
- [ ] **Step 3: Implement `collect`.**
- [ ] **Step 4: Run** the same command. Expected: all passed.
- [ ] **Step 5: Commit:** `feat(contracts): collect and split fees frozen at launch`

### Task 8: Launcher · graduation

**Files:**
- Modify: `contracts/src/launcher.cairo`, `contracts/src/interfaces.cairo`
- Create: `contracts/tests/test_graduation_fork.cairo`

**Interfaces:**
- Consumes: Task 2 `graduated_tick_reached`.
- Produces: `ILauncher.poke_graduation(ref self, token) -> bool` (anyone may call). It reads the current tick via `ICore.get_pool_price`. If the threshold is not reached it resets `grad_first_seen` to 0. If reached and `grad_first_seen == 0`, it records `now`. If reached and `now - grad_first_seen >= GRAD_CONFIRM_SECONDS`, it sets `graduated = true` and emits `Graduated { token, at }`. It returns `graduated`, and once true stays true.

- [ ] **Step 1: Write the failing tests** (both orientations, using `start_cheat_block_timestamp_global`): `test_graduates_after_two_pokes_600s_apart`; `test_dip_between_pokes_resets` (the second poke falls under threshold, then a third poke over threshold only re-arms the timer); `test_poke_below_threshold_false`; `test_graduated_is_permanent` (price falls after graduation; still true).
- [ ] **Step 2: Run** `snforge test test_graduation_fork`. Expected: FAIL.
- [ ] **Step 3: Implement `poke_graduation`.**
- [ ] **Step 4: Run** the same command. Expected: all passed.
- [ ] **Step 5: Commit:** `feat(contracts): permissionless two-step graduation milestone`

### Task 9: TradeRouter

**Files:**
- Create: `contracts/src/trade_router.cairo`, `contracts/tests/test_trade_router_fork.cairo`
- Modify: `contracts/src/interfaces.cairo` (`ITradeRouter`), `contracts/tests/fork_utils.cairo` (`deploy_stack()` deploys the real TradeRouter instead of the placeholder)

**Interfaces:**
- Consumes: Task 2 `instant_fee`; Task 1 Ekubo Router and IClear.
- Produces: constructor `(treasury, growth, ekubo_router)`, all immutable.
- Produces: `ITradeRouter { fn swap(ref self, route: Array<RouteNode>, token_in: ContractAddress, amount_in: u128, token_out: ContractAddress, min_out: u128) -> u256 }`.
- Behaviour:
  - Pull `amount_in` from the caller and pay the treasury and growth fees.
  - Send `net_in` to the Ekubo Router and run `multihop_swap`.
  - `clear_minimum_to_recipient(token_out, min_out, caller)`, then `clear_minimum_to_recipient(token_in, 0, caller)` for any unspent input.
  - Return the amount out and emit `Swapped { trader, token_in, amount_in, token_out, amount_out, fee }`.
  - No recipient parameter, no owner, no sweep.

- [ ] **Step 1: Write the failing tests:**
  - `test_buy_charges_30bps_and_pays_caller`: a 1,000 USDC buy pays treasury 1.5 and growth 1.5 USDC, and the caller gets meme `>= min_out`.
  - `test_sell_starkets_token_without_approve`: uses the Task 3 built-in allowance.
  - `test_sell_foreign_token_requires_approve`: STRK→USDC with no approval panics, and passes after `approve`.
  - `test_min_out_enforced` (`'CLEAR_AT_LEAST_MINIMUM'`).
  - `test_cannot_pull_from_non_caller`: user A holds meme; user B calls `swap` with `token_in = meme`. It must spend B's balance only, so B's call panics on insufficient balance and A's balance is unchanged.
- [ ] **Step 2: Run** `snforge test test_trade_router`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `snforge test` (the full suite). Expected: all passed.
- [ ] **Step 5: Commit:** `feat(contracts): TradeRouter with 0.3% fee, caller-only output`

### Task 10: Sepolia deployment and smoke launch

**Files:**
- Create: `contracts/scripts/deploy_sepolia.sh`, `contracts/deployments/sepolia.json`, `contracts/snfoundry.toml`

**Interfaces:**
- Consumes: every contract above. Ekubo Starknet Sepolia addresses come from the "Starknet Sepolia" section of `docs.ekubo.org/reference/contracts/starknet`.
- Produces: `deployments/sepolia.json` `{ "launcher", "quote_registry", "fee_router", "trade_router", "token_class_hash", "block" }`. Plans 2–5 read this file.
- Start ticks for the Sepolia registry come from Task 2's `start_ticks.py` at current prices.

- [ ] **Step 1: Owner approval gate.** Creating a Sepolia deployer account (`sncast account create`, faucet STRK) needs the owner's explicit yes. Ask before running it.
- [ ] **Step 2: Write the deploy script.**
  - Order: declare all classes, deploy QuoteRegistry (STRK and USDC enabled), FeeRouter, TradeRouter, Launcher, then call `FeeRouter.set_launcher`.
  - Record the result in `deployments/sepolia.json`.
- [ ] **Step 3: Smoke launch on Sepolia.**
  - Launch `$SMOKE` against STRK with a dev buy, a 1% tax and a 10-minute guard, via `sncast invoke`.
  - Run a TradeRouter buy and sell, then `collect`.
  - Expected: every call succeeds on Voyager Sepolia. `info(token).position_id` is non-zero and the position NFT owner is the Launcher.
- [ ] **Step 4: Commit** (two commits): `chore(contracts): Sepolia deployment script` and `chore(contracts): record Sepolia deployment`

---

## Out of scope here (owner to confirm before it is planned)

- **Post-graduation deepening** (§5.3, "half of every bucket deepens the locked full-range liquidity"). It needs both assets paired into a second locked position. It can be added later as a separate immutable "Deepener" contract fed by `collect`, without touching the Launcher. This is proposed as a v1.1 item.
- Session-key spend caps and the order key (Plan 4), Points (Plan 2), geoblocking (Plans 2–3).

---

## Post-review amendments

ABI changes made after all ten tasks were complete. Plans 2–5 build on these signatures.

- `ILauncher::claim(token)`: new, callable by anyone. It pays the full claimable quote and meme of `token` to that launch's `payout_wallet` only, zeroes both balances first and emits `Claimed { token, payout_wallet, quote, meme }`. With nothing to pay, it does nothing.
- `ILauncher::claimable(token) -> (u256, u256)`: new view, as (quote, meme).
- `ILauncher::collect`: now credits the creator parts to the claimable balance instead of transferring them. `FeesCollected` reports credited amounts, not paid ones.
- `IFeeRouter::set_fee_wallets(treasury, growth)`: new, owner only. It rejects zero addresses with `'ZERO_ADDRESS'` and emits `FeeWalletsUpdated`. New views: `IFeeRouter::treasury()` and `IFeeRouter::growth()`.
- `IFeeRouter::set_platform_token`: the token must now be a launch of the configured launcher. It panics `'NO_LAUNCHER'` before `set_launcher`, and `'UNKNOWN_TOKEN'` for any other token.
- TradeRouter constructor: now `(fee_router, ekubo_router)`. It reads the fee wallets from the FeeRouter on every swap. `ITradeRouter::treasury()` and `growth()` delegate to it.
- TradeRouter `swap`: it pays the caller only the change in the Ekubo Router's balance over the swap. Tokens already held by the Router go to the treasury.
- Launcher: it reads the fee wallets from the FeeRouter at each `launch`, for the exempt list. The constructor is unchanged.
- `ILaunchToken::trade_router()` and `ILaunchToken::is_exempt(account) -> bool`: new views.
- QuoteRegistry ownership: now two-step (`transfer_ownership`, then `accept_ownership`, plus `pending_owner`), matching FeeRouter. In both contracts, `renounce_ownership` and `renounceOwnership` panic `'RENOUNCE_DISABLED'`.
- `IQuoteRegistry::set_enabled`: now drops any pending proposal for the token, and emits `QuoteCancelled` when there was one.
