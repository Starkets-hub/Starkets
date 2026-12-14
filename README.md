# Starkets

Starkets: memecoins priced in real stocks, on Starknet.

## Repository layout

- `contracts/` - Cairo contracts (Scarb + Starknet Foundry).
- `phase0/` - Foundry project that fork-tests Ethereum mainnet to validate the stock-price path before any Cairo code is written.
- `docs/` - design spec, competitor teardown and build plans.
- `packages/`, `apps/` - TypeScript services (pnpm workspace): shared chain code, the indexer and the API.

## Toolchain

- Scarb 2.22.0 and Starknet Foundry 0.65.0 (`snforge`, `sncast`) for Cairo.
- Foundry (`forge`) for the Phase 0 fork tests.

Starknet Foundry has no Windows build, so on Windows run the Cairo toolchain inside WSL. From the repository root: `wsl -e bash -lc "cd contracts && scarb run test"` (runs `snforge test --max-threads 1`; parallel fork runs corrupt the shared fork cache).

## TypeScript services

Requires Node 22 (22.12 or later) and pnpm 10. From the repository root:

```
pnpm install
pnpm test
pnpm lint
pnpm typecheck
```

`pnpm test` and `pnpm typecheck` run in every workspace package. `pnpm lint` runs Biome (lint, formatting and import order) and leaves `contracts/`, `phase0/` and `docs/` alone. `pnpm format` applies Biome's fixes. Every dependency is pinned to an exact version.

## Runbook: indexer and API

Two processes share one PostgreSQL database (the end-to-end suite runs PostgreSQL 17):

- the **indexer** polls Starknet with `starknet_getEvents`, writes every table and announces each commit with `NOTIFY`;
- the **API** only reads, serves REST and the live WebSocket stream (`GET /v1/stream`) on `PORT`, and pushes the indexer's notifications to subscribers.

### Environment

`.env.example` lists every variable with its default and what it is for. Nothing reads a `.env` file by itself: export the variables into the environment of each process, for example:

```
cp .env.example .env    # then edit it
set -a; . ./.env; set +a
```

| Variable                                 | Used by       | Default                           | Notes                                                            |
| ---------------------------------------- | ------------- | --------------------------------- | ---------------------------------------------------------------- |
| `DATABASE_URL`                           | both, migrate | (required)                        | Direct or session-mode connection for the indexer (see below).   |
| `DATABASE_LISTEN_URL`                    | API           | `DATABASE_URL`                    | Where the stream LISTENs; direct or session-mode only.           |
| `STARKETS_NETWORK`                       | both          | `sepolia`                         | `mainnet` is refused until it has a deployment.                  |
| `STARKNET_RPC_URL`                       | indexer       | keyless public RPC of the network | May carry a key; never logged.                                   |
| `STARKETS_STRK_USD`, `STARKETS_ETH_USD`  | both          | `0.0595`, `1469.27`               | Sepolia only: fixed quote prices.                                |
| `IPFS_GATEWAY`                           | all           | `https://ipfs.io/ipfs/`           | Metadata fetches (indexer), image links (API), next/image (web). |
| `INDEXER_POLL_INTERVAL_MS`               | indexer       | `1000`                            | Pause after an idle or lagging poll (100 to 600000).             |
| `POINTS_EPOCH_INTERVAL_SECONDS`          | indexer       | `300`                             | Points epoch runs (10 to 86400).                                 |
| `INDEXER_QUERY_TIMEOUT_SECONDS`          | indexer       | `120`                             | Per-statement limit of the query pool (10 to 3600).              |
| `INDEXER_LOCK_TIMEOUT_SECONDS`           | indexer       | `5`                               | Per-statement limit of the lock connection (1 to 60).            |
| `PORT`                                   | API           | `3000`                            | HTTP and WebSocket port.                                         |
| `DATABASE_CONNECT_TIMEOUT_SECONDS`       | API           | `5`                               | Past it a request answers 503.                                   |
| `TRUST_CF_HEADER`                        | API           | `false`                           | See "Cloudflare" below.                                          |
| `GEO_SITE_BLOCKED`, `GEO_STOCKS_BLOCKED` | API           | spec lists                        | Comma-separated ISO country codes.                               |
| `WEB_ORIGINS`                            | API           | `http://localhost:3001`           | Comma-separated web app origins CORS lets in; no credentials.    |
| `STREAM_MAX_CONNECTIONS`                 | API           | `10000`                           | Sockets per process; upgrades past it answer 503.                |
| `STREAM_SEED_CONCURRENCY`                | API           | `4`                               | Subscription reads at once, out of the 10-connection query pool. |
| `STREAM_LISTEN_WATCHDOG_SECONDS`         | API           | `60`                              | See "Live stream" below (10 to 3600).                            |
| `IPFS_PIN_URL`                           | API           | unset (uploads off)               | Kubo RPC URL for `POST /v1/metadata`; may carry credentials.     |
| `IPFS_PIN_AUTHORIZATION`                 | API           | unset                             | Authorization header value for the node; never logged.           |
| `IPFS_PIN_TIMEOUT_MS`                    | API           | `20000`                           | Longest one pin may take (1000 to 120000).                       |
| `METADATA_MAX_UPLOADS_IN_FLIGHT`         | API           | `4`                               | Uploads one process handles at once (1 to 64).                   |
| `NEXT_PUBLIC_API_URL`                    | web           | `http://localhost:3000`           | API base URL; built into the page.                               |
| `NEXT_PUBLIC_WS_URL`                     | web           | `ws://localhost:3000/v1/stream`   | Live stream WebSocket (ws or wss).                               |
| `NEXT_PUBLIC_NETWORK`                    | web           | `sepolia`                         | sepolia or mainnet.                                              |
| `NEXT_PUBLIC_RPC_URL`                    | web           | keyless public RPC of the network | Starknet RPC the browser reads from.                             |
| `NEXT_PUBLIC_PAYMASTER_URL`              | web           | AVNU paymaster of the network     | SNIP-29 paymaster (gas in the spent token).                      |

An invalid value stops the indexer or the API at startup (exit 2) with one sentence that names the variable, and no stack trace; so does a network the API cannot serve. URLs in logs and errors show only their scheme and host. A bad web app value stops `pnpm --filter web build` the same way, also with exit 2.

### Migrate, then start

```
pnpm install
pnpm db:migrate                       # applies the committed migrations; safe to run again
pnpm --filter indexer start           # one per database
pnpm --filter api start               # as many as needed, each on its own PORT
```

Run `pnpm db:migrate` before starting a new release. The indexer listens on no port. The API serves `http://<host>:<PORT>/v1/...` and the stream at `ws://<host>:<PORT>/v1/stream`; the OpenAPI document is `apps/api/openapi.json`.

On SIGINT or SIGTERM the API closes stream sockets with 1001, then its connections; a listen connection that no longer answers is dropped after 5 s, and a stop that still takes more than 10 s ends with `Shutdown took longer than 10 s; exiting now.` and exit code 1. An unhandled rejection or exception ends either process with exit code 1 after one masked line (`Unhandled rejection (...); exiting.` or `Uncaught exception (...); exiting.`) and its stack frames.

Size Postgres `max_connections` for: the indexer's pool (10) plus its lock connection (1), and per API process its query pool (10) plus one listen connection.

### Indexer exit codes and restarts

| Code | Meaning                                                                                                                                                                                                  | Action                                                                                                                              |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| 0    | Clean stop after SIGINT or SIGTERM (it finishes the open range first).                                                                                                                                   | None.                                                                                                                               |
| 1    | A failure: an RPC or database error, a lost writer lock, a cursor conflict with another writer, a refused lock, a second signal, an unhandled error. A failure while stopping on a signal still exits 1. | Restart it (a supervisor with backoff); it resumes from the committed cursor and never skips a block. Read the last log line first. |
| 2    | Invalid configuration.                                                                                                                                                                                   | Fix the variable named in the message.                                                                                              |

### Single writer

The indexer holds a session-level advisory lock (key `0x73746b696e646578`, "stkindex") on a dedicated connection for as long as it runs: one indexer per database, on every network. A second one exits 1 with:

`Another Starkets indexer holds the writer lock on this database, so this one will not start; stop the other indexer first.`

If the lock connection drops, or a lock check gets no answer within `INDEXER_LOCK_TIMEOUT_SECONDS` plus 5 s, it logs `Writer lock lost (...); stopping indexing.` and exits 1. Because the lock lives in a session, the indexer's `DATABASE_URL` must be a direct or session-mode connection, never a transaction-mode PgBouncer.

### Live stream, `DATABASE_LISTEN_URL` and PgBouncer

LISTEN needs a session of its own. Through a transaction-mode PgBouncer it is accepted and then never delivers, so when `DATABASE_URL` goes through such a pooler, set `DATABASE_LISTEN_URL` to a direct or session-mode connection. The API keeps serving REST while it cannot listen and retries every 5 s (`Live stream cannot listen yet (...); retrying in 5 s.`).

The listen watchdog reads the indexer's cursor every 5 s. When blocks commit with no notification for `STREAM_LISTEN_WATCHDOG_SECONDS`, it opens a new listen connection and every subscriber resyncs. Its log lines:

- `stream: the indexer committed block N, but no notification came for 60 s; reconnecting the listen connection.`
- After 3 such reconnects in a row with nothing heard, the same line adds `That is N in a row with nothing heard: LISTEN may be going through a transaction-mode pooler; see DATABASE_LISTEN_URL.`
- `stream: the listen reconnect failed (...); trying again in 60 s.`
- `stream: the listen watchdog cannot read the indexer cursor (...); it keeps trying.` A read that gets no answer within the quiet time counts as failed.

### Health (`GET /v1/health`)

`503` when the database is unreachable or the indexer has never committed. Otherwise `200` with:

| Field                                                        | Meaning                                                                                                                                                                                                                                               | When it looks wrong                                                                                                                                                    |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status`                                                     | `degraded` when `lag_seconds` is above 30, else `ok`.                                                                                                                                                                                                 | Check the indexer is running and its last log lines (RPC retries, a stall, an exit).                                                                                   |
| `lag_seconds`, `lag_blocks`, `indexed_block`, `head_block`   | How far behind the chain the indexer is. `lag_seconds` is the larger of the time since the indexer last wrote and, while `indexed_block` is below `head_block`, the age of the indexed block; every response's `meta.lag_seconds` is the same figure. | `lag_seconds` high while the indexer writes: it is catching up. `lag_blocks` growing while `lag_seconds` stays small: the RPC node reports a head it cannot serve yet. |
| `stream.listening`                                           | The stream's LISTEN is in place (first listen only; drops show in `last_notification_age_seconds` and `watchdog_reconnects`).                                                                                                                         | `false` for more than a few seconds: the listen URL is unreachable; see the "cannot listen yet" line.                                                                  |
| `stream.watchdog_reconnects`                                 | Reconnects the watchdog made.                                                                                                                                                                                                                         | Rising steadily: notifications do not get through; check `DATABASE_LISTEN_URL` for a transaction-mode pooler.                                                          |
| `stream.last_notification_age_seconds`                       | Age of the last block notification.                                                                                                                                                                                                                   | Growing while `lag_seconds` stays small: notifications are lost; the watchdog reconnects within one quiet time plus 10 s.                                              |
| `stream.connections`, `stream.channels`, `stream.seed_reads` | Sockets, subscribed channels, subscription reads now.                                                                                                                                                                                                 | `connections` near `STREAM_MAX_CONNECTIONS`: add API processes. `seed_reads` stuck at `STREAM_SEED_CONCURRENCY`: the database is slow.                                 |
| `stream.last_pass_ms`, `stream.pass_p95_ms`                  | Cost of one fan-out pass.                                                                                                                                                                                                                             | p95 in seconds: the database or the number of channels is the bottleneck.                                                                                              |

The `stream` figures are informational: they never change `status` or the HTTP code.

### Indexer log lines worth an alert

- `Indexer stalled: the RPC node has answered behind for N polls in a row (head H); ...`: the RPC node lags. Nothing is skipped; switch `STARKNET_RPC_URL` if it lasts.
- `RPC <method> failed (...); retry N in S s.`: the RPC is failing; logged on the first retry and every tenth.
- `Indexing stopped on an error (...); exiting.`: exit 1. If it is a query timeout during a rollback, raise `INDEXER_QUERY_TIMEOUT_SECONDS`: a rollback rebuilds balances from every transfer ever indexed, so its statements grow with the database.
- `Points epochs failed (...); retrying in N s.`: retried on the next interval; the indexer keeps running.

### Yearly NYSE calendar update

Stock market hours use the NYSE holiday and early-close tables in `packages/market/src/calendar.ts`, which cover a fixed set of years. At startup the indexer warns when the current or next New York year is missing (`The NYSE holiday calendar does not cover ...`). Each year, once NYSE publishes the next year's calendar, add its holidays and early closes and extend the covered years, then release.

### A quote with no price source

A quote priced from a pool whose pool has no stored state yet logs at startup `<SYMBOL> has no USD price yet: its pool ... has no stored state or swap, so indexing halts at the first range that values <SYMBOL> until that pool is initialised.` The indexer never stores a wrong USD value: that range fails, the indexer exits 1, and a restart retries it, until the pool exists on chain. Fix the quote's pool in the network config, or initialise the pool.

### Moderation

```
pnpm --filter indexer moderate <token> hidden|flagged|clear|refetch "<reason>"
```

`hidden` takes the token out of every list and stream, `flagged` keeps it listed with its status, `clear` removes the decision, and `refetch` retries metadata that could not be fetched. Each change commits with a `NOTIFY` on the `starkets_moderation` channel (the metadata worker also notifies there when metadata arrives); `markets` stream subscribers see it at once: `removed` for a hidden token, an updated item otherwise. A malformed notice is logged as `stream: malformed moderation notification ignored` and changes nothing.

A reorg that drops a launch block drops the token row with it, and its fetched metadata. If the launch is included again, the token comes back without metadata, and the metadata worker fetches it again (and flags it `metadata_unavailable` again if that fails). Moderation decisions are kept by token address, outside the rolled-back tables, so a hidden or flagged token stays so through the reorg.

### Metadata pinning (`POST /v1/metadata`)

The launch form uploads a token's image and links here. The API checks them, pins the image and then the metadata JSON `{ description?, image, website?, x?, telegram? }` to an IPFS node, and answers `{ uri, image }` as `ipfs://<cid>` URIs; the launch carries `uri`. The JSON has exactly the shape the indexer reads, its links pass the same rules and its description is cleaned by the same sanitizer (`@starkets/market`), so the indexer reads back exactly what was pinned.

**The node.** Any service that speaks the Kubo RPC API works: the API calls `POST <IPFS_PIN_URL>/api/v0/add?cid-version=1&pin=true`. The zero-cost setup is a Kubo node next to the API:

1. Install Kubo, then `ipfs init --profile server` and start `ipfs daemon`.
2. Keep the RPC port on loopback (`Addresses.API` is `/ip4/127.0.0.1/tcp/5001` by default) and set `IPFS_PIN_URL=http://127.0.0.1:5001`. Never expose the RPC port: anyone reaching it can pin, unpin and reconfigure the node.
3. Open the swarm port (4001) so public gateways, and the one in `IPFS_GATEWAY`, can fetch what the node pins.

A node on another host must sit behind TLS and authentication: set Kubo's `API.Authorizations`, then put the credentials in the URL (`https://user:password@pin.example`, sent as Basic auth) or the whole header value in `IPFS_PIN_AUTHORIZATION` (such as `Bearer <token>`). Credentials over plain `http` are refused at startup unless the node is on this machine (`localhost`, 127.0.0.0/8, `[::1]`). A literal `%` in a user name or password is written `%25`. A paid pinning service with a Kubo-compatible RPC works the same way. Neither the URL nor the header is ever logged, and redirects from the node are refused. Without `IPFS_PIN_URL`, uploads are off and the endpoint answers `503 pinning_unavailable`.

**Limits.**

- Image: PNG, JPEG, GIF or WebP, recognised by its first bytes (the declared type and name are ignored, so SVG and HTML are refused), at most 2,097,152 bytes (2 MiB; the web app says "2 MB"). Over it: `413 image_too_large`.
- Body: at most 2 MiB plus 64 KiB, enforced before anything is buffered: a larger `Content-Length` is refused unread, and a body without one is read only up to the cap. A body that has not arrived within 30 s answers `408 upload_timeout`, and one the client abandons answers `400 invalid_field`.
- Uploads in flight: at most `METADATA_MAX_UPLOADS_IN_FLIGHT` (4 by default) per API process, since each holds up to about 10 MiB while it is read and pinned. The next one answers `503 pinning_busy` with `Retry-After: 5` before its body is read. A slot is freed whatever the outcome: success, an error, a timeout or a client that goes away. Raise it only with memory to match.
- Text: `description` at most 240 code points, counted after it is cleaned as the indexer cleans it (line breaks, tabs, control and format characters, blank lines, ends), and pinned cleaned; `website` a public https link; `x` on x.com or twitter.com; `telegram` on t.me or telegram.me. Unknown or repeated fields are refused (`400 invalid_field`).
- Each pin: `IPFS_PIN_TIMEOUT_MS` (20 s by default), from connecting to the node's answer.
- Rate: 10 upload attempts per client IP per hour (`429 rate_limited` with `Retry-After`), failed ones included, so probing costs the same as uploading; a refused attempt is not counted. The client IP is `CF-Connecting-IP` when `TRUST_CF_HEADER=true`, else the socket address; an IPv6 client counts by its /64. The window lives in each API process's memory (at most 100,000 clients, the one admitted least recently forgotten first), so N processes allow up to 10 x N, and a restart forgets. It is a second line: add a Cloudflare rate-limiting rule on `POST /v1/metadata` per IP. Behind a proxy other than Cloudflare, every client shares the proxy's address and therefore one allowance.

**Log line.** `Metadata pin failed (<reason>); answered 503.`, where the reason is one of `the IPFS node answered HTTP <status>`, `the IPFS node did not answer within <ms> ms`, `the IPFS node could not be reached (<code>)` or `the IPFS node answered without a valid CID`. Check that the node is up and reachable from the API, and its own logs.

**Storage.** Pins are never removed by the API. An upload that is never launched, or whose JSON pin failed after its image pin, stays pinned. To reclaim space, unpin the CIDs (`ipfs pin ls --type=recursive`) that no indexed token's metadata names, then run `ipfs repo gc`.

### Cloudflare and the edge

- Set `TRUST_CF_HEADER=true` only behind Cloudflare with IP Geolocation on, and only when the origin accepts nothing but Cloudflare (Cloudflare Tunnel, Authenticated Origin Pulls, or a firewall allowing Cloudflare's IP ranges). Otherwise anyone can send `CF-IPCountry` and choose a country. Without it every country is unknown: stock-paired markets are closed to all, and the site is open to all.
- The same rules apply to WebSocket upgrades.
- Per-IP limits are not enforced by the API, apart from the upload limit of `POST /v1/metadata` (see "Metadata pinning"): add Cloudflare rate-limiting rules on `/v1/*` requests, on `POST /v1/metadata` and on `/v1/stream` upgrades per IP. `STREAM_MAX_CONNECTIONS` is the per-process ceiling only.
- With `TRUST_CF_HEADER=true` the API also takes `CF-Connecting-IP` as the client address for the upload limit; the same origin lock-down makes it trustworthy.
- The stream pings every 25 s, inside Cloudflare's idle timeout.

### Before mainnet

- The indexer reads every Ekubo Core event on the network to find launch pools. That is cheap on Sepolia; on mainnet, narrow the Ekubo Core filter to the pools it follows before going live. Any narrowing must keep the swaps of the pricing pools (quote reference pools and stock entry pools) indexed: USD prices are read from a pricing pool's latest stored swap, or from its seeded or initial state when it has none, which is exact only because every swap that would move it is stored.
- Launch token addresses are requested in batches of 256 per `starknet_getEvents` filter, so each range costs about one more request per 256 launched tokens.
- Mainnet stock addresses, entry pools and price feeds are added to the network config when they are enrolled; the indexer refuses mainnet until it has a deployment.

### End-to-end suites

Both are skipped unless their flag is set; `pnpm test` runs neither.

```
# Live Sepolia, read-only: indexes the smoke launch into PGlite in a temporary directory and
# checks the API's answers. Uses STARKNET_RPC_URL when set, else the public Sepolia RPC.
E2E_SEPOLIA=1 pnpm --filter indexer test e2e

# Real PostgreSQL 17 in a throwaway Docker container (needs the local image postgres:17-alpine;
# it is never pulled, and without Docker or the image the suite is skipped with one line). The
# container is named starkets-e2e-<random>, bound to 127.0.0.1 and removed afterwards, also on
# Ctrl-C or SIGTERM.
E2E_POSTGRES=1 pnpm --filter api test e2e.postgres
```

In shells without the `VAR=value command` prefix, export or set the flag first, then run the command without it.

If a run was killed outright and left a container behind, remove it. Both forms match only the suite's own containers, and do nothing when there are none. In a POSIX shell:

```
ids=$(docker ps --all --quiet --filter name=^starkets-e2e-); [ -z "$ids" ] || docker rm --force --volumes $ids
```

In PowerShell:

```
docker ps --all --quiet --filter name=^starkets-e2e- | ForEach-Object { docker rm --force --volumes $_ }
```

## Phase 0 setup

```
cd phase0
cp .env.example .env
forge install foundry-rs/forge-std@v1.17.0 --no-git
forge build
forge test -vv
```

Tested with forge 1.10.1 and solc 0.8.30 (pinned in `phase0/foundry.toml`). Expected result: `25 tests passed, 0 failed, 0 skipped`.

`ETH_RPC_URL` in `phase0/.env` must serve archive state, because the tests pin a fork block. A `SKIPPED (PAUSED ...)` step in the output is not a GO.

`phase0/lib/` is git-ignored and restored with `forge install`.

## License

MIT. See [LICENSE](LICENSE).
