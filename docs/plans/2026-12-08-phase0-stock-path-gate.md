# Phase 0 · Stock Path Gate Implementation Plan

**Goal:** Prove, on an Ethereum mainnet fork, whether Ondo Global Markets stock tokens can be enrolled in StarkGate, deposited into it, and released from it without Ondo's compliance checks reverting, and pin the day-one ticker list.

**Architecture:** A Foundry project (`phase0/`) forks Ethereum mainnet and drives the real StarkgateManager, StarkgateRegistry, bridge and Ondo GM token contracts. Read-only checks run first; state-changing checks (enroll, deposit, release) run only on the fork. Nothing is sent to a live network. The result is a written verdict that gates Plan 1's quote-asset list.

**Tech Stack:** Foundry (forge, anvil, cast), Solidity 0.8.x tests, Ethereum mainnet RPC.

**Spec:** `docs/specs/2026-12-07-starknet-stock-launchpad-design.md` (§4.1, §6.4, §8 Phase 0)

## Global Constraints

- All code, comments, commit messages and docs in English.
- Git identity is the brand only, **repo-local**: `user.name "Starkets"`. Never modify global git config. No other author and no trailer lines.
- **Local only:** never `git push`, never `git remote add`, until the owner says so.
- Micro commits: one logical change per commit, conventional prefixes (`chore:`, `test:`, `docs:`).
- No live-network transactions in this plan. Forks only.
- Known addresses (Ethereum mainnet), verified on-chain in Task 2 before use:
  - StarkgateManager `0x0c5aE94f8939182F2D06097025324D1E537d5B60`
  - StarkgateRegistry `0x1268cc171c54F2000402DfF20E93E60DF4c96812`
  - NVDAon (Ondo GM, BeaconProxy) `0x2d1f7226bd1f780af6b9a49dcc0ae00e8df4bdee`
- StarkGate rules from source: `getBridge` returns `address(0)` for unknown, `address(1)` for blocked/deactivated; enrollment fee = 0.0005 ETH (`estimateEnrollmentFeeWei`); L1 name and symbol must each fit in 31 bytes.

## Review Focus

1. **Pending status blocks deposits.** A freshly enrolled token is `Pending` until L2 deployment is confirmed by message. If `deposit` reverts on status, the test must force `Active` with `vm.store` and say so in the verdict, so a status revert is never misread as an Ondo compliance revert. Owned by Task 3.
2. **Fresh recipient vs existing holder.** Ondo may treat a never-seen address differently from an existing holder. Task 3 runs the deposit from both an impersonated real holder and a fresh `deal`-funded address.
3. **Name or symbol over 31 bytes.** `safeToFelt` would revert inside enrollment. Task 2 asserts both lengths for every ticker before Task 3 runs.
4. **Corporate-action pause.** If a ticker is paused at the fork block, every transfer reverts for a reason unrelated to the bridge. Task 2 records `paused()` per ticker and Task 3 skips paused tickers with an explicit "PAUSED at block N" line.
5. **Already enrolled.** If someone already enrolled a ticker, `enrollTokenBridge` reverts with `TOKEN_ALREADY_ENROLLED`. That is a GO signal, not a failure: Task 3 treats a non-zero, non-`address(1)` `getBridge` result as already bridged and skips enrollment.

---

### Task 1: Repository, identity and toolchain

**Files:**
- Create: `.gitignore`, `README.md`, `phase0/foundry.toml`, `phase0/.env.example`

**Interfaces:**
- Produces: a git repo at the repository root with brand identity; `forge`, `scarb`, `snforge`, `sncast` on PATH at the pinned versions (Plan 1 relies on `scarb 2.22.0` and `snforge 0.65.0`).

- [ ] **Step 1: Check the machine's git state.** Run `git config --global user.email` and note the global email; it must never appear in this repo's history.
- [ ] **Step 2: Install the toolchain.** On platforms without a native Starknet Foundry build, use WSL or Linux.
  - Scarb `v2.22.0` and Starknet Foundry `v0.65.0`: release archives for the platform from `software-mansion/scarb` and `foundry-rs/starknet-foundry`, plus `universal-sierra-compiler` (required by snforge), each added to the user PATH.
  - Foundry: `foundryup`.
  - Run: `scarb --version; snforge --version; sncast --version; forge --version`
  - Expected: `scarb 2.22.0`, `snforge 0.65.0`, `sncast 0.65.0`, a `forge` version line.
- [ ] **Step 3: Initialise the repo with brand identity.**
  - `git init -b main`, then `git config user.name "Starkets"` and `git config user.email "368674982+Starkets-hub@users.noreply.github.com"` (repo-local, never global).
  - `.gitignore`: `.env`, `phase0/out/`, `phase0/cache/`, `contracts/target/`, `node_modules/`, `.snfoundry_cache/`.
  - `README.md`: one paragraph: "Starkets: memecoins priced in real stocks, on Starknet." plus the repo layout (`contracts/`, `phase0/`, `docs/`).
  - Run: `git status --short`
- [ ] **Step 4: Scaffold `phase0/`.**
  - `forge init phase0 --no-git --no-commit`, then delete the sample `Counter` files.
  - `foundry.toml`: `[rpc_endpoints] mainnet = "${ETH_RPC_URL}"`.
  - `.env.example`: `ETH_RPC_URL=https://ethereum-rpc.publicnode.com`.
  - Run: `forge build` (in `phase0/`)
  - Expected: `Compiler run successful` or `No files changed`.
- [ ] **Step 5: Commit (three micro commits)**
  ```bash
  git add .gitignore README.md && git commit -m "chore: initialise Starkets repository"
  git add docs/ && git commit -m "docs: add design spec, competitor teardown and build plans"
  git add phase0/ && git commit -m "chore(phase0): scaffold Foundry fork-test project"
  ```
  Run: `git log --format="%an <%ae>%n%b" | sort -u`
  Expected: only `Starkets <368674982+Starkets-hub@users.noreply.github.com>`, no trailer lines, and `git remote -v` prints nothing.

### Task 2: Pin tickers and read their bridge status

**Files:**
- Create: `phase0/tickers.json`, `phase0/test/interfaces/IStarkgate.sol`, `phase0/test/interfaces/IGMToken.sol`, `phase0/test/TickerStatus.t.sol`

**Interfaces:**
- Produces: `tickers.json` as `[{ "symbol": "NVDAon", "underlying": "NVDA", "l1": "0x…" }]` for SPY, NVDA, TSLA, AAPL, COIN (Ondo GM, Ethereum). Task 3 and Plan 1's QuoteRegistry seed read this file.
- Produces: Solidity interfaces `IStarkgateManager.enrollTokenBridge(address) payable`, `IStarkgateManager.bridge() returns (address)`, `IStarkgateRegistry.getBridge(address) returns (address)`, `IStarknetTokenBridge.deposit(address token, uint256 amount, uint256 l2Recipient) payable`, `estimateDepositFeeWei()`, `estimateEnrollmentFeeWei()`, `getStatus(address) returns (uint8)`, `getMaxTotalBalance(address) returns (uint256)`; `IGMToken` = ERC20 metadata + `paused() returns (bool)`. Signatures are checked against the verified sources on Etherscan before use.

- [ ] **Step 1: Fill `tickers.json`** from Ondo's official address CSV linked at `docs.ondo.finance/addresses`. Take Ethereum GM addresses only. Cross-check each on Etherscan: the contract is a BeaconProxy whose beacon matches NVDAon's beacon.
- [ ] **Step 2: Write the failing test `test_tickerStatus`.** For each ticker it asserts `bytes(name()).length <= 31`, `bytes(symbol()).length <= 31` and `decimals() == 18`. It logs `getBridge` (classified as `UNKNOWN` for `address(0)`, `BLOCKED` for `address(1)`, else `ENROLLED <addr>`) and `paused()`. It also asserts that `manager.bridge()` is a deployed contract (`code.length > 0`), since Task 3 asserts enrollment against it.
- [ ] **Step 3: Run:** `forge test --match-test test_tickerStatus -vv --fork-url $ETH_RPC_URL` (in `phase0/`). Expected: FAIL until the interfaces compile and the addresses are right, then PASS with one status line per ticker.
- [ ] **Step 4: Commit:** `git commit -m "test(phase0): pin Ondo GM tickers and read StarkGate status"`

### Task 3: Enroll, deposit and release on a fork

**Files:**
- Create: `phase0/test/StockPathGate.t.sol`

**Interfaces:**
- Consumes: `tickers.json` and the interfaces from Task 2.
- Produces: per-ticker results `ENROLL`, `DEPOSIT_HOLDER`, `DEPOSIT_FRESH`, `RELEASE`, each `OK` or `REVERT <reason>`, printed as one line per ticker for Task 4.

- [ ] **Step 1: Write the failing tests.**
  - `test_enroll_<SYMBOL>`: pays `estimateEnrollmentFeeWei()`, calls `enrollTokenBridge`, then asserts `getBridge(token) == manager.bridge()`. Skipped when Task 2 classified the ticker as `ENROLLED`.
  - `test_depositFromHolder_<SYMBOL>`: impersonates the largest EOA holder at the fork block (found with `cast` from Transfer logs and recorded in the test as a constant), approves the bridge, then deposits `1e18` with `estimateDepositFeeWei()` and l2Recipient `0x1234`. Asserts the bridge's token balance rose by exactly `1e18`. If the deposit reverts on token status, force status `Active` with `vm.store` (slot taken from `forge inspect`) and log `STATUS_FORCED`.
  - `test_depositFromFresh_<SYMBOL>`: same, but the user is `makeAddr("fresh")` funded with `deal(token, user, 1e18)`.
  - `test_release_<SYMBOL>`: after a deposit, impersonates the bridge and transfers `1e18` to a fresh address, to simulate a withdrawal payout. Asserts the recipient's balance equals `1e18`.
- [ ] **Step 2: Run:** `forge test --match-contract StockPathGate -vv --fork-url $ETH_RPC_URL`. Expected: every test either passes or fails with a revert reason that names its source (StarkGate vs Ondo compliance).
- [ ] **Step 3: Commit:** `git commit -m "test(phase0): simulate StarkGate enrollment, deposit and release for Ondo GM"`

### Task 4: Verdict

**Files:**
- Create: `docs/phase0-result.md`
- Modify: `docs/specs/2026-12-07-starknet-stock-launchpad-design.md` (§6.4, §10 item 2)

- [ ] **Step 1: Write `docs/phase0-result.md`:** the fork block number; a per-ticker table of the Task 2 and Task 3 results; a verdict per ticker of `GO` (all four OK), `GO*` (OK only with status forced, meaning Ondo itself does not block) or `NO-GO` (Ondo compliance reverts); and the day-one ticker list (all `GO`/`GO*` tickers, at most 5).
- [ ] **Step 2: Update the spec.** In §6.4 replace "gated by a fork test" with the verdict. In §10 item 2 replace "proposed" with the confirmed list.
- [ ] **Step 3: Decision rule.** If no ticker is `GO`/`GO*`, stop here and tell the owner. The next plan is then the Hyperlane + Solana xStocks fallback, not Plan 1's stock quotes. Plan 1 still proceeds with STRK, USDC and ETH quotes.
- [ ] **Step 4: Commit:** `git commit -m "docs: record Phase 0 stock path verdict"`
