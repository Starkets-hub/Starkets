#!/usr/bin/env bash
# Deploys the Starkets core contracts to Starknet Sepolia with sncast.
#
# Usage:
#   scripts/deploy_sepolia.sh [--dry-run] [deploy]
#
#   deploy      Declare every class, deploy QuoteRegistry (STRK and USDC enabled), FeeRouter,
#               TradeRouter and Launcher, then call FeeRouter.set_launcher. This is the
#               default and only phase. Quotes need no second phase: the QuoteRegistry
#               constructor makes its initial entries live immediately. Only later changes
#               to the registry go through propose/execute and wait out the timelock
#               (QUOTE_TIMELOCK_SECONDS, 259200 s = 3 days).
#   --dry-run   Print every sncast command that would run, in order, with resolved
#               arguments. Nothing is sent, no account is needed and no file is written.
#
# Required environment:
#   STARKETS_TREASURY         Initial treasury wallet of the FeeRouter, which the TradeRouter
#                             and the Launcher read from it. The owner can replace it later
#                             with FeeRouter.set_fee_wallets.
#   STARKETS_GROWTH           Initial growth wallet of the FeeRouter, likewise.
#   STARKETS_OWNER            Owner of the QuoteRegistry and the FeeRouter. It must be the
#                             address of the deployer account, which calls set_launcher.
#   STARKETS_STRK_START_TICK  Start tick of the STRK quote as "<magnitude> <sign>", the
#                             output of start_ticks.py. Example:
#                             STARKETS_STRK_START_TICK="$(python3 scripts/start_ticks.py <strk_usd> 18)"
#   STARKETS_USDC_START_TICK  Same for USDC (6 decimals):
#                             STARKETS_USDC_START_TICK="$(python3 scripts/start_ticks.py 1 6)"
#
# Optional environment (defaults are the Starknet Sepolia values cited below):
#   STARKETS_KEEPER           FeeRouter keeper. Default: STARKETS_OWNER.
#   STARKETS_STAGE_THRESHOLD_USDC
#                             FeeRouter stage-2 threshold in raw USDC units.
#                             Default: 50000000000 (50,000 USDC, the production value).
#   STARKETS_STRK, STARKETS_USDC
#                             Quote token addresses.
#   STARKETS_EKUBO_CORE, STARKETS_EKUBO_POSITIONS, STARKETS_EKUBO_ROUTER
#                             Ekubo contract addresses.
#   STARKETS_SNCAST_PROFILE   Profile in snfoundry.toml. Default: sepolia.
#
# Prerequisites: a funded deployer account named as in snfoundry.toml, scarb and sncast on
# PATH. Run from any directory. On success it writes deployments/sepolia.json. Progress is
# kept in deployments/.sepolia-state (git-ignored), so a failed run resumes where it
# stopped. Delete that file to start from scratch.
set -euo pipefail

CONTRACTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEPLOY_DIR="$CONTRACTS_DIR/deployments"
STATE_FILE="$DEPLOY_DIR/.sepolia-state"
OUTPUT_FILE="$DEPLOY_DIR/sepolia.json"
PROFILE="${STARKETS_SNCAST_PROFILE:-sepolia}"

# Ekubo, Starknet Sepolia. Source:
# https://ekubo.org/docs/reference/contracts/starknet-sepolia/ (the docs.ekubo.org
# "Contracts / Starknet" page redirects to ekubo.org/docs and links to this page for testnet).
# Core and Positions are upgradeable in place. The Router is the latest immutable release,
# V3.0.13, matching the router version the mainnet fork tests use.
EKUBO_CORE_DEFAULT=0x0444a09d96389aa7148f1aada508e30b71299ffe650d9c97fdaae38cb9a23384
EKUBO_POSITIONS_DEFAULT=0x06a2aee84bb0ed5dded4384ddd0e40e9c1372b818668375ab8e3ec08807417e5
EKUBO_ROUTER_DEFAULT=0x0045f933adf0607292468ad1c1dedaa74d5ad166392590e72676a34d01d7b763

# STRK is listed at the same address on Starknet mainnet and Sepolia in the Starknet
# documentation chain cheatsheet: https://docs.starknet.io/learn/cheatsheets/chain-info
STRK_DEFAULT=0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d
# Circle native USDC on Starknet Sepolia, 6 decimals. Source:
# https://developers.circle.com/stablecoins/usdc-contract-addresses
USDC_DEFAULT=0x0512feAc6339Ff7889822cb5aA2a86C848e9D392bB0E3E237C008674feeD8343

# 50,000 USDC in raw units (6 decimals), the production stage-2 threshold.
STAGE_THRESHOLD_DEFAULT=50000000000

DRY_RUN=0
PHASE=deploy
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    deploy) PHASE=deploy ;;
    -h | --help)
      sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "error: unknown argument '$arg' (see --help)" >&2
      exit 2
      ;;
  esac
done

die() {
  echo "error: $*" >&2
  exit 1
}

require_env() {
  [ -n "${!1:-}" ] || die "$1 is required (see --help)"
}

# A felt-sized hex address that is not zero.
check_address() {
  local name="$1" value="$2"
  [[ "$value" =~ ^0x[0-9a-fA-F]{1,64}$ ]] || die "$name is not a hex address: $value"
  [[ "$value" =~ ^0x0+$ ]] && die "$name must not be zero"
  return 0
}

# Parses "<magnitude> <true|false>" into the two calldata felts "<magnitude> <1|0>".
tick_calldata() {
  local name="$1" value="$2" mag sign extra
  read -r mag sign extra <<<"$value"
  [[ "$mag" =~ ^[0-9]+$ ]] && [ -z "$extra" ] || die "$name must be '<magnitude> <true|false>', got: $value"
  case "$sign" in
    true) echo "$mag 1" ;;
    false) echo "$mag 0" ;;
    *) die "$name sign must be true or false, got: $value" ;;
  esac
}

require_env STARKETS_TREASURY
require_env STARKETS_GROWTH
require_env STARKETS_OWNER
require_env STARKETS_STRK_START_TICK
require_env STARKETS_USDC_START_TICK

TREASURY="$STARKETS_TREASURY"
GROWTH="$STARKETS_GROWTH"
OWNER="$STARKETS_OWNER"
KEEPER="${STARKETS_KEEPER:-$OWNER}"
STRK="${STARKETS_STRK:-$STRK_DEFAULT}"
USDC="${STARKETS_USDC:-$USDC_DEFAULT}"
EKUBO_CORE="${STARKETS_EKUBO_CORE:-$EKUBO_CORE_DEFAULT}"
EKUBO_POSITIONS="${STARKETS_EKUBO_POSITIONS:-$EKUBO_POSITIONS_DEFAULT}"
EKUBO_ROUTER="${STARKETS_EKUBO_ROUTER:-$EKUBO_ROUTER_DEFAULT}"
STAGE_THRESHOLD="${STARKETS_STAGE_THRESHOLD_USDC:-$STAGE_THRESHOLD_DEFAULT}"

for name in TREASURY GROWTH OWNER KEEPER STRK USDC EKUBO_CORE EKUBO_POSITIONS EKUBO_ROUTER; do
  check_address "$name" "${!name}"
done
[[ "$STAGE_THRESHOLD" =~ ^[0-9]+$ ]] || die "STARKETS_STAGE_THRESHOLD_USDC must be an integer"
[ "$STRK" != "$USDC" ] || die "STRK and USDC addresses must differ"

STRK_TICK="$(tick_calldata STARKETS_STRK_START_TICK "$STARKETS_STRK_START_TICK")"
USDC_TICK="$(tick_calldata STARKETS_USDC_START_TICK "$STARKETS_USDC_START_TICK")"

command -v scarb >/dev/null || die "scarb not found on PATH"
command -v sncast >/dev/null || die "sncast not found on PATH"

cd "$CONTRACTS_DIR"

SNCAST=(sncast --profile "$PROFILE")

# Prints the command in dry-run mode, otherwise runs it and prints the sncast JSON response.
# Output is the last JSON line of the response; failure aborts the script.
run_sncast() {
  if [ "$DRY_RUN" = 1 ]; then
    {
      printf '+'
      printf ' %q' "${SNCAST[@]}" --json --wait "$@"
      printf '\n'
    } >&2
    return 0
  fi
  # The raw output is kept in RAW_OUT (a global, so no subshell hides it). Callers persist
  # what identifies the on-chain effect before they parse anything else.
  local rc=0
  RAW_OUT="$("${SNCAST[@]}" --json --wait "$@" 2>&1)" || rc=$?
  if [ "$rc" != 0 ]; then
    echo "--- raw sncast output ---" >&2
    echo "$RAW_OUT" >&2
    echo "-------------------------" >&2
    die "sncast $1 failed (exit $rc). The transaction may still have been sent (for example a --wait timeout): check the deployer account on Voyager Sepolia before re-running. Re-running resumes from $STATE_FILE."
  fi
}

# json_field <field> <text>: first string value of "field" in the text, or nothing.
# Never fails, so a missing field cannot abort the script through pipefail.
json_field() {
  { printf '%s\n' "$2" | grep -o "\"$1\":\"[^\"]*\"" | head -n 1 | cut -d'"' -f4; } || true
}

# fail_parse <what> <hint>: print the raw sncast output and stop with resume instructions.
fail_parse() {
  echo "--- raw sncast output ---" >&2
  echo "$RAW_OUT" >&2
  echo "-------------------------" >&2
  die "$1. $2"
}

state_get() {
  [ -f "$STATE_FILE" ] || return 0
  grep "^$1=" "$STATE_FILE" | tail -n 1 | cut -d= -f2- || true
}

state_set() {
  [ "$DRY_RUN" = 1 ] && return 0
  mkdir -p "$DEPLOY_DIR"
  echo "$1=$2" >>"$STATE_FILE"
}

# declare_class <ContractName> -> prints the class hash. Skips the declare transaction if
# the class already exists on the network.
declare_class() {
  local name="$1" hash
  RAW_OUT="$(sncast --json utils class-hash --contract-name "$name" 2>&1)" || true
  hash="$(json_field class_hash "$RAW_OUT")"
  [ -n "$hash" ] || fail_parse "could not compute the class hash of $name" "No transaction was sent. Fix the build and re-run."
  if [ "$DRY_RUN" = 1 ]; then
    run_sncast declare --contract-name "$name" >&2
  elif "${SNCAST[@]}" --json get class --class-hash "$hash" >/dev/null 2>&1; then
    echo "$name already declared: $hash" >&2
  else
    # Nothing to parse: re-running re-checks the class on the network before declaring.
    run_sncast declare --contract-name "$name"
    echo "declared $name: $hash (tx $(json_field transaction_hash "$RAW_OUT"))" >&2
  fi
  echo "$hash"
}

# deploy_contract <state_key> <placeholder> <class_hash> <calldata...> -> prints the address.
deploy_contract() {
  local key="$1" placeholder="$2" class_hash="$3"
  shift 3
  local address
  address="$(state_get "$key")"
  if [ -n "$address" ]; then
    echo "$key already deployed: $address" >&2
    echo "$address"
    return 0
  fi
  if [ "$DRY_RUN" = 1 ]; then
    run_sncast deploy --class-hash "$class_hash" --constructor-calldata "$@" >&2
    echo "$placeholder"
    return 0
  fi
  # A recorded transaction without an address means a previous run lost the address.
  # Deploying again would orphan that contract, so stop and let the operator resolve it.
  local pending
  pending="$(state_get "${key}_tx")"
  [ -z "$pending" ] || die "$key was deployed in transaction $pending but its address was not recorded. Look the address up on Voyager Sepolia (the contract deployed by that transaction), add the line '$key=<address>' to $STATE_FILE and re-run."
  run_sncast deploy --class-hash "$class_hash" --constructor-calldata "$@"
  local tx
  tx="$(json_field transaction_hash "$RAW_OUT")"
  [ -z "$tx" ] || state_set "${key}_tx" "$tx"
  address="$(json_field contract_address "$RAW_OUT")"
  [ -n "$address" ] || fail_parse "deploy of $key succeeded but no contract address could be read (transaction hash: ${tx:-unknown})" "Look the address up on Voyager Sepolia from the transaction, or from the deployer account's recent transactions if the hash is unknown, add the line '$key=<address>' to $STATE_FILE and re-run. Do not re-run before that, it would deploy a duplicate."
  state_set "$key" "$address"
  echo "deployed $key: $address" >&2
  echo "$address"
}

# sncast builds the contracts itself (release profile) when it computes class hashes and
# declares, so the class hashes below always match the code on disk.
echo "Declaring classes" >&2
REGISTRY_CLASS="$(declare_class QuoteRegistry)"
FEE_ROUTER_CLASS="$(declare_class FeeRouter)"
TRADE_ROUTER_CLASS="$(declare_class TradeRouter)"
TOKEN_CLASS="$(declare_class LaunchToken)"
LAUNCHER_CLASS="$(declare_class Launcher)"

# QuoteRegistry(owner, initial: Span<(token, QuoteConfig { start_tick: i129, is_stock, enabled })>)
# Each entry is: token, tick magnitude, tick sign, is_stock = 0, enabled = 1.
# shellcheck disable=SC2086
REGISTRY="$(deploy_contract quote_registry QUOTE_REGISTRY_ADDRESS "$REGISTRY_CLASS" \
  "$OWNER" 2 \
  "$STRK" $STRK_TICK 0 1 \
  "$USDC" $USDC_TICK 0 1)"

# FeeRouter(owner, usdc, treasury, growth, stage_threshold_usdc: u256, keeper, ekubo_router)
FEE_ROUTER="$(deploy_contract fee_router FEE_ROUTER_ADDRESS "$FEE_ROUTER_CLASS" \
  "$OWNER" "$USDC" "$TREASURY" "$GROWTH" "$STAGE_THRESHOLD" 0 "$KEEPER" "$EKUBO_ROUTER")"

# TradeRouter(fee_router, ekubo_router). It reads the fee wallets from the FeeRouter on
# every swap.
TRADE_ROUTER="$(deploy_contract trade_router TRADE_ROUTER_ADDRESS "$TRADE_ROUTER_CLASS" \
  "$FEE_ROUTER" "$EKUBO_ROUTER")"

# Launcher(token_class_hash, quote_registry, fee_router, trade_router, core, positions, router)
LAUNCHER="$(deploy_contract launcher LAUNCHER_ADDRESS "$LAUNCHER_CLASS" \
  "$TOKEN_CLASS" "$REGISTRY" "$FEE_ROUTER" "$TRADE_ROUTER" \
  "$EKUBO_CORE" "$EKUBO_POSITIONS" "$EKUBO_ROUTER")"

# FeeRouter.set_launcher(launcher). Owner only, and it can be set once.
BLOCK="$(state_get block)"
if [ -z "$BLOCK" ]; then
  if [ "$DRY_RUN" = 1 ]; then
    run_sncast invoke --contract-address "$FEE_ROUTER" --function set_launcher --calldata "$LAUNCHER"
    BLOCK=BLOCK_NUMBER
  else
    TX_HASH="$(state_get set_launcher_tx)"
    if [ -z "$TX_HASH" ]; then
      run_sncast invoke --contract-address "$FEE_ROUTER" --function set_launcher --calldata "$LAUNCHER"
      TX_HASH="$(json_field transaction_hash "$RAW_OUT")"
      [ -n "$TX_HASH" ] || fail_parse "set_launcher was sent but no transaction hash could be read" "Find the set_launcher transaction on Voyager Sepolia, add the line 'set_launcher_tx=<hash>' to $STATE_FILE and re-run. Do not re-run before that: a second set_launcher reverts with ALREADY_SET."
      state_set set_launcher_tx "$TX_HASH"
    else
      echo "set_launcher already sent in $TX_HASH, reading its block" >&2
    fi
    RAW_OUT="$("${SNCAST[@]}" --json get tx-receipt "$TX_HASH" 2>&1)" || true
    BLOCK="$({ printf '%s\n' "$RAW_OUT" | grep -o '"block_number":[0-9]*' | head -n 1 | cut -d: -f2; } || true)"
    [ -n "$BLOCK" ] || fail_parse "could not read the block number of set_launcher transaction $TX_HASH" "The transaction hash is saved in $STATE_FILE. Re-run to retry the receipt lookup; set_launcher is not sent again."
    state_set block "$BLOCK"
  fi
else
  echo "set_launcher already sent (block $BLOCK)" >&2
fi

if [ "$DRY_RUN" = 1 ]; then
  echo "Dry run complete: nothing was sent and deployments/sepolia.json was not written." >&2
  exit 0
fi

mkdir -p "$DEPLOY_DIR"
cat >"$OUTPUT_FILE" <<EOF
{
  "launcher": "$LAUNCHER",
  "quote_registry": "$REGISTRY",
  "fee_router": "$FEE_ROUTER",
  "trade_router": "$TRADE_ROUTER",
  "token_class_hash": "$TOKEN_CLASS",
  "block": $BLOCK
}
EOF
echo "Wrote deployments/sepolia.json" >&2
