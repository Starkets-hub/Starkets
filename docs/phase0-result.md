# Phase 0 result: stock path gate

**Verdict: GO, proven on a mainnet fork, Ethereum side.** Ondo Global Markets (GM) stock tokens can be enrolled on StarkGate, deposited from a holder and from a fresh address, and paid out of the bridge escrow in a simulated release (a token transfer with the bridge as sender), for all five candidate tickers.

Decision rule: at least one ticker is GO, so Plan 1 proceeds as written.

## Method

- Ethereum mainnet fork pinned at block **26580128**.
- Foundry tests in `phase0/test/`: `TickerStatus.t.sol` (token and registry state) and `StockPathGate.t.sol` (enroll, deposit, release, controls). Shared setup is in `StarkgateFork.sol`. Pinning the block needs an archive RPC.
- Bridge: StarkGate multi-token bridge `0xF5b6Ee2CAEb6769659f6C091D209DfDCAF3F69Eb`, identifying as `StarkWare_StarknetTokenBridge_2.0_6`.
- Each ticker was checked with `enrollTokenBridge` (enrollment fee 5e14 wei), `deposit` of 1e18 from the largest externally owned holder at the fork block, `deposit` from a fresh address, and a release simulated as a `transfer` out of the bridge escrow. Every step asserted its post-condition: registry bridge, bridge balance up by exactly 1e18, deploy message payload `[token, name, symbol, 18]`, recipient balance.

## Results

| Ticker | L1 token | Task 2: status at block | Enroll | Deposit (holder) | Deposit (fresh) | Release | Verdict |
|---|---|---|---|---|---|---|---|
| SPYon | `0xFeDC5f4a6c38211c1338aa411018DFAf26612c08` | 18 dec, not enrolled, not paused, name 33 bytes | OK | OK | OK | OK | **GO** (L2 name cut to 31 bytes) |
| NVDAon | `0x2D1F7226Bd1F780AF6B9A49DCC0aE00E8Df4bDEE` | 18 dec, not enrolled, not paused, name <= 31 | OK | OK | OK | OK | **GO** |
| TSLAon | `0xf6b1117ec07684D3958caD8BEb1b302bfD21103f` | 18 dec, not enrolled, not paused, name <= 31 | OK | OK | OK | OK | **GO** |
| AAPLon | `0x14c3abF95Cb9C93a8b82C1CdCB76D72Cb87b2d4c` | 18 dec, not enrolled, not paused, name <= 31 | OK | OK | OK | OK | **GO** |
| COINon | `0xF042cfa86cf1D598a75Bdb55c3507a1F39f9493b` | 18 dec, not enrolled, not paused, name <= 31 | OK | OK | OK | OK | **GO** |

All five are beacon proxies sharing one beacon, with one shared pause manager. No ticker needed status forcing: the bridge reports the token as Pending after enrollment, and Pending is a servicing status, so deposits succeed without intervention. No ticker is `GO*`.

**SPYon.** Its name, "SPDR S&P 500 ETF (Ondo Tokenized)", is 33 bytes. The deployed bridge's `safeToFelt` truncates to 31 bytes instead of reverting, so enrollment succeeds and the Starknet token name is cut to "SPDR S&P 500 ETF (Ondo Tokenize". The app should show the full name from its own metadata.

## Day-one tickers

SPY, NVDA, TSLA, AAPL, COIN (all five, at the five-ticker limit).

## Why Ondo compliance does not block the bridge

Ondo's transfer hook checks a pause flag, then a compliance contract that holds a blocklist and a sanctions list. It is a deny list, not an allowlist, so the bridge escrow and fresh addresses pass by default. Control tests in `StockPathGate.t.sol` confirm each failure is attributed correctly. The unenrolled-token control (`TOKEN_NOT_SERVICED`) is real, with no mocking. The paused-token and blocklisted-bridge controls (the latter on both deposit and release) are mocked, since neither state exists on the fork.

## Not proven

- **Live enrollment.** It is a real mainnet transaction paying 0.0005 ETH per token, signed by the owner later. Phase 0 forbids live transactions.
- **The Starknet (L2) side.** L2 token deployment, minting and withdrawal message consumption were not exercised. The deploy message was only checked at the L1 messaging contract. Release was simulated as a transfer out of the bridge escrow, which runs the same token transfer checks as the bridge's own transfer-out.
- **Anything after block 26580128.** The result is a snapshot. Ondo controls the compliance lists and pause state.
- **A legacy single-token bridge.** The already-enrolled path was tested only against the multi-token bridge. No candidate was already enrolled.

## Risks

- Ondo compliance is a blocklist plus a sanctions list that Ondo controls. If the bridge escrow were blocklisted, deposits and releases would stop for every ticker at once. The control tests show this failure.
- Ondo can pause per token or globally.
- Issuers can act on the escrow balance.
- StarkGate governance can deactivate or block a token, set a maximum total balance, and enable withdrawal limits. At block 26580128 `getMaxTotalBalance` returns the `uint256` maximum for all five tokens after enrollment, so no cap is set.

Containment is covered in spec section 6.4 and is not redesigned here.
