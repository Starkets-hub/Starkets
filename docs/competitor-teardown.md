# Starknet Launchpad Teardown

*Snapshot: 7 December 2026. Method: live frontends loaded in an isolated headless browser; every loaded JavaScript bundle and the rendered page text were captured and inspected (contract constants, fee math, integrations, wallet stack). Figures marked "on-site" are what the product displays about itself and were not independently verified on-chain.*

---

## 1. The field at a glance

| | **Hokori** | **Qubyt** | **Launchy** | **strk.trade** | **stark.fun** | **Unruggable** |
|---|---|---|---|---|---|---|
| Status | Live | Live (contracts 6 Dec 2026) | Live | Effectively dead | Flagged as phishing by Cloudflare | Checker only |
| Model | Bonding curve, then Ekubo | Direct-to-Ekubo, no curve | Direct-to-Ekubo | Direct-to-Ekubo | Unknown (blocked) | Legacy framework |
| Quote assets | STRK, ZEC, BTC | STRK, ETH, USDC, USDT, strkBTC | STRK, ZEC, strkBTC | STRK, ZEC, strkBTC | — | ETH / STRK (legacy) |
| Trading fee | 0.9% (85% creator / 15% platform) | 1–5%, creator-set | 1% (0.5 / 0.3 / 0.2 split) | Unknown | — | — |
| Anti-snipe | 99% buy fee for launch block + next | Max 3.33% per wallet for 10 min | Unknown | None seen | — | 24h anti-whale (legacy) |
| Privacy (STRK20) | Yes: privacy pool and "protected" trades | No | Yes: "protected balances" | No | — | No |
| Gas | AVNU paymaster | AVNU paymaster, "gas is on us" | AVNU paymaster | Unknown | — | No |
| Wallets | Starknet, Phantom, MetaMask, **Robinhood Wallet** | Cartridge Controller, Braavos, Ready, Xverse, Phantom, Keplr, OKX, Bitget | get-starknet, Braavos, Xverse, Cartridge | Phantom only | — | Argent, Braavos |
| Own token | HKR (trades on Solana) | QBYT (50% of revenue to buyback & burn) | LAUNCHY (50% to buybacks, planned) | None | — | None |
| Visible traction | 8 coins, **$657** 24h volume, caps ~$1–3K | Most active: single trades of 1–6K STRK, mostly QBYT and QI | Not visible (gated behind a terms wall) | 41 tokens, $0 volume, placeholder market caps | — | — |
| Stock pairs | **No** | **No** | **No** | **No** | — | **No** |

---

## 2. Product-by-product

### Hokori: the most engineered, the least used
- **Curve:** coins start at a ~32.9K STRK market cap. They graduate at 100K STRK raised (~483K STRK cap), with 793.1M of 999.99M supply sold on the curve. Graduation moves liquidity to a dedicated Ekubo pool, locked forever. The curve parameters are read live from the factory contract.
- **Fees:** 0.9% on every curve trade. Creators can split their 85% across several recipients, and the split is frozen at launch.
- **Anti-snipe:** `sniper_fee_bps` of 99% during `sniper_blocks` (the launch block plus one).
- **Stack:** versioned factories for each quote asset, a trade adapter, a fee vault, and an STRK20 privacy pool with "auditor" and "screener" roles (compliant privacy). Metadata lives on Arweave. There is a public SDK and an MCP server on npm. Cross-chain deposits run through NEAR Intents (`1click.chaindefuser.com`), and there is a Solana RPC.
- **Notable:** the bundle wires up **Robinhood Wallet and Robinhood Chain RPC endpoints**, so the team is already reaching into Robinhood's user base. This is the most likely competitor to add stock pairs.
- **Weakness:** all of that engineering yields $657 of daily volume. The narrative ("Quantum Launchpad") is clever, but there is no distribution engine.

### Qubyt: the economic design to beat
- **Mechanics:** one-transaction launch. A fixed 1B supply goes into Ekubo as single-sided liquidity from the starting price to the maximum tick. There is no curve and no migration. Pools have no extension, so every aggregator (AVNU included) routes them from block one.
- **Fees:** the creator sets a pool fee of 1–5%. About 20% goes to Ekubo and 40% to Qubyt (half buys and burns QBYT, half goes to the treasury). The remaining ~40% is a creator side that the creator splits between their wallet, holders (streamed over 24h) and buyback & burn.
- **Graduation** is a milestone, not a migration. A token graduates once its price holds ≥17.25× launch (~$69K cap) across two checks 10 minutes apart. After that, half of every fee bucket is added to locked full-range liquidity, so pools deepen over time.
- **Anti-snipe:** a 3.33% per-wallet cap for 600 seconds. Their docs admit it only slows down multi-wallet snipers.
- **Weakness:** volume is concentrated in its own token (QBYT) plus one or two memes. That is a reflexive loop rather than organic launches.

### Launchy: the privacy pitch
- Launches straight into Ekubo at a $5K starting market cap, paired with STRK, ZEC or strkBTC. The 1% fee is split 0.5% creator / 0.3% Launchy / 0.2% Ekubo.
- Its differentiator is **"Protected balances"**: STRK20 privacy for holders while markets stay public. It also has a "Cards" feature and its own token with a planned 50% buyback.
- Its DefiLlama history (from earlier research) shows ~$105 in 30-day fees. The privacy angle alone has not pulled in users.

### strk.trade / stark.fun / Unruggable
- **strk.trade:** a Phantom-only "Starknet for Solana users" pitch. It lists 41 tokens with no indexed volume, and many are test tokens. Abandoned.
- **stark.fun:** Cloudflare serves a "Suspected Phishing" interstitial. The brand is burned.
- **Unruggable:** the original 2024 framework now only offers a token-safety checker. The "unruggable" guarantees (locked liquidity, team-allocation caps) are now table stakes across the field.

---

## 3. What the teardown proves

1. **The technology is commoditized.** Every live competitor already ships locked Ekubo liquidity, an AVNU-sponsored gasless flow, multicall one-transaction launches, creator fee sharing, anti-snipe rules and multi-quote pairs. Two also ship STRK20 privacy. Another launchpad that only offers these features enters a field where the best-engineered player does $657 a day.
2. **No one has stocks.** No frontend references a tokenized equity, an equity price oracle or a stock quote asset. Quote assets stop at STRK / ETH / USDC / USDT / ZEC / BTC.
3. **The real gap is distribution, not contracts.** Every product leans on "bring Solana or EVM users over". None has a reason for a non-crypto-native user to show up.
4. **Watch Hokori.** Its Robinhood Wallet and Robinhood Chain wiring suggests it is studying the stock-paired playbook. First-mover advantage in stock pairs on Starknet is perishable.
5. **Best-in-class patterns worth adopting:**
   - Qubyt's frozen-at-launch fee splits, holder streaming and post-graduation liquidity deepening.
   - Hokori's exact on-chain curve previews and fee recipients that can be split.
   - The direct-to-pool, no-extension design, which keeps aggregators routing from block one.

## 4. Implication for our product

The differentiator has to be something the code cannot copy overnight:
- **Stock-denominated markets** (MEME/NVDAx and similar) as the core identity, not a feature tab.
- A **community-funded stock liquidity flywheel**: protocol fees seed stock liquidity, and stocks unlock publicly by milestone. This is a narrative and a distribution engine in one.
- An onboarding path aimed at people who know stock tickers but not Starknet: pay in USDC, with gasless, one-tap routing into stock-paired markets.

---

*Limitations: traction figures are on-site snapshots from a single moment. Launchy's market data sat behind a terms gate and was not captured. stark.fun could not be inspected. No contract source was audited; the contract addresses and fee constants come from frontend bundles.*
