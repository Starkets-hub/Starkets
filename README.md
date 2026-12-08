# Starkets

Starkets: memecoins priced in real stocks, on Starknet.

## Repository layout

- `contracts/` - Cairo contracts (Scarb + Starknet Foundry).
- `phase0/` - Foundry project that fork-tests Ethereum mainnet to validate the stock-price path before any Cairo code is written.
- `docs/` - design spec, competitor teardown and build plans.

## Toolchain

- Scarb 2.22.0 and Starknet Foundry 0.65.0 (`snforge`, `sncast`) for Cairo.
- Foundry (`forge`) for the Phase 0 fork tests.

Starknet Foundry has no Windows build, so on Windows run the Cairo toolchain inside WSL. From the repository root: `wsl -e bash -lc "cd contracts && scarb run test"` (runs `snforge test --max-threads 1`; parallel fork runs corrupt the shared fork cache).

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
