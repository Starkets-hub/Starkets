# Indexer and API Implementation Plan

**Goal:** Index every Starkets launch, trade, transfer, fee and graduation from Starknet and serve them to the web app and to agents. That means markets, token pages, OHLC, trades, holders, earnings, stocks, Points and protocol transparency, over REST and WebSocket, behind two-tier geoblocking.

**Architecture:**
- A TypeScript pnpm workspace at the repository root, with four units:
  - `@starkets/chain`: network config, event decoders and Ekubo math. These are pure, and the SDK in Plan 5 reuses them.
  - `@starkets/db`: Drizzle schema and queries on PostgreSQL.
  - `apps/indexer`: an RPC poller with handlers and the Points job.
  - `apps/api`: Hono, with REST, WebSocket and the geo edge.
- The indexer is a custom `starknet_getEvents` poller. This settles the "indexer choice" in spec §8 Phase 0. It needs no vendor account, costs nothing, and it is chain-agnostic, as spec §3 and §6.5 ask. Switching networks or redeploying means editing one config file.
- Raw events are stored with their block, and every derived table can be rebuilt from them. That is how restarts and reorgs stay exact.
- The indexer signals new data with Postgres `NOTIFY`. The API pushes it to WebSocket subscribers.

**Tech Stack:**
- Runtime and language: Node 22 LTS, pnpm 10 workspace, TypeScript (strict, ESM).
- Libraries: starknet.js (latest stable major), Drizzle ORM and drizzle-kit, the `postgres` driver in production, PGlite for tests, Hono with `@hono/zod-openapi` and `@hono/node-ws`, and zod.
- Tooling: Vitest and Biome.

**Spec:** `docs/specs/2026-12-07-starknet-stock-launchpad-design.md`, sections §3, §5.3–§5.5, §5.8, §5.9.3, §5.10, §5.12 (read API), §6.2, §6.5 and §7.

## Global Constraints

- **Git:** same rules as Plans 0–1. Brand identity only, micro commits, no other authors or trailers.
- **Language:** all code, comments, docs, API copy and error messages are in English.
- **Money math is exact.** On-chain amounts (u256) travel as `bigint` in TypeScript, as `numeric(78,0)` in Postgres and as decimal **strings** in JSON.
  - Prices and USD values are fixed-point `bigint` scaled by `RAY = 10^27`. They are rendered as decimal strings with at most 27 fractional digits.
  - `number` is allowed only for display-only estimates: tick→sqrt conversion, depth and Points. A comment at the call site must say so.
- **Pin dependencies.** Use exact versions (no `^`) in every `package.json` and commit `pnpm-lock.yaml`.
- **No secrets in the repo.** RPC URLs and the database URL come from env (`.env.example` lists every variable with a keyless public default where one exists).
- **Points wording.** Points are "a non-transferable loyalty score with no promised value". These words are banned in API fields, copy and docs: *reward, yield, airdrop, dividend, profit, shares, guaranteed* (spec §5.9.5, §7).
- **Stock wording.** Stock assets are "stock tokens issued by Ondo Global Markets", with provenance line "Ondo Global Markets token · bridged 1:1 via StarkGate · issuer-redeemable on origin chain" (spec §5.8).
- **Contract facts the indexer relies on** (Plan 1 and its post-review amendments):
  - Total supply is `1_000_000_000 * 10^18`.
  - `GRAD_TICK_DELTA` is `2833215`.
  - Pool tick spacing is `1000`.
  - Price = `1.000001^tick` = token1/token0 in raw units.
  - The Ekubo `sqrt_ratio` is `u256` with 128 fractional bits.
  - Creator fees are credited by `collect` and paid by `claim`. Fee wallets are rotatable (`FeeWalletsUpdated`).
- **Ekubo Core event layouts** (felts in `data`, verified on the Sepolia smoke-launch receipt; key 0 is the selector):
  - `PoolInitialized`: 9 felts = `pool_key` (5) · `initial_tick` i129 (2) · `sqrt_ratio` u256 (2).
  - `PositionUpdated`: 17 felts = `locker` · `pool_key` (5) · `salt` (= position id for Positions) · `bounds` (4) · `liquidity_delta` i129 (2) · `delta` (4).
  - `Swapped`: 21 felts = `locker` · `pool_key` (5) · `params` (amount i129, `is_token1`, `sqrt_ratio_limit` u256, `skip_ahead`) (6) · `delta` (4) · `sqrt_ratio_after` u256 (2) · `tick_after` i129 (2) · `liquidity_after` (1).
  - `i129` is `(mag, sign)`. A delta is from the pool's side: positive = paid into the pool.
- **Deployment:** Sepolia addresses come from `contracts/deployments/sepolia.json` (deployment block `19315977`). The RPC default is `https://starknet-sepolia.drpc.org`. Mainnet has no Starkets deployment yet, and the indexer refuses to start without one.
- **Geoblocking (spec §7, the lists are config):**
  - Tier `site`: sanctioned countries `CU, IR, KP, SY`.
  - Tier `stocks`: `US, CA, GB` plus EU-27 `AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE`.
  - The country comes only from the `CF-IPCountry` header, and only when `TRUST_CF_HEADER=true`.

## Review Focus

1. **Restart or reorg in the middle of a block range.** A trade, transfer, claim or Points row must never be counted twice or lost. Every insert is keyed by `(block_number, tx_hash, event_index)`, and rollback deletes rows above the fork block, then rebuilds that range. Task 5 kills the indexer mid-batch and replays it, then forks the chain at a block. Both runs must end with identical table contents.
2. **The public RPC is slow, rate-limited or down.** The indexer backs off and never skips a block. The API keeps serving, and every response says how stale it is (`meta.indexed_block`, `meta.lag_seconds`). `/v1/health` turns `degraded` past 30 s of lag. Tasks 5 and 10 cover this.
3. **A visitor in a restricted country.** They may open a stock-paired token URL directly, subscribe to its WebSocket channel, or arrive with no country header at all. All of these get `451` with a plain message. Market lists silently exclude stock-paired markets for them. An unknown country fails *closed* for the stock tier and *open* for the site tier. Task 11 covers this.
4. **Huge and tiny numbers.** This covers a 10^30-wei amount, a meme priced at 10^-12 USD, and a `u256` above 2^128. JSON must carry exact decimal strings, never floats and never `1e-12`. Tasks 3, 6 and 10 assert round-trips.
5. **Sparse or abusive chart queries.** Hours without trades must return gap-filled candles that carry the previous close. A `from` later than `to`, a range above 1500 candles or an unknown interval must return `400`, never a timeout. Task 10 covers this.

## File structure

```
package.json, pnpm-workspace.yaml, biome.json, tsconfig.base.json, .env.example
packages/chain/src/
  networks.ts      network config: RPC, addresses, quotes, stocks, reference pools
  selectors.ts     event selectors
  decode.ts        felt readers (u256, i129, bool, address, ByteArray) + one decoder per event
  ekubo-math.ts    sqrt_ratio/tick → price, liquidity → token amounts, graduation progress
  fixed.ts         RAY fixed-point helpers and decimal-string formatting
packages/chain/test/fixtures/sepolia/*.json   captured receipts
packages/db/src/schema.ts, src/client.ts, src/queries/*.ts, drizzle/ (migrations)
apps/indexer/src/
  rpc.ts           JSON-RPC client with backoff
  poller.ts        cursor, ranges, reorg detection, rollback
  handlers/*.ts    launcher, ekubo, token, fee-router, trade-router, quote-registry
  prices.ts        quote USD, stock reference (Pyth Hermes), market state
  calendar.ts      NYSE sessions
  metadata.ts      metadata fetch and sanitising
  points.ts        Points epochs
  main.ts
apps/api/src/
  app.ts, routes/*.ts, geo.ts, stream.ts, openapi.ts, main.ts
apps/api/openapi.json   generated, committed (Plans 3 and 5 build against it)
```

---

### Task 1: Workspace and network config

**Files:** create the root workspace files listed above, plus `packages/chain/{package.json,src/networks.ts,src/fixed.ts}` and `packages/chain/test/{networks,fixed}.test.ts`. Modify `.gitignore` (add `node_modules/`, `dist/`, `.pglite/`) and `README.md` (a "TypeScript services" section: `pnpm install`, `pnpm test`, `pnpm lint`).

**Interfaces (produces):**
- `type NetworkName = 'sepolia' | 'mainnet'`
- `interface QuoteAsset { address: string; symbol: string; decimals: number; kind: 'crypto' | 'stock'; usd: { source: 'usdc' } | { source: 'pool'; poolKey: PoolKey } | { source: 'fixed'; priceRay: bigint } }`
- `interface StockAsset extends QuoteAsset { kind: 'stock'; ticker: string; issuerName: string; entryPool: PoolKey; pythFeedId: string; referenceMultiplier: string; fullName: string }`
- `interface Network { name; rpcUrl; deploymentBlock: number; launcher; quoteRegistry; feeRouter; tradeRouter; ekubo: { core; positions; positionsNft; router }; quotes: QuoteAsset[]; stocks: StockAsset[] }`
- `loadNetwork(name: NetworkName, env: Record<string,string|undefined>): Network`
- `PoolKey { token0; token1; fee: bigint; tickSpacing: bigint; extension: string }`
- `poolId(k: PoolKey): string`: a stable hex hash of the five fields.
- `fixed.ts` exports `RAY`, `mulDiv(a,b,c)` (floor), `toDecimalString(v: bigint, scale: bigint): string`, and `fromDecimalString(s, scale): bigint`.

**Values:**
- **Sepolia**
  - Contract addresses come from `contracts/deployments/sepolia.json` (read at build time) and the Ekubo Sepolia addresses in `contracts/scripts/deploy_sepolia.sh`.
  - The Positions NFT is `0x04afc78d6fec3b122fc1f60276f074e557749df1a77a93416451be72c435120f`.
  - Quotes are STRK (18), USDC `0x0512feAc6339Ff7889822cb5aA2a86C848e9D392bB0E3E237C008674feeD8343` (6) and ETH `0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7` (18).
  - STRK and ETH USD use `fixed`, because Sepolia has no Ekubo USDC pools. Default to `0.0595` and `1469.27`, each overridable by env, and say so in a comment.
  - `stocks: []`.
- **Mainnet:** Ekubo addresses from Plan 1's Global Constraints, USDC `0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb`, STRK/ETH USD via their official USDC pools (`source: 'pool'`) and `launcher: null`.
- **Mainnet stocks:** SPYon, NVDAon, TSLAon, AAPLon and COINon, with their L2 addresses left `null` until enrolled.
  - `fullName` carries the untruncated issuer name (Phase 0 found SPYon's L2 name cut to 31 bytes).
  - `pythFeedId` is looked up on Hermes `GET /v2/price_feeds?query=<TICKER>&asset_type=equity` and pinned, with the source URL in a comment.
  - `referenceMultiplier` is `"1"`.

- [ ] **Step 1: Write failing tests**
  - `loadNetwork('sepolia', {})` returns the deployment addresses. Its `deploymentBlock` is `19315977`.
  - `loadNetwork('mainnet', {})` throws `'mainnet has no Starkets deployment'`.
  - The env `STARKETS_STRK_USD=0.07` overrides the fixed price.
  - `poolId` is stable and sensitive to `fee`.
  - `toDecimalString(1n, RAY) === '0.000000000000000000000000001'`, and `toDecimalString(10n**57n, RAY) === '1000000000000000000000000000000'`.
  - A `fromDecimalString` round-trip holds.
- [ ] **Step 2: Run** `pnpm --filter @starkets/chain test`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement** the workspace and `networks.ts` / `fixed.ts`.
- [ ] **Step 4: Run** `pnpm install && pnpm test && pnpm lint`. Expected: PASS, lint clean.
- [ ] **Step 5: Commit** in two parts: `chore: TypeScript workspace` and `feat(chain): network config and fixed-point helpers`.

### Task 2: Event decoders with captured fixtures

**Files:**
- Create `packages/chain/src/{selectors,decode}.ts`.
- Create `packages/chain/scripts/capture-fixtures.ts`.
- Create the fixtures `packages/chain/test/fixtures/sepolia/{launch,buy,sell,collect,claim}.json`.
- Create the test `packages/chain/test/decode.test.ts`.

**Interfaces (produces):**
- `type DecodedEvent` is a tagged union, `{ kind, ...fields }`, with these kinds:
  - **Launcher:** `TokenLaunched`, `FeesCollected`, `Claimed`, `GradArmed`, `GradReset`, `Graduated`
  - **FeeRouter:** `Notified`, `Split`, `StageAdvanced`, `ProtocolConverted`, `BuybackBurned`, `FeeWalletsUpdated`
  - **TradeRouter:** `TradeRouterSwapped`
  - **QuoteRegistry:** `QuoteProposed`, `QuoteExecuted`, `QuoteCancelled`, `QuoteEnabled`
  - **ERC20:** `Transfer`
  - **ERC721:** `NftTransfer`
  - **Ekubo Core:** `PoolInitialized`, `PositionUpdated`, `EkuboSwapped`
- Every amount field is a `bigint`, every address is a 0x-prefixed 64-hex lowercase string, and every i129 is a signed `bigint`.
- `decodeEvent(ev: { from_address; keys: string[]; data: string[] }, ctx: { network: Network; isLaunchToken(a: string): boolean }): DecodedEvent | null`. It returns `null` for events this system does not track and throws `DecodeError` on a known selector whose length is wrong.
- Field names follow the Cairo structs exactly, in camelCase. `TokenLaunched` adds `memeIsToken0`, `devBuyOut` and `viaAgent`, and its key fields are `token` and `creator`.

- [ ] **Step 1: Capture fixtures.** `pnpm --filter @starkets/chain capture` fetches the receipts of the five smoke transactions listed in the body of commit `81a141d` (`git show -s 81a141d`): launch `0x0781b2…`, buy `0x019d6c…`, sell `0x01ffb1…`, collect `0x02dece…`, claim `0x03f42e…`. Copy the full hashes from that commit body. It writes them as JSON.
- [ ] **Step 2: Write failing tests** against the fixtures:
  - The launch receipt decodes to exactly one each of `TokenLaunched`, `PoolInitialized`, `PositionUpdated` and `EkuboSwapped`, plus ERC20 `Transfer` events.
    - `TokenLaunched.token === '0x074d3c3a5dee5d336313fdbaa055091fec5bd76374818d68187c551276d0f3d4'`
    - `positionId === 11418n`
    - `taxBps === 100`
    - `guardSeconds === 600n`
    - `memeIsToken0 === false`
    - `initialTick === 9490000n`
  - `PositionUpdated.salt === 11418n`.
  - The buy receipt has a `TradeRouterSwapped` whose `tokenIn` is STRK and whose `amountIn === 500000000000000000n`.
  - The claim receipt has `Claimed` with the deployer as `payoutWallet`.
  - A truncated `Swapped` (20 felts) throws `DecodeError`.
  - An unrelated selector returns `null`.
- [ ] **Step 3: Run** `pnpm --filter @starkets/chain test decode`. Expected: FAIL.
- [ ] **Step 4: Implement** `selectors.ts` (starknet.js `hash.getSelectorFromName`) and `decode.ts`. Read the felts sequentially through a cursor, and fail on leftover felts.
- [ ] **Step 5: Run** the tests. Expected: PASS.
- [ ] **Step 6: Commit** `feat(chain): decode Starkets and Ekubo events` and `test(chain): Sepolia smoke-launch fixtures`.

### Task 3: Ekubo price and depth math

**Files:** create `packages/chain/src/ekubo-math.ts` and its test `packages/chain/test/ekubo-math.test.ts`.

**Interfaces (produces):**
- `priceRayFromSqrtRatio(sqrtRatio: bigint, dec0: number, dec1: number): bigint`: token1 per token0 in whole units, RAY-scaled, exact floor of `sqrt² · 10^dec0 · RAY / (2^256 · 10^dec1)`.
- `memePriceRay(sqrtRatio, memeIsToken0, memeDec, quoteDec): bigint`: quote per meme.
- `tickToSqrtRatio(tick: bigint): bigint`: display-only, via `number`, documented.
- `amountsInRange(liquidity: bigint, sqrtLower, sqrtUpper, sqrtCurrent): { amount0: bigint; amount1: bigint }`: the Uniswap-v3/Ekubo formulas, floored.
- `graduationProgress(initialTick, currentTick, memeIsToken0): number`: 0..1, clamped. The meme price rises when the tick moves up for token0 and down for token1, and the target is `GRAD_TICK_DELTA = 2833215` ticks.

- [ ] **Step 1: Write failing tests:**
  - A sqrt ratio of `2^128` with equal decimals gives price `RAY`.
  - The same ratio with `dec0=18, dec1=6` gives `RAY * 10^12`.
  - For the smoke launch (STRK token0 18 decimals, meme token1 18 decimals), the `memePriceRay` at `tickToSqrtRatio(9490000n)` lies within 1e-6 relative of `1/1.000001^9490000`.
  - `amountsInRange` with `sqrtCurrent` below the range gives only `amount0`, above the range gives only `amount1`, and inside gives both. Check against a hand-computed vector written in the test with its derivation.
  - `graduationProgress` is `0` at launch, `1` at ±2833215 in the meme-raising direction, `0.5` halfway, and `0` (not negative) when the price falls.
  - The `memePriceRay` of a 10^-12 USD-scale price is non-zero and round-trips through `toDecimalString`.
- [ ] **Step 2: Run** the tests. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(chain): Ekubo price, depth and graduation math`.

### Task 4: Database schema

**Files:**
- Create `packages/db/{package.json,drizzle.config.ts,src/schema.ts,src/client.ts}`, plus the generated `drizzle/` migrations.
- Create `packages/db/test/schema.test.ts`.

**Tables:** every event-derived table carries `block_number`. Raw event tables are unique on `(tx_hash, event_index)`.
- `indexer_state(network PK, cursor_block, cursor_hash, head_block, updated_at)`
- `blocks(number PK, hash, parent_hash, timestamp)`: the last 64 blocks, kept for reorg checks.
- `tokens(address PK, creator, quote, name, symbol, metadata_uri, metadata jsonb, tax_bps, creator_wallet_bps, payout_wallet, guard_seconds, launched_at, launch_block, position_id, pool_id, meme_is_token0, initial_tick, dev_buy_out, via_agent, graduated_at, grad_armed_at, burned numeric, flags text[])`
- `pools(pool_id PK, token0, token1, fee, tick_spacing, extension, kind: 'launch'|'entry'|'reference', sqrt_ratio, tick, liquidity, updated_block)`
- `swaps(tx_hash, event_index, block_number, ts, pool_id, token, trader, side: 'buy'|'sell', meme_amount, quote_amount, price_quote_ray, price_usd_ray, volume_usd_ray, via_trade_router bool)`
- `transfers(tx_hash, event_index, block_number, token, from, to, amount)` and `balances(token, account, amount, PK(token, account))`
- `candles(token, currency: 'quote'|'usd', interval, bucket_start, open, high, low, close, volume, trades, PK(token,currency,interval,bucket_start))`
- `fee_collections`, `claims`, `buyback_burns`, `protocol_splits`, `quote_configs`, and `fee_wallets`, each mirroring its event.
- `trade_router_swaps(tx_hash, event_index, block_number, ts, trader, token_in, token_out, amount_in, amount_out, fee, fee_usd_ray)`: every Instant Trading swap, on any token.
- `positions(position_id PK, pool_id, owner, lower_tick, upper_tick, liquidity)` and `position_updates(tx_hash, event_index, block_number, position_id, liquidity_delta)`
- `points_ledger(id, account, kind: 'trader'|'creator'|'lp', epoch_start, amount numeric, ref text, UNIQUE(account, kind, epoch_start, ref))`
- `moderation(token PK, status: 'hidden'|'flagged', reason, updated_at)`

**Interfaces (produces):**
- `createDb(url: string)` uses postgres.js.
- `createTestDb(): Promise<Db>` runs PGlite in memory with the migrations applied.
- `type Db`: one Drizzle type that both drivers satisfy.
- `type DbTx`: the transaction handle that `db.transaction` passes to its callback. Handlers receive it.

- [ ] **Step 1: Write failing tests:**
  - Migrations apply on PGlite.
  - A duplicate swap `(tx_hash, event_index)` is rejected.
  - A `numeric(78,0)` round-trips `2n**255n` exactly.
  - A duplicate `points_ledger` key is rejected.
- [ ] **Step 2: Run** `pnpm --filter @starkets/db test`. Expected: FAIL.
- [ ] **Step 3: Implement** the schema, then run `pnpm --filter @starkets/db generate`.
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(db): indexer schema and migrations`.

### Task 5: Poller, cursor and reorg rollback

**Files:**
- Create `apps/indexer/src/{rpc,poller}.ts`.
- Create `apps/indexer/test/{poller,reorg}.test.ts`.
- Create `apps/indexer/test/fake-rpc.ts`, an in-memory chain the tests can append to and fork.

**Interfaces:**
- **Consumes:** `decodeEvent` (Task 2) and `Db` (Task 4).
- **Produces:**
  - `createRpc(url, opts?: { maxBackoffMs = 30000 }): Rpc`. Retries on HTTP 429, 5xx and network errors with exponential backoff plus jitter. Never retries a JSON-RPC error that names invalid params.
  - `interface Handler { addresses(): string[]; handle(tx: DbTx, ev: DecodedEvent, meta: EventMeta): Promise<void>; rebuild(tx: DbTx, fromBlock: number): Promise<void> }`
  - `runPoller({ rpc, db, network, handlers, pollMs = 1000, chunkSize = 1000, maxRange = 2000, signal })`.

**Poller rules:**
1. Read the head (`starknet_blockNumber`).
2. Fetch `starknet_getEvents` for `[cursor+1, min(head, cursor+maxRange)]`, filtering on every handler address, and follow `continuation_token` to the end.
3. Order events by `(block_number, tx index, event index)`, then decode and handle them in one DB transaction per range, with the cursor written in the same transaction.
4. New token addresses (`TokenLaunched`) are added to the address filter for the next range. A range that contains a launch is re-fetched for that token's `Transfer` events before the commit.
5. **Reorg check:** before each range, compare the stored hash at the cursor with `starknet_getBlockWithTxHashes(cursor).block_hash`. On a mismatch, walk back through `blocks` to the last match (at most 64 blocks). Delete every raw row with `block_number > fork`, call each handler's `rebuild(fork)`, set the cursor to `fork`, and continue.
6. **Trader identity:** a swap's trader is the transaction's `sender_address`, fetched once per tx hash (an LRU of 10k entries).
7. Run `NOTIFY starkets_events, '<json {block, tokens[]}>'` after each commit.

- [ ] **Step 1: Write failing tests** with the fake RPC and stub handlers:
  - Indexing 3 ranges handles every event exactly once, in order.
  - Abort mid-range (throw inside the handler after 2 of 5 events), restart, and the end state equals an uninterrupted run.
  - Fork the fake chain at block N-3 with different events. After rollback the tables equal a fresh index of the new chain.
  - A 429 twice then success indexes everything, and the backoff was called with increasing delays.
  - A launch in range R makes its token's `Transfer` events in R be handled.
- [ ] **Step 2: Run** `pnpm --filter indexer test poller reorg`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(indexer): event poller with reorg rollback`.

### Task 6: Handlers: launches, swaps, transfers, fees, graduation, quotes

**Files:**
- Create `apps/indexer/src/handlers/{launcher,ekubo,token,fee-router,trade-router,quote-registry,candles}.ts`.
- Create `apps/indexer/test/handlers.test.ts`, which replays the Task 2 fixtures through the poller with a fake RPC.

**Rules:**
- **`EkuboSwapped`** is stored only for known launch, entry or reference pools.
  - The meme delta decides the side: a negative pool delta in the meme means the trader received meme, so it is a `buy`.
  - `quote_amount` and `meme_amount` are absolute values.
  - `price_quote_ray` comes from `sqrt_ratio_after`.
  - `price_usd_ray = price_quote_ray × quoteUsdRay / RAY`, using the quote's USD price at that block (Task 7).
  - `via_trade_router` is true when the same tx has a `TradeRouterSwapped` event.
  - The handler updates the pool's `sqrt_ratio`, `tick` and `liquidity` and upserts candles for all six intervals `1m 5m 15m 1h 4h 1d` in both currencies.
- **`Transfer`** of a launch token inserts the raw row and applies a signed delta to `balances`. A transfer to `0x0` adds to `tokens.burned`.
- **`TokenLaunched`** inserts the token, its pool (`kind 'launch'`) and its metadata job (Task 8).
- **`PositionUpdated`** is kept only for entry pools. `NftTransfer` updates `positions.owner`.
- **`TradeRouterSwapped`** goes to `trade_router_swaps`. The fee is valued in USD when `token_in` is a quote asset or a launch token with a known price. Otherwise `fee_usd_ray = 0` and the fee counts in native units only.
- **`FeesCollected`, `Claimed`, `Split`, `BuybackBurned`, `QuoteExecuted`/`Enabled` and `FeeWalletsUpdated`** go to their own tables. `GradArmed`, `GradReset` and `Graduated` set `tokens.grad_armed_at` and `tokens.graduated_at`.
- **`rebuild(fromBlock)`** recomputes `balances`, `burned`, pool state and candles for the affected tokens from the raw rows. It does not re-fetch anything.

- [ ] **Step 1: Write failing tests** by replaying the launch, buy, sell, collect and claim fixtures:
  - The `tokens` table has SMOKE with `position_id 11418`.
  - `swaps` has 3 rows: the dev buy, a buy and a sell.
    - Their sides are `buy`, `buy`, `sell`.
    - The sell's `meme_amount === 1000n * 10n**18n`.
    - The TradeRouter buy has `via_trade_router = true`.
  - The deployer's balance equals the sum of its transfer deltas.
  - The 1m candle closes at the sell's price.
  - `claims` has 1 row whose amounts equal the claimable amounts before the claim (`2996999999999999` quote, `1993999999999999999` meme).
  - `rebuild(launchBlock)` after deleting the derived tables reproduces them byte for byte.
- [ ] **Step 2: Run** the tests. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** in two parts: `feat(indexer): launch, swap and transfer handlers` and `feat(indexer): fee, claim, graduation and quote handlers`.

### Task 7: Prices, stock reference and market state

**Files:** create `apps/indexer/src/{prices,calendar}.ts` and the tests `apps/indexer/test/{prices,calendar}.test.ts`.

**Interfaces (produces):**
- `quoteUsdRay(quote: QuoteAsset, atBlock: number, db): Promise<bigint>`:
  - `usdc` gives `RAY`.
  - `fixed` gives the configured value.
  - `pool` uses the reference pool's latest `sqrt_ratio` at or before `atBlock`. It falls back to the last known value with `stale: true` when the pool has no swap yet.
- `stockReference(stock, fetchFn): Promise<{ priceRay: bigint; publishTime: number } | null>`:
  - It calls Pyth Hermes `GET https://hermes.pyth.network/v2/updates/price/latest?ids[]=<feed>&parsed=true` and multiplies by `referenceMultiplier`.
  - It returns `null` on error, never throws, and is cached for 15 s.
- `marketState(now: Date): { state: 'open' | 'closed'; reason?: 'weekend' | 'holiday' | 'after_hours'; nextOpen: string }`:
  - The NYSE trades 09:30–16:00 America/New_York. Early closes are at 13:00.
  - The holiday and early-close tables for 2026 and 2027 come from the NYSE site and are cited in a comment.
- `deviationPct(poolPriceRay, referenceRay): number`, with `warn = |dev| >= 5`.

- [ ] **Step 1: Write failing tests:**
  - **Market state:**
    - Tue 2026-12-08 15:00 ET is `open`.
    - Sat is `closed/weekend`.
    - 2026-12-25 is `closed/holiday`.
    - 2026-11-27 at 13:30 ET is `closed/after_hours` (early close).
    - DST transition days give the right sessions.
  - **Stock reference:** Hermes is stubbed to return price `12345` with expo `-2` and multiplier `"1"`, which gives `123.45` as RAY. A Hermes 500 gives `null`.
  - **Deviation:** pool 105 vs reference 100 gives `5` with `warn` set.
  - **Quote USD:** the `pool` source with no swaps yet reports `stale`.
- [ ] **Step 2: Run** the tests. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(indexer): quote USD prices, stock reference and NYSE calendar`.

### Task 8: Metadata and moderation

**Files:** create `apps/indexer/src/metadata.ts`, `apps/indexer/src/moderation-cli.ts` and the test `apps/indexer/test/metadata.test.ts`.

**Rules:**
- **Fetching:** `metadata_uri` may be `ipfs://<cid>[/path]`, resolved via the `IPFS_GATEWAY` env (default `https://ipfs.io/ipfs/`), or `https://`. Any other scheme is rejected.
  - The fetch has a 5 s timeout and reads at most 64 KiB.
  - It accepts only a JSON object with the keys `description` (≤ 500 chars), `image` (an `ipfs://` or `https://` URL), `website`, `x` and `telegram` (URLs only).
  - Unknown keys are dropped. Strings are stripped of control characters, and HTML is not interpreted (it is stored as text).
  - Failures retry 3 times over 10 minutes, then set `flags += 'metadata_unavailable'`.
- **Name check:** `nameMatchesListedStock(name, symbol, stocks): boolean`.
  - Normalise to case-insensitive alphanumerics.
  - The check matches a ticker (`NVDA`), a ticker with `on`, or the issuer's company name from `fullName` (the first word with three or more letters, e.g. `nvidia`).
  - A match sets `flags += 'impersonation_risk'`.
- **Moderation CLI:** `pnpm --filter indexer moderate <token> hidden|flagged|clear "<reason>"` writes the `moderation` table. Hidden tokens are excluded from lists, and the token endpoint still answers with `status: 'hidden'` (Task 10).

- [ ] **Step 1: Write failing tests:**
  - A 1 MiB response is truncated and rejected.
  - A `javascript:` image is dropped.
  - An unknown key is dropped.
  - A timeout retries and finally flags the token.
  - The token `NVIDIA Moon` with symbol `NVDAON` gets the `impersonation_risk` flag.
  - The CLI writes and clears a moderation row.
- [ ] **Step 2: Run** the tests. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(indexer): token metadata and moderation`.

### Task 9: Points ledger

**Files:** create `apps/indexer/src/points.ts` and the test `apps/indexer/test/points.test.ts`.

**Rules** (values in a single `POINTS_RULES` constant, owner-tunable, documented as a loyalty score):
- Epochs are UTC hours. The job runs for every fully indexed hour not yet in the ledger, so it is idempotent through the unique key.
- **Trader:** `1` point per `$1` of `volume_usd` on launch pools, from swaps whose trader is the account.
  - Swaps under `$1` count `0`.
  - Each account is capped at `25,000` points per UTC day.
  - `ref` = `'volume'`.
- **Creator:** `0.2` points per `$1` of volume on tokens the account created.
  - Swaps where `trader == creator` are excluded.
  - `ref` = the token address.
- **LP:** `1` point per `$1` of in-range liquidity value per hour, in official entry pools only.
  - The value is the mean of 12 samples taken at 5-minute marks. Each sample is the position's `amountsInRange` at the pool state of the last swap before that mark, valued in USD.
  - Points go to the position NFT's owner at the sample time.
  - `ref` = the position id.
- Amounts are stored as `numeric` with 6 decimals and are never negative. A rollback (Task 5) deletes Points epochs at or after the fork block's hour, and they are recomputed.

**Interfaces (produces):**
- `runPointsEpochs(db, network, upToBlockTs: number): Promise<number>` returns the number of epochs written.
- `leaderboard(db, kind?, limit = 100)`.
- `accountPoints(db, account)`.

- [ ] **Step 1: Write failing tests** with seeded swaps, positions and pool states:
  - **Trader:** `$1,234.56` of volume gives `1234.56`, and a `$0.50` swap gives nothing.
  - **Trader cap:** `$30,000` in one day gives `25,000` in total across that day's epochs.
  - **Creator:** self-trades are excluded.
  - **LP:** an LP in range for half the samples gets half the points, and an owner change mid-hour splits the points by samples.
  - **Idempotency:** running twice writes nothing new.
  - **Rollback:** after a rollback and a rerun, the totals are equal.
- [ ] **Step 2: Run** the tests. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(indexer): Points ledger epochs`.

### Task 10: REST API and OpenAPI schema

**Files:**
- Create `apps/api/src/{app,openapi,main}.ts`.
- Create `apps/api/src/routes/{health,markets,tokens,stocks,points,accounts,protocol}.ts`.
- Create `packages/db/src/queries/*.ts`.
- Create the generated `apps/api/openapi.json`.
- Create the tests `apps/api/test/*.test.ts`, which use PGlite seeded from the Task 6 fixture replay plus synthetic rows.

**Interfaces (produces):** every response is `{ data, meta: { network, indexed_block, lag_seconds } }`. All amounts, prices and USD values are decimal strings.
- `GET /v1/health` → `{ indexed_block, head_block, lag_blocks, lag_seconds, status: 'ok'|'degraded' }`. It reports `degraded` when the lag is over 30 s, and is `503` when the database is unreachable.
- `GET /v1/markets?filter=trending|new|top|graduating|graduated|stock&pair=all|stocks|STRK|USDC|ETH&cursor&limit`:
  - `limit` defaults to 50, with a maximum of 100.
  - **Item shape:** `{ token, name, symbol, image, creator, quote: { address, symbol, kind }, price_usd, price_quote, market_cap_usd, volume_24h_usd, change_24h_pct, trades_24h, graduation_progress, graduated, launched_at, tax_bps, via_agent, flags }`.
  - **Market cap:** `market_cap_usd = price_usd × (1e9 − burned/1e18)`.
  - **Trending:** the Σ of `volume_usd × 0.5^(age_minutes/60)` over the last 6 h, highest first.
  - **Graduating:** `progress ≥ 0.25`, not graduated, highest progress first.
  - **New:** `launched_at` descending.
  - **Cursor:** an opaque base64 of the sort key.
  - **Exclusions:** hidden tokens are excluded.
- `GET /v1/tokens/:address` returns:
  - the item above;
  - `{ position_id, initial_tick, guard_seconds, guard_ends_at, payout_wallet, creator_wallet_bps, metadata, status, stock?: { ticker, provenance, market_state, reference_price_usd, deviation_pct, deviation_warn } }`.
  - It is `404` for an unknown token. A hidden token returns `200` with `status: 'hidden'` and no metadata.
- `GET /v1/tokens/:address/trades?cursor&limit`: newest first, with `{ tx_hash, block_number, ts, trader, side, meme_amount, quote_amount, price_usd, volume_usd, via_trade_router }`.
- `GET /v1/tokens/:address/holders?limit<=100`: `{ account, amount, pct, label? }`. The labels are `pool`, `positions`, `launcher`, `trade_router`, `fee_router`, `treasury` and `growth`. `0x0` is never a holder.
- `GET /v1/tokens/:address/ohlc?interval=1m|5m|15m|1h|4h|1d&currency=usd|quote&from&to` (unix seconds):
  - It is gap-filled: an empty bucket has open, high, low and close all equal to the previous close, with volume `0`. Buckets before the first trade are omitted.
  - It is `400` when `from > to`, when the range is over 1500 buckets, or when the interval is unknown.
- `GET /v1/tokens/:address/earnings` returns:
  - the collected totals per `FeeSplit` field;
  - the claimed totals;
  - `claimable` = credited − claimed;
  - the creator buyback burns;
  - the total burned.
- `GET /v1/stocks`, one row per configured stock:
  - `{ ticker, symbol, address, full_name, provenance, price_usd, reference_price_usd, deviation_pct, deviation_warn, market_state, entry_depth_usd, stock_inventory, status }`.
  - **Depth:** `entry_depth_usd` is the USD value of both sides within ±10% of the current price.
  - **Inventory:** `stock_inventory` is the stock purchasable up to +10%.
  - **Status:** `status: 'live'|'warming_up'`. A stock is live once the depth is at least `$2,000` and the QuoteRegistry has enabled it.
- `GET /v1/stocks/:ticker/lp-leaderboard`.
- `GET /v1/points/leaderboard?kind&limit` and `GET /v1/points/:account` (`{ total, by_kind, rank }`).
- `GET /v1/accounts/:address` returns `{ holdings: [{ token, amount, value_usd }], created: [token items], claimable: [{ token, quote, meme }], points }`.
- `GET /v1/protocol` returns:
  - `{ stage, treasury_inflow_usdc, stage_threshold_usdc, totals: { protocol_quote_usd, burned_platform_token, instant_fees_usd } }`;
  - the platform token, once it is set.
- Addresses are validated as Starknet felts, so `400` on malformed input. Every error body is `{ error: { code, message } }`, and the message names the cause and the fix in one sentence (spec §5.9.5).

- [ ] **Step 1: Write failing tests**, one per endpoint and filter. These must include:
  - an OHLC gap-fill across a 3-hour silence;
  - `from > to` → `400`;
  - 1501 buckets → `400`;
  - a price of 10^-12 serialised exactly;
  - a hidden token excluded from `markets` but returned with `status: 'hidden'`;
  - `health` reporting `degraded` when the seeded `indexer_state.updated_at` is 31 s old;
  - holders never listing `0x0` and labelling Core as `pool`.
- [ ] **Step 2: Run** `pnpm --filter api test`. Expected: FAIL.
- [ ] **Step 3: Implement** the routes with `@hono/zod-openapi`, then run `pnpm --filter api openapi`, which writes `openapi.json`.
- [ ] **Step 4: Run** the tests. Expected: PASS. `git diff --exit-code apps/api/openapi.json` is clean after regenerating.
- [ ] **Step 5: Commit** in three parts: `feat(api): markets and token endpoints`, `feat(api): stocks, points, accounts and protocol endpoints` and `docs(api): publish OpenAPI schema`.

### Task 11: Geoblocking edge

**Files:** create `apps/api/src/geo.ts` and the test `apps/api/test/geo.test.ts`. Modify `apps/api/src/app.ts` to mount the geo middleware.

**Interfaces (produces):**
- `geoTier(headers, env): { country: string | null; site: boolean; stocks: boolean }`. The lists come from `GEO_SITE_BLOCKED` and `GEO_STOCKS_BLOCKED` env vars, defaulting to the Global Constraints lists.
  - The `CF-IPCountry` header is ignored unless `TRUST_CF_HEADER=true`. When it is ignored, the country is `null`.
  - The country codes `XX` and `T1` count as unknown.
  - **Unknown country:** the site is allowed, and stocks are blocked (fail closed).
- `GET /v1/geo` returns `{ country, site_allowed, stocks_allowed }`. It is always reachable, so the web app can show the right notice.
- **Blocked site tier:** every other route answers `451 { error: { code: 'region_unavailable', message: 'Starkets is not available in your region.' } }`.
- **Blocked stock tier:**
  - `markets` drops stock-paired items, and `pair=stocks` / `filter=stock` return an empty list.
  - `/v1/stocks*` and any `/v1/tokens/:stock_paired_token*` answer `451` with the message `'Stock-paired markets are not available in your region.'`.
  - `accounts` omits stock-paired holdings.

- [ ] **Step 1: Write failing tests:**
  - US: crypto markets are listed, stock ones are absent, a direct stock-paired token URL gives `451`, and `/v1/stocks` gives `451`.
  - IR: every route except `/v1/geo` gives `451`.
  - DE: stocks are blocked.
  - SG: everything is allowed.
  - No header with `TRUST_CF_HEADER=true`: stocks are blocked and the site is allowed.
  - A forged header with `TRUST_CF_HEADER` unset: the header is ignored, the country is `null`, and stocks are blocked.
- [ ] **Step 2: Run** the tests. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(api): two-tier geoblocking edge`.

### Task 12: Live stream

**Files:** create `apps/api/src/stream.ts` and the test `apps/api/test/stream.test.ts`.

**Interfaces (produces):** `GET /v1/stream` is a WebSocket.
- **Client messages:** `{ op: 'subscribe' | 'unsubscribe', channel }`. The channels are `markets`, `trades:<token>` and `candles:<token>:<interval>:<currency>`.
- **Server messages:**
  - `{ channel, data }`, where `data` has the same shapes as REST;
  - `{ error: { code, message } }`;
  - a `{ op: 'ping' }` heartbeat every 25 s.
- The server LISTENs on `starkets_events`. On a notification it queries only the tokens named in the payload and pushes to their subscribers.
- **Limits:** at most 50 subscriptions per socket.
- **Geo:** the geo tier is evaluated on upgrade. Subscribing to a stock-paired token's channel in the blocked tier returns the `451`-equivalent error message and does not subscribe.

- [ ] **Step 1: Write failing tests** on PGlite with `NOTIFY`:
  - A swap inserted with a notification reaches a `trades:<token>` subscriber within 2000 ms of the notify.
  - `markets` receives an updated item.
  - The 51st subscription is refused.
  - A US client subscribing to a stock-paired channel gets the region error.
  - An unsubscribed channel receives nothing.
- [ ] **Step 2: Run** the tests. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(api): live WebSocket stream`.

### Task 13: End-to-end on Sepolia and runbook

**Files:**
- Create `apps/indexer/test/e2e.sepolia.test.ts`. It runs only when `E2E_SEPOLIA=1`.
- Modify `README.md` to add a runbook: env, `pnpm db:migrate`, `pnpm --filter indexer start`, `pnpm --filter api start` and the ports.
- Modify `.env.example`.

- [ ] **Step 1: Write the e2e test.** It uses PGlite on a temp dir and indexes Sepolia from block `19315977` up to a block past the claim transaction. It then starts the API in process and asserts:
  - `/v1/markets?filter=new` contains SMOKE.
  - `/v1/tokens/<SMOKE>/trades` has 3 trades.
  - `/v1/tokens/<SMOKE>/earnings` has `claimable` quote `0` and claimed quote `2996999999999999`.
  - `/v1/tokens/<SMOKE>/holders` labels the Ekubo Core as `pool`.
  - `/v1/health` reports `ok` and a lag figure.
- [ ] **Step 2: Run** `E2E_SEPOLIA=1 pnpm --filter indexer test e2e`. Expected: PASS against live Sepolia (read-only, no transactions).
- [ ] **Step 3: Run** the whole suite with `pnpm test && pnpm lint`. Expected: PASS, with the e2e test skipped unless its flag is set.
- [ ] **Step 4: Commit** in two parts: `test(indexer): Sepolia end-to-end index` and `docs: indexer and API runbook`.

---

## Out of scope here

- **Authenticated write endpoints for agents** (spec §5.12) belong to Plan 5. Portfolio PnL and the wallet tracker belong to Plan 4.
- **Hosting and deployment of these services** (zero-cost, under the brand) gets its own short runbook once the owner has created the brand accounts.
- **Live stock data** waits on enrollment: mainnet stock L2 addresses, entry pools and Pyth feed checks happen at Liquidity Week (spec §8 Phase 2). The stock code paths are tested here with synthetic config.
