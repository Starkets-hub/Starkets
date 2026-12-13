# Starkets Build Roadmap

**Spec:** `docs/specs/2026-12-07-starknet-stock-launchpad-design.md` (v0.5)

The spec covers six subsystems. Each gets its own plan, and each plan ships working, tested software on its own. A plan is written only when everything it consumes is stable, so later plans are written against real interfaces rather than guesses.

| # | Plan | Status | Consumes | Produces |
|---|---|---|---|---|
| 0 | `2026-12-08-phase0-stock-path-gate.md`: Ondo GM × StarkGate fork test, ticker addresses, toolchain, repo identity | **Done: GO (Ethereum side), see [phase0-result.md](../phase0-result.md)** | Nothing | Go/no-go on the stock path; pinned ticker list; working toolchain; git repo |
| 1 | `2026-12-08-core-contracts.md`: LaunchToken, QuoteRegistry, Launcher, FeeRouter, TradeRouter, graduation | **Done: 144 fork tests; live on Sepolia, see [deployments/sepolia.json](../../contracts/deployments/sepolia.json)** | Plan 0 toolchain | Cairo contracts, ABIs, events, Sepolia deployment |
| 2 | `2026-12-08-indexer-api.md`: indexer + API (markets, OHLC, trades, holders, Points ledger, geoblocking edge) | **Done: indexes Sepolia end to end; real-Postgres and Sepolia e2e suites green** | Plan 1 events and ABIs | REST/WS API |
| 3 | `2026-12-14-web-app.md`: web app (design system §5.9.4, `/launch`, markets, token page, trade panel, Stocks page, portfolio, Points, transparency) | **Written** | Plans 1–2 | Next.js app, `@starkets/trade` |
| 3b | Onboarding and cross-chain deposits (EVM and Solana wallets such as MetaMask and Phantom fund a Starknet account in one flow) | To write once the bridge providers are verified on testnets | Plan 3 wallet layer | Deposit flow |
| 4 | Instant Trading (session keys, order key, order keeper, TP/SL, limits, PnL cards, wallet tracker) | To write after Plan 3's trade panel | Plans 1–3 | Bot-grade trading on the site |
| 5 | Agent Kit (`@starkets/sdk`, `@starkets/mcp`, Agent Skill, `/agents` page) | To write after Plan 2 | Plans 1–2, 4 (session-key model) | Packages on npm |

Order of execution: 0 → 1 → 2 → (3 and 5 in parallel) → 4. Phase 2 of the spec (Liquidity Week and mainnet launch) begins once Plans 1–4 pass on Sepolia.
