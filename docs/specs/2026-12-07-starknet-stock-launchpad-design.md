# Starkets — Stock-Paired Launchpad on Starknet

**Design document · v0.5 · 7 December 2026**
Status: approved direction; execution starts 7 December 2026. Brand: **Starkets** (locked 8 December 2026).

Supporting material:
- `docs/competitor-teardown.md`: teardown of every live Starknet launchpad

**What changed in v0.3:** stock pairs are live **from launch day**, not unlocked later. Real issuer stock tokens arrive through Starknet's own canonical bridge. Entry liquidity comes from community LPs who keep custody of their own funds. The fee-funded Stock Vault and its milestone ladder are removed.

**What changed in v0.5:**
- Full experience design (§5.9): the launch form, the trade flow, the visual system and copy rules.
- The tax is now set by the creator (0.3–5%, default 1%) and locked forever at launch (§5.2).
- Launch guard options and a dev-buy cap (§5.6).

**What changed in v0.4:**
- A platform token with automatic buyback & burn from volume (§5.10).
- A built-in, bot-grade **Instant Trading** terminal on the website: session keys, one-tap buys, TP/SL and limit orders (§5.11).
- An **Agent Kit** (SDK, MCP server, agent skill, REST API) so users' own AI agents can trade and launch (§5.12).
- A two-stage protocol fee split, plus a separate Instant Trading fee (§5.3).
- No Telegram bot.

---

## 1. Intent

Starkets is a memecoin launchpad on Starknet, and the launchpad is the business. Anyone can launch a token in one transaction. Traders buy and sell it immediately on Ekubo. Creators earn a share of every trade.

What sets it apart is that **from day one, a token can be priced in a real stock**. A creator can launch `MEME/NVDAon`, which trades against Ondo Global Markets' tokenized NVIDIA rather than against STRK or USDC.

Stock-paired launchpads are proven on other chains:
- Pons peaked around $6M in fees a day on Robinhood Chain.
- Over 148K stock-priced coins traded $5.97B there in one month.

On Starknet the category does not exist. Our teardown of all six Starknet launchpads found no stock quote asset. The only "stock" tickers on Starknet today belong to a synthetic desk ("stockfun") with 20 tickers repriced by a single keeper account and backed by nothing. That gives Starkets a sharp position: **the only NVDA on Starknet backed 1:1 by the issuer's real token.**

### Why now
- Starknet is in a narrative spike (the "Starknet L1" announcement on 3 Dec 2026, STRK up roughly 2.5× in a week) while its launchpads are nearly empty. The best-engineered one does about $657 of daily volume.
- Launchpad technology on Starknet is commoditized. Stocks are the one axis nobody covers with real assets.
- The first mover gets the category name. Hokori has already wired Robinhood Wallet and Robinhood Chain endpoints into its code, so the window is short.

### Who it is for
**Memecoin traders**, especially on Solana and EVM chains, who are pulled into Starknet by its narrative. They hold Phantom or MetaMask, expect pump.fun-grade speed, and will not read a bridging guide.

### What success looks like
- **Launch day:** stock-paired launches work for at least three tickers, and a trader holding only USDC can buy a stock-paired meme in one click.
- **First 90 days:** it becomes the highest-volume launchpad on Starknet, with stock-paired tokens a meaningful share of that volume.
- **Business:** protocol fees fund treasury (audit first) and growth with no outside capital.

---

## 2. Goals, non-goals, anti-goals

### Goals
1. Launch a token in one transaction, trading on Ekubo from its first block.
2. Let a creator pick a quote asset from an allowlist that **includes real stock tokens on launch day** (target: 3–5 tickers), alongside STRK, USDC and ETH.
3. Let a trader with only USDC, STRK or ETH buy any token, including a stock-paired one, in one click without needing STRK for gas.
4. Bootstrap stock entry liquidity from community LPs who **never hand custody to the team**.
5. Onboard Solana and EVM users with the wallets they already have.
6. Make every money flow on-chain, frozen at launch and independently verifiable.
7. Give traders bot-grade speed on the website itself: one approval, then one-click trades with no wallet popups, and no custody.
8. Let any AI agent trade and launch through a documented, permission-scoped Agent Kit.
9. Run a platform token whose supply shrinks with every unit of platform volume.

### Non-goals (v1)
- A Telegram or X trading bot. Bot-grade speed lives on the website instead.
- Issuing, minting, wrapping or bridging stock tokens through any bridge we operate. We only use canonical issuer tokens moved by Starknet's canonical bridge.
- Synthetic or oracle-priced stock exposure.
- A bonding curve. Graduation is a milestone, not a migration.
- Perpetuals, leverage or lending.
- Governance or a DAO. The platform token (§5.10) has no voting, revenue-share or yield rights.
- Native mobile apps. The web app is fully responsive.

### Anti-goals (failure even if it "works")
- **Off-brand identity.** Any public presence that is not the brand's. The brand is the only identity.
- **Generic design.** Template UI, generic gradients, filler copy.
- **Custody.** The team or protocol holding user funds, or admin keys that can move them. Launch liquidity is withdrawable by no one, ever.
- **Being an issuer.** Creating, wrapping or "selling shares". Calling tokens "shares".
- **A rug engine.** Mechanics that let creators pull liquidity or mint supply.

---

## 3. Constraints

| Constraint | Consequence |
|---|---|
| **Zero upfront capital** | The team seeds no liquidity and buys no stock. The only spend before launch is gas: ~0.0005 ETH plus L1 gas per bridge enrollment (≈ $20 per ticker) and deployment gas. |
| **Anonymous team** | No issuer, market-maker or grant deals at launch. Every public presence is the brand's. |
| **Global, English-only audience** | All product surfaces, docs and code comments are in English. |
| **Tokenized-stock legal status** | Stock tokens are securities in the US and EU. Two-tier geoblocking and strict wording are required (§7). Not legal advice. |
| **Issuer controls** | Issuers can pause transfers and burn from any address, including the bridge escrow on Ethereum. A freeze would leave Starknet copies unbacked. This must be disclosed and contained (§6.4). |
| **Weekend and after-hours trading** | Stock tokens trade 24/7 while the reference market is open ~32.5 of 168 hours a week. Tokenized HIMS once traded 112% above its NYSE close for 48 hours. The UI must show market state and deviation. |
| **Starknet L1 migration (target Q1 2027)** | No public plan yet for StarkGate or bridged tokens. Keep deployment reproducible and the indexer chain-agnostic. |

---

## 4. Approaches considered

### 4.1 Where stock tokens come from
| Option | Trade-off | Decision |
|---|---|---|
| **A. Ondo Global Markets tokens via StarkGate.** Anyone can call `enrollTokenBridge(token)` on Ethereum (verified in contract source). StarkGate then deploys and controls the Starknet token | Real issuer tokens. Plain non-rebasing ERC-20s: dividends and splits are handled by a separate Ondo price multiplier, so a 1:1 copy keeps its value. Hours of work, ~$20 per ticker, and the team holds no keys. **Resolved on a fork (Phase 0):** Ondo's compliance is a deny list; the bridge passes as caller, sender and recipient at block 26580128 | **Primary.** Phase 0 verdict GO on a mainnet fork, Ethereum side ([phase0-result.md](../phase0-result.md)) |
| B. xStocks from Solana via a Hyperlane warp route | Solana balances never rebase, so value is preserved. The Bonk and TRUMP routes from Solana to Starknet already exist. But the route deployer owns its security settings, so ownership must be renounced or timelocked | **Fallback** if A fails |
| C. xStocks from Ethereum via StarkGate | The token rebases (balance = shares × multiplier). Bridged copies would lose dividends and splits, and a reverse split would leave the escrow unable to cover withdrawals | Rejected |
| D. Synthetic stocks | Legal and solvency risk, and the very model we position against | Rejected |
| E. Wait for an issuer partnership | Months away, needs an identified counterparty | Long-term only |

### 4.2 Launch mechanism
| Option | Decision |
|---|---|
| **Direct-to-pool on Ekubo.** Single-sided meme liquidity, so stock pairs need zero seed capital, and pools are routable from block one | **Chosen** |
| Bonding curve, then migration | Rejected |

### 4.3 Stock entry liquidity (USDC ↔ stock)
| Option | Decision |
|---|---|
| **Community LPs provide liquidity directly on Ekubo from their own wallets.** They earn pool fees plus Starkets Points, topped up by Ekubo reward drops funded from the growth budget | **Chosen** |
| Team seeds the pools | Not possible (zero capital) |
| A custodial pre-deposit vault | Rejected: anonymous custodial vaults are the HyperVault rug pattern |
| Market makers | Not available (KYC, cash retainers) |
| Fee-funded vault with milestones (v0.2) | Removed: at ~0.2% of volume, the first $3K milestone needed ~$1.5M of volume. Too slow for day one |

---

## 5. Product design

### 5.1 Core loop
1. **Before launch: Liquidity Week.**
   - Stock tokens are enrolled on StarkGate.
   - Early supporters bridge or buy stock tokens and USDC, then add liquidity to the official `STOCK/USDC` Ekubo pools from their own wallets.
   - They earn Points from day one.
2. **Creator** launches a token in one transaction, picking STRK, USDC, ETH or a live stock as the quote asset.
3. **Trader** pays in whatever they hold. The router buys through `USDC → NVDAon → MEME` in one transaction.
4. **Fees** accrue in the locked meme position, and `collect_fees(token)` splits them exactly as frozen at launch.
5. **Growth budget** funds Ekubo reward drops on stock entry pools, so those pools deepen as volume grows.

### 5.2 Launch parameters (frozen at launch, immutable)
- **Supply:** fixed 1,000,000,000, 18 decimals.
- **Liquidity:** 100% of supply sits single-sided in an Ekubo position from the starting price to the maximum tick. The position NFT is owned by the immutable Launcher, which has no withdraw function.
- **Starting FDV:** about $4–5K equivalent, set per quote asset in the `QuoteRegistry` for future launches.
- **Tax (Ekubo pool fee):** chosen by the creator, 0.3–5% in steps of 0.1%, default 1%. Ekubo fixes a pool's fee in the pool key, so the tax cannot be changed by anyone after launch. It applies to trades through the launch pool, not to transfers.
- **No pool extension,** so every aggregator can route it from block one.
- **Dev buy:** optional, entered in USD, up to 5% of supply, inside the launch transaction.
- **Creator earnings split:** wallet vs buyback & burn of the token, any ratio, frozen at launch.

### 5.3 Fee model (my call; owner to confirm)
Ekubo takes its protocol share (~20%, read from chain). The remainder splits:

| Bucket | Share of post-Ekubo fees | Notes |
|---|---|---|
| Creator side | 50% | The creator splits it at launch between their own wallet and buyback & burn |
| Protocol | 50% | `FeeRouter.distribute()` splits it in two stages (below) |

**Protocol split, two stages, switched automatically on-chain** *(my call)*:

| Stage | Trigger | Buyback & burn | Treasury | Growth / marketing |
|---|---|---|---|---|
| **1 · Build** | From launch | 40% | 35% | 25% |
| **2 · Flywheel** | Once cumulative Treasury inflow reaches a threshold fixed at deploy (e.g. $50K, enough for the audit and ~6 months of operations) | 60% | 20% | 20% |

- The switch is one-way and computed in `FeeRouter`. No admin can trigger or revert it. Progress toward the switch appears on the transparency page.
- Buyback & burn swaps the protocol share into the platform token on Ekubo, with a slippage bound, and burns it.
- On the platform token's own pool, 100% of the protocol share buys back and burns the platform token.
- Growth covers marketing, KOLs, Ekubo reward drops on stock entry pools and gas sponsorship.

**Instant Trading fee** *(my call)*: 0.3% on trades executed through Instant Trading (§5.11), on any Starknet token. It is collected by the `TradeRouter` and split **50% Treasury / 50% Growth**. This second revenue line keeps treasury and marketing healthy while launchpad fees lean toward buyback.

- **Sell-side fees** are paid in MEME. The creator's wallet share goes to the creator. The burn and protocol shares are burned.
- **Stock-paired tokens pay fees in the stock,** so creators of stock-paired tokens earn real stock tokens. This is a core marketing line.
- **After graduation,** half of every bucket deepens that token's locked full-range liquidity.
- **No holder rewards in v1.** The token stays a plain ERC20.

### 5.4 Graduation milestone
A token graduates when its price holds at or above ~17× its launch price, in its own quote asset, across two checks at least 10 minutes apart. Graduation is permanent and shows in the UI as a progress bar, list and celebration moment.

### 5.5 Stock entry liquidity and Points
- **Official pools:** one `STOCK/USDC` Ekubo pool per listed ticker at a fixed fee tier, marked as "official" in the UI and used by the router.
- **Depth target per ticker:** $2–5K in a ±5–10% concentrated range. At that depth a $500 trade moves price roughly 1% or less.
  - Flow is mostly one-way (buying stock to buy memes), so the stock side empties after roughly $1–2.4K of net buying.
  - Arbitrageurs bridging fresh stock in refill it. The UI shows the remaining stock depth per ticker.
- **Points** (off-chain, non-transferable, with no promised value):
  - **Earned by:** stock entry LPs (by depth × time in range), creators and traders.
  - **Public:** shown on a leaderboard.
  - **Wording:** never framed as an investment or a future token entitlement.
- **Listing rule:** a ticker becomes a launch quote asset only when its entry pool has reached a minimum depth (e.g. $2K). Below that it is listed as "warming up" and launches against it are disabled.
- **Day-one target:** 3–5 tickers live, chosen by deepest origin-chain supply and least corporate-action noise (e.g. SPY, NVDA, TSLA, AAPL, COIN).

### 5.6 Anti-snipe and fairness
- The dev buy runs inside the launch transaction.
- **Launch guard,** on by default: no wallet may hold more than 3% of supply for the first 10 minutes. The creator can pick Off, 5, 10 or 30 minutes. The dev buy is exempt.
- The UI says honestly that this slows bots down but does not stop determined multi-wallet snipers.

### 5.7 Onboarding
- **Wallets:** Phantom, MetaMask and EVM wallets, Braavos, Ready, Xverse, and Cartridge Controller (passkeys, session keys).
- **Gas:** AVNU paymaster. Users pay gas in the token they hold. Full sponsorship comes once the growth budget can fund it.
- **Deposits:** cross-chain from Solana and EVM in one flow (provider chosen in Phase 0).
- **Stock entry:**
  - Users who already hold Ondo stock tokens on Ethereum can bridge them in through StarkGate, guided in-app.
  - Everyone else buys through the official entry pools with USDC.

### 5.8 Trading experience
- **Markets:** New, Trending, Top volume, Graduating, Graduated and Stock-paired, live (under 2s from indexed events).
- **Token page:**
  - live chart, trades and holders
  - fee and graduation status
  - creator earnings
  - **stock badge with provenance:** "Ondo Global Markets token · bridged 1:1 via StarkGate · issuer-redeemable on origin chain"
  - market open/closed state
  - deviation from the Pyth reference price, with a warning past ±5%
- **Stocks page:** every listed ticker with entry-pool depth, remaining stock inventory, LP leaderboard and a Points explainer.
- **Profile:** portfolio, PnL, created tokens, claimable fees, Points.
- **Phase 2 integrations:** DexScreener, GeckoTerminal and third-party trading terminals (we build no Telegram bot).

### 5.9 Experience design: brand, launch form, flows

The bar: **calm, exact and fast.** A trader who has never touched Starknet should get from the first screen to a filled trade, or to a live token, without reading a guide. Reference for clarity and pacing: Sent's create page (three short steps plus a live preview). Our version keeps that rhythm and is built around Starknet and stock pairs.

#### 5.9.1 Principles
1. **One decision per row.** Every form row asks one question, shows a sensible default and explains itself in one line. Advanced options stay folded.
2. **Show the money.** Every choice that affects money updates a live preview at once: price, market cap, tax flow, dev-buy share. Nothing important is revealed only after signing.
3. **Guarantees are visible.** "Fixed supply", "liquidity locked forever" and "tax locked forever" are stated as facts with a link to the contract, not as marketing.
4. **USD first.** Amounts are entered and shown in dollars first, with the quote-asset amount underneath. Traders from other chains think in dollars.
5. **Wallet last.** The launch form and the trade panel work before a wallet is connected. Connecting is asked only at the moment of signing.
6. **Density where traders need it, air everywhere else.** Market lists and trade tables are compact. Forms, the token header and empty states breathe.

#### 5.9.2 Launch form (`/launch`)
A single page: three numbered steps on the left, a sticky **Live preview** on the right. A draft is kept in local storage, so a refresh loses nothing.

**Step 1 · Token**
| Field | Behaviour |
|---|---|
| Image | Drag-and-drop or click; square crop; PNG/JPG/GIF/WebP up to 2 MB; pinned to IPFS on launch |
| Name | Up to 32 characters |
| Ticker | `$` prefix is fixed; up to 10 characters; uppercase as you type; warns if the ticker already exists on Starkets (allowed, but flagged) |
| Description | Optional, up to 240 characters with a counter |
| Links | Folded by default: X, Telegram, website |

**Step 2 · Pair & tax**
- **Pair with.** A selector with two groups, each option a card showing logo, name, a type label and live price:
  - **Stocks**: one card per live ticker (`NVDAon`, `SPYon`…), labelled **Stock**, with a gold provenance mark, a market-state dot (open / closed / weekend) and entry depth. Tickers below minimum depth show "Warming up" and cannot be selected (§5.5). In blocked regions the group shows "Not available in your region" and cannot be opened (§7).
  - **Crypto**: `STRK` (labelled **Native**), `USDC` (**Stable**), `ETH` (**Crypto**).
  - One line under the selector explains the consequence: "Your token trades against NVDAon. Fees you earn are paid in NVDAon."
- **Tax.** The Ekubo pool fee *is* the tax, charged on every buy and sell through the launch pool. It is not a transfer tax, so wallets, bridges and aggregators handle the token normally.
  - Preset chips: **1%** (default) · 2% · 3% · 5%, plus *Custom* (0.3–5%, steps of 0.1%).
  - Helper line: "Charged on buys and sells. Locked forever at launch: no one can raise or lower it."
  - Above 3% the helper turns amber: "High taxes reduce trading volume."
  - There is no 0% option, because the creator's and the platform's earnings both come from this fee.
- **Your earnings.** One slider splits the creator side (50% of post-Ekubo fees, §5.3) between **Your wallet** and **Buyback & burn** of the token itself. Three presets sit above it: *Earn* (100/0), *Balanced* (50/50), *Burn* (0/100). The payout wallet defaults to the connected address and can be changed.
- **Launch guard.** Shown as one row, on by default: "Max 3% per wallet for the first 10 minutes · your dev buy is exempt." Options: Off · 5m · 10m · 30m.

**Step 3 · Dev buy & launch**
- An amount in **USD**, with chips: $0 · $25 · $50 · $100 · $250, plus a custom field.
- Underneath, live: the quote-asset amount ("≈ 0.000143 NVDAon"), the share of supply bought ("≈ 2.1% of supply") and the price impact.
- Cap: 5% of supply *(my call)*. The cap is shown as a hint, not as an error after the fact.
- Pay-with selector: any token in the wallet. The router converts it in the same transaction (for example `USDC → NVDAon → $MEME`).
- **Launch button:** full width, primary, labelled with the real cost: "Launch $MEME · free + $50 dev buy". Gas is shown under it in the paying token.
- **Confirm sheet** (one screen, then one signature) restates only what is permanent: supply, pair, tax, earnings split, liquidity locked forever.

**Live preview (sticky)**
- The token card exactly as it will appear in the markets list.
- **Supply:** 1,000,000,000 · fixed · no mint function.
- **Liquidity:** 100% in the Ekubo pool · **locked forever**, with the line: "The launcher contract has no withdraw function." It links to the verified contract.
- **Opening price** and **opening market cap**, in USD and in the quote asset.
- **Graduation target:** market cap at ~17× (§5.4).
- **Fee flow per $1,000 traded:** a single stacked bar with exact amounts. At a 1% tax: Ekubo $2.00 · Your wallet $2.00 · Burn $2.00 · Platform $4.00.
- **Dev buy:** USD, tokens, % of supply.
- Footer facts: "Fixed supply · Liquidity locked forever · Tax locked forever · No transfer tax".

**After launch**
- A success screen with the token card, contract address (copy), links to the token page and explorer, a share-to-X card and a "Buy more" quick action.
- The token page shows a "Just launched" state until its first external trade.

**Mobile:** the steps stack in one column. The preview collapses into a sticky bottom bar ("Opening mcap $4.5K · Tax 1% · Preview") that expands into a sheet.

#### 5.9.3 Trade flow
**From the first screen to a filled buy, in four steps:** open site → tap a token → tap a preset amount → sign once (or no signature with Instant Trading).

- **Home is the market.** No marketing hero blocks the list:
  - A slim header line ("Memecoins priced in real stocks. On Starknet.") with two buttons: **Launch** and **Explore**.
  - A thin ticker tape of live stock tokens: price, change and market-state dot.
  - The live market list below, with filters: Trending · New · Graduating · Graduated · Stock-paired, and pair chips (All · Stocks · STRK · USDC · ETH).
  - Each market card has an inline **quick-buy** button using the user's preset.
- **Token page:**
  - **Header:** image, name, ticker, pair badge (stock badges carry the provenance line from §5.8), creator, contract copy. Below it a row of four facts: market cap · price · 24h volume · tax.
  - **Trust chips:** "Liquidity locked forever" · "Tax locked forever" · "No transfer tax" · "Fixed supply".
  - **Graduation bar,** then the chart, then tabs: Trades · Holders · Earnings & burns.
  - **Trade panel** sticky on the right (bottom sheet on mobile).
- **Trade panel:**
  - Buy / Sell segmented control.
  - **Pay with:** defaults to the token the user holds most of. Routing through the stock pair is automatic and never asked about.
  - Amount in USD with preset chips (editable, saved per user). Sells use 25% · 50% · 100% of position.
  - **One summary line:** "You get ≈ 1.24M $MEME · impact 0.8%". Everything else (minimum received, tax, route, gas) sits in a folded *Details* row.
  - Slippage: *Auto* by default; manual 1% · 3% · 5%.
  - Primary button labelled with the action and amount: "Buy $MEME · $50".
  - An **Instant Trading** switch at the top of the panel. When on, the button reads "Instant buy" and trades go through without wallet popups (§5.11).
- **Stock market state.** When the reference market is closed, a quiet line on stock-paired pages reads: "NYSE closed · stock token trades 24/7 · price may drift from last close". Past ±5% deviation from the reference price it becomes an amber warning (§5.8).
- **Feedback:**
  - After submission the button shows progress inline ("Confirming…").
  - A filled trade shows a toast with the amount and a link to the explorer.
  - Errors say what happened and what to do ("Price moved more than 3%. Try again or raise slippage.").
  - No modal stacks.

#### 5.9.4 Visual system
**Mood.** Dark, deep and quiet, like a well-lit trading floor at night. The interface recedes; prices, tickers and the creator's artwork carry the colour.

**Colour (dark theme; light theme in Phase 2)**
| Role | Token | Value |
|---|---|---|
| Background | `bg` | `#07080B` |
| Surface 1 / 2 / 3 | `surface-1/2/3` | `#0D0F14` / `#12151C` / `#181C25` |
| Hairline | `line` | `rgba(255,255,255,0.07)`; `0.12` on hover |
| Text primary / secondary / muted | `fg-1/2/3` | `#F2F4F8` / `#A6ACB8` / `#6B7180` |
| Accent (brand) | `accent` | `#8B9CFF` (soft periwinkle) |
| Up / buy | `up` | `#2ED18A` |
| Down / sell | `down` | `#FF5D6C` |
| Warning | `warn` | `#F2B544` |
| Stock provenance | `stock` | `#E2C27D` (muted gold), used only to mark real stock assets |

- **One accent.** The accent appears in the primary button, focus rings, active tabs and selected chips. Green and red mean only up and down. Gold means only "real stock asset". No colour is reused for a second meaning.
- **One gradient, used three times.** `#8B9CFF → #B79CFF` at a 135° angle, only on: the primary button fill, the graduation bar fill and a single low-opacity glow (≤ 12%) behind the landing header. Never on text, cards or backgrounds of lists.
- **Contrast:** body text meets WCAG AA on every surface. Up/down are never the only signal: arrows and signs always accompany the colour.
- Final hue values are tuned to the Starkets logo once it is drawn. The mark must not reuse Starknet's logo or colours, so it never reads as an official StarkWare product.

**Typography**
- **Geist** for the interface; **Geist Mono** for prices, amounts, tickers, addresses and tables, with tabular figures so columns never jitter.
- Scale (px): 12 · 13 · 14 (base) · 16 · 20 · 28 · 40. Display sizes (56) are reserved for the landing header only.
- Weights: 400 and 500 for the interface, 600 for headings. No bold-italic, no all-caps paragraphs. Small uppercase labels (11px, +0.08em tracking) are used only for section eyebrows and table headers.
- Numbers are right-aligned in tables, abbreviated consistently (`$4.52K`, `1.24M`) and never show more than four significant decimals in lists.

**Shape, depth and icons**
- Radii: 10px (inputs, chips) · 16px (cards) · 24px (panels and sheets) · full (buttons and pills).
- **Panels** (launch steps, live preview, trade panel) use a nested frame: a faint outer shell with a hairline and a 4px inset holding the inner surface, with a 1px top highlight. List rows and table cells stay flat.
- Depth comes from surface steps and hairlines, not dark drop shadows.
- Icons: Phosphor, *Light* weight, 20px grid. One icon set only.

**Motion**
- Easing `cubic-bezier(0.32, 0.72, 0, 1)`. 160ms for hovers and presses, 240ms for panels and sheets, 400ms for page-level reveals.
- Price changes flash the background of the changed cell for 600ms (up or down colour at 12% opacity). No bouncing numbers.
- Buttons press to `scale(0.98)`. New trades slide into the trades table from the top.
- Only `transform` and `opacity` animate. Blur is used only on the fixed header and on sheets.
- `prefers-reduced-motion` turns all of this into instant state changes.

**Layout**
- 12-column grid, max content width 1320px, 24px gutters, 8px spacing base.
- The header is a floating bar inset from the page edges, not glued edge to edge. It holds the logo, Explore · Launch · Stocks · Portfolio · Agents, search, and the wallet button.
- Token page: chart and tabs take 8 columns, the trade panel 4. Launch page: form 7, preview 5.
- Below 768px everything stacks to a single column with 16px side padding; the trade panel and the preview become bottom sheets.

#### 5.9.5 Copy
- **Voice:** short, plain, confident. Write as an exchange would, not as a meme account.
- **Sentence case** everywhere. Buttons are verbs with an object: "Launch token", "Buy $MEME", "Add liquidity".
- **Plain words first.** "Tax", not "pool fee tier". "Locked forever", not "permanently non-custodial LP". Technical terms appear in tooltips and docs.
- **Numbers always carry units.** USD first, the native amount secondary.
- **No exclamation marks, no emoji in the interface, no hype adjectives.** Banned in product copy: *revolutionary, seamless, unleash, moon, guaranteed, dividend, shares, profit, yield* (the last five also for legal reasons, §7).
- **Empty states** say what to do next: "No trades yet. Be the first: buy with $10."
- **Errors** name the cause and the fix in one sentence.

### 5.10 Platform token
- **Launch:** a fair launch on Starkets itself on launch day, through the same Launcher and rules as every creator. This is the platform's first proof that the launchpad works.
- **Pair:** STRK or USDC, **never a stock**. Stock-paired markets are geoblocked for the US, Canada, the UK and the EU, and the platform token must be tradable everywhere the site is.
- **Supply:** fixed. Burns come only from the buyback flows in §5.3.
- **Rights:** none beyond holding. No voting, no revenue share, no yield.
- **Wording:** always "buyback & burn". Never "dividend", "profit" or a price promise.
- **Team allocation:** none beyond an optional dev buy in the launch transaction, visible on-chain like any creator's. *(Owner to confirm.)*

### 5.11 Instant Trading (bot-grade terminal on the website)
Starknet has no Telegram trading bots, and every Starknet launchpad still needs a wallet popup for each trade. Instant Trading brings bot speed into the web app without custody.

- **Enable once:** the user approves a **session key** scoped by policy:
  - allowed contracts: `TradeRouter` only
  - allowed methods: buy and sell only
  - spend cap per day (user-set, e.g. $200)
  - expiry (user-set, e.g. 7 days)
  - revocable at any time
- **Key storage:** the key lives in the browser (IndexedDB, non-extractable WebCrypto where possible) for click-trading. Users who want server-side orders (TP/SL, limits) can opt in to share a separate, tighter-scoped order key with the keeper.
- **One-click trades:** quick-buy presets (e.g. 0.1 / 0.5 / 1 / custom, in the user's chosen currency) on every market card and token page. Sells as % of position. Confirmation in ~1.5s using pre-confirmations.
- **Orders:**
  - take-profit and stop-loss ladders
  - limit buys and sells
  - Executed by the order keeper through the user's order key. Funds never leave the user's account except through a trade the user has authorised.
- **Terminal views:**
  - live portfolio with real-time PnL
  - shareable PnL cards (brand-styled images for X)
  - wallet tracker: follow addresses and see their trades live
- **Safety:**
  - Policies are enforced by the account contract, not by our server.
  - A compromised server can at most trade within the caps of keys that users shared with it, and cannot withdraw.
- **Wallet support:**
  - Cartridge Controller for native session keys.
  - Braavos, Ready and other wallets where session-key standards (SNIP) allow.
  - Users on wallets without session keys fall back to normal signing.

### 5.12 Agent Kit (for users' own AI agents)
Users plug Starkets into their own AI agents (assistants, custom bots). Their agents can then research, trade and launch on their behalf.

| Component | What it is |
|---|---|
| **TypeScript SDK** (`@starkets/sdk` on npm) | Typed client for markets, quotes, buy/sell, launch, positions and orders. Works with a session key or a full signer |
| **MCP server** (`@starkets/mcp`) | Exposes the same capabilities as MCP tools (`list_markets`, `get_token`, `quote`, `buy`, `sell`, `launch_token`, `get_positions`, `place_order`), so any MCP-capable agent can use Starkets |
| **Agent Skill** | An installable skill package (instructions plus scripts) that teaches agents the platform's rules, safety limits and best practices, and wraps the SDK/MCP |
| **REST + WebSocket API** | Public read endpoints (markets, OHLC, trades) and authenticated write endpoints for agents |

- **Agent safety model:** an agent never receives a user's full key. It gets an **agent session key** with the same scoped policies as Instant Trading (contracts, methods, caps, expiry), issued from the web app's "Connect an agent" screen.
- **Launch by agent:** agents can call `launch_token` within their caps. Launches by agents carry an on-chain "launched via agent" flag shown in the UI.
- **Docs:** a dedicated `/agents` page with copy-paste install snippets for MCP clients and the skill.

---

## 6. Technical architecture

### 6.1 On-chain contracts (Cairo, Starknet)
| Contract | Responsibility | Upgradeable? |
|---|---|---|
| `Launcher` | Deploys token, creates Ekubo pool, deposits single-sided liquidity, holds position NFTs, dev buy, anti-snipe window, `collect_fees`, `poke_graduation`, graduation deepening | **No** |
| `Token` | Fixed-supply OpenZeppelin ERC20 with `burn`, the launch-guard hook (3% cap for 0/5/10/30 min) and a built-in unlimited allowance for `TradeRouter`, so Instant Trading session keys can sell without an `approve` call. `TradeRouter` only ever pulls from its own caller | No |
| `QuoteRegistry` | Allowlist of quote assets and per-asset launch config, for **future** launches only. Changes pass a 72-hour public timelock | Config only, no custody |
| `FeeRouter` | `distribute()` applies the two-stage split, executes buyback & burn of the platform token, pays Treasury and Growth | No |
| `TradeRouter` | Multi-hop buy/sell through Ekubo/AVNU with slippage bounds; charges the 0.3% Instant Trading fee; the only target session keys may call | No |

**No upgradeable contract holds funds.** Removing the vault removes the only upgradeable contract from v0.2. The admin is a brand-controlled multisig that can only edit the `QuoteRegistry` (behind the timelock) and receive treasury and growth funds.

**No admin switch can touch a live token.** Every parameter is frozen at launch or hard-coded with an automatic expiry.

Guiding rules:
- Reuse Ekubo's audited core and positions.
- No function may move user funds or launch liquidity.
- Use `u256` for all amount math.

### 6.2 Off-chain
- **Indexer:** Launcher, Token and Ekubo `Swapped` / position events. Choose between Ekubo's open-source indexer, Apibara or a custom RPC poller in Phase 0.
- **API and push:** markets, OHLC, trades, holders, leaderboards, Points ledger.
- **Frontend:** Next.js / React, starknet.js v10, Starkzap or starknet-react, AVNU paymaster SDK, Pyth reads.
- **Metadata:** IPFS or Arweave, with the hash stored on-chain.
- **Keepers:** `collect_fees`, `distribute`, `poke_graduation`, and Ekubo reward-drop funding, all permissionless where possible.
- **Order keeper:** watches prices and executes TP/SL and limit orders with users' opt-in order keys.
- **Agent Kit:** SDK, MCP server and skill package in the same monorepo, published to npm under the brand.
- **Hosting:** anonymous and zero-cost to start; every account is under the brand.

### 6.3 Security strategy under zero budget
1. Small custom surface and an immutable Launcher.
2. Starknet Foundry tests with fuzzing, plus mainnet-fork tests against real Ekubo and real bridged stock tokens.
3. Open-source contracts, verified on Voyager.
4. Free automated review passes.
5. **The first treasury spend is a professional audit**, then a bug bounty.

### 6.4 Stock token sourcing and risk containment
**Phase 0 gate (must pass before build).** Verdict: GO on a pinned mainnet fork for SPY, NVDA, TSLA, AAPL and COIN; the L2 side and live enrollment are still unproven. Details in [phase0-result.md](../phase0-result.md).
1. **Ondo compliance fork test.** On an Ethereum mainnet fork, deposit an Ondo GM token (e.g. NVDAon `0x2d1f…bdee`) into StarkGate. If the compliance check rejects the bridge as caller or recipient, switch to path B (Hyperlane + Solana xStocks).
2. **Enrollment status.** Query StarkGate `getBridge(token)` for each candidate ticker to confirm it is not already enrolled or blocked.
3. **Ticker selection.** Collect Ondo addresses per ticker. Prefer tickers with 24/7 mint and redeem and the deepest origin-chain liquidity.
4. **Withdraw round-trip.** Confirm a Starknet → Ethereum withdrawal works, so arbitrageurs can close price gaps.

**Containment of issuer freeze or burn risk:**
- Every stock badge states the issuer, the bridge and that issuer controls apply.
- If a stock token is paused or its escrow frozen, the `QuoteRegistry` (after its timelock) stops **new** launches against it, and the UI flags every affected market. Existing pools remain as they are: immutable, and never touched by the protocol.

**Selection rule:** only canonical issuer tokens moved by a canonical or ownership-renounced lock-and-mint bridge. Never a wrapper or bridge we control.

### 6.5 Starknet L1 readiness
**Owner decision: launch liquidity stays locked forever, with no migration escape hatch.** Track StarkWare's guidance on StarkGate and bridged tokens. Keep deployment reproducible and the indexer chain-agnostic. Redeploy the factory for new launches as needed.

---

## 7. Compliance posture (not legal advice)
- **Two-tier geoblocking (owner decision):**
  - **Whole site:** blocked only for sanctioned jurisdictions.
  - **Stock-paired markets, stock entry pools, the Stocks page and stock routing:** blocked for the US, Canada, the UK, the EU and any jurisdiction the issuer excludes. Crypto-paired memecoins stay available.
  - The country lists are config, to be refined after legal input.
- Terms acceptance on first visit (age, eligibility, risk), with no personal data collected.
- **Moderation:**
  - Launching on-chain stays permissionless.
  - The web app may hide or flag impersonation, illegal content and scams.
  - The launch form warns on names matching listed stocks or companies.
- **Wording:**
  - Say "stock tokens issued by Ondo Global Markets". Never say "shares" or "own NVIDIA".
  - Starkets is not the issuer, broker or custodian.
- **Points** are described as a non-transferable loyalty score with no promised value.

---

## 8. Phases

| Phase | Scope | Exit criterion |
|---|---|---|
| **0 · Gate & spikes** | Ondo fork test and enrollment checks (§6.4); Hyperlane fallback check if needed; cross-chain deposit choice; indexer choice; Ekubo single-sided launch on Sepolia | Stock path green-lit with a named bridge and tickers |
| **1 · Build** | Contracts (Launcher, Token, QuoteRegistry, FeeRouter, TradeRouter), indexer, API, web app with Instant Trading, order keeper, Agent Kit (SDK, MCP, skill), Points ledger, geoblocking, onboarding | Feature-complete on Sepolia, fork-tested on mainnet |
| **2 · Liquidity Week & launch** | Enroll tickers on StarkGate, open the official entry pools, run the LP Points campaign, deploy mainnet, go live with stock and crypto pairs | ≥3 tickers at minimum depth, first stock-paired launches trading |
| **3 · Scale** | Audit, bug bounty, more tickers, reward drops, listings, gas sponsorship, L1 migration | Highest-volume launchpad on Starknet |

---

## 9. Decided vs left to the builder

**Decided by the owner**
- The launchpad is the product.
- Brand-only identity, English for a global audience, maximum quality.
- Target user: memecoin traders, including those arriving from other chains.
- Stocks as the trading pair, **live from launch day**.
- Real issuer stock tokens, never synthetic.
- Zero upfront capital.
- Protocol fees go to "other things" (treasury and growth), not to buying stock.
- Direct-to-pool launches on Ekubo.
- Launch liquidity locked forever, with no migration escape hatch.
- Two-tier geoblocking.
- A platform token with automatic buyback & burn from volume.
- Bot-grade trading built into the website. No Telegram bot.
- An Agent Kit (SDK, MCP, skill, API) for users' own AI agents.
- Engineering: micro commits under the brand identity only, with no other authors or trailers.

**My calls (owner to confirm)**
- Two-stage protocol split (40/35/25, then 60/20/20 after a $50K treasury threshold).
- A 0.3% Instant Trading fee, split 50% Treasury and 50% Growth.
- The platform token is paired with STRK or USDC and has no team allocation beyond an optional dev buy.
- Ondo GM via StarkGate as the primary stock path, with Hyperlane + Solana xStocks as the fallback.
- Community LP entry liquidity with Points and growth-funded Ekubo reward drops. No custodial vault.
- Creator-set tax of 0.3–5% (default 1%), locked forever. Post-Ekubo split 50% creator side and 50% protocol.
- Dev buy capped at 5% of supply.
- Visual system in §5.9.4 (palette, Geist / Geist Mono, one accent, one gradient).
- 3% wallet cap for 10 minutes; graduation at ~17× held for 10 minutes, measured in the quote asset.
- Sell-side fees: the creator's share to the creator, everything else burned. No holder rewards in v1.
- `QuoteRegistry` changes behind a 72h timelock. No upgradeable contract holds funds.
- A ticker goes live for launches only at minimum entry depth (e.g. $2K).
- Day-one gas is paid in the held token.
- A moderation list and impersonation warnings.

**Left to the builder**
- Indexer, deposit provider and wallet-kit selection (Phase 0).
- Cairo interfaces, storage and events.
- Frontend architecture and component implementation, within §5.9.
- Keepers, the Points ledger implementation and hosting, within the anonymity constraint.

---

## 10. Open questions for the owner
1. ~~Brand name~~ **Starkets** (locked). Still open: register `starkets.fun` (plus `.xyz`/`.app` as defensive buys) and X `@starketsfun`; a brand email for git identity.
2. Day-one tickers: SPY, NVDA, TSLA, AAPL, COIN (confirmed bridgeable by Phase 0; the §6.4 item 3 selection criteria are not yet checked; see [phase0-result.md](../phase0-result.md)).
3. Final country lists for both geoblocking tiers, after legal input.
4. Confirm the fee model in §5.3.
5. Confirm the ~$100 of gas for ticker enrollment and deployment as an acceptable exception to "zero capital".
