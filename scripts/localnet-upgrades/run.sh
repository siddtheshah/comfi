#!/usr/bin/env bash
set -euo pipefail

WORKSPACE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
source "$WORKSPACE_DIR/scripts/ensure-localnet-tools.sh"

RPC_PORT="${COMFI_UPGRADE_RPC_PORT:-18949}"
if [[ ! "$RPC_PORT" =~ ^[0-9]{4,5}$ ]] || (( 10#$RPC_PORT < 1024 || 10#$RPC_PORT > 65501 )); then
  echo 'COMFI_UPGRADE_RPC_PORT must be between 1024 and 65501.' >&2
  exit 1
fi
RPC_PORT="$((10#$RPC_PORT))"
RPC_URL="http://127.0.0.1:$RPC_PORT"
if solana --url "$RPC_URL" cluster-version >/dev/null 2>&1; then
  echo "A validator already uses $RPC_URL." >&2
  exit 1
fi

test_dir="$(mktemp -d /tmp/comfi-upgrades.XXXXXX)"
validator_pid=''
cleanup() {
  local result=$?
  trap - EXIT INT TERM
  if [[ -n "$validator_pid" ]]; then
    kill "$validator_pid" 2>/dev/null || true
    wait "$validator_pid" 2>/dev/null || true
  fi
  if (( result != 0 )) && [[ -f "$test_dir/validator.log" ]]; then
    tail -30 "$test_dir/validator.log" >&2
  fi
  rm -rf "$test_dir"
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

build_dir="$test_dir/source"
mkdir -p "$build_dir/programs" "$build_dir/target/deploy"
cp "$WORKSPACE_DIR"/{Anchor.toml,Cargo.toml,Cargo.lock} "$build_dir/"
cp -R "$WORKSPACE_DIR"/programs/{comfi,user-account,reference-automations} "$build_dir/programs/"
cp -R "$build_dir/programs" "$test_dir/original-programs"
install -m 0600 "$build_dir/programs/comfi/localnet-keypair.json" "$build_dir/target/deploy/comfi-keypair.json"
install -m 0600 "$build_dir/programs/user-account/localnet-keypair.json" "$build_dir/target/deploy/user_account-keypair.json"

cd "$build_dir"
for phase in baseline instruction field; do
  build_options=()
  if [[ "$phase" != baseline ]]; then
    # Each variant is compared against the same local source.
    cp -R "$test_dir"/original-programs/{comfi,user-account} programs/
    node "$WORKSPACE_DIR/scripts/localnet-upgrades/build-variants.mjs" "$build_dir" "$phase"
    build_options+=(--no-idl)
  fi
  echo "Building upgrade fixture: $phase"
  anchor build --program-name comfi ${build_options[@]+"${build_options[@]}"}
  anchor build --program-name user_account ${build_options[@]+"${build_options[@]}"} -- --features testing
  mkdir "$test_dir/$phase"
  cp target/deploy/{comfi,user_account}.so "$test_dir/$phase/"
done

solana-test-validator --ledger "$test_dir/ledger" --bind-address 127.0.0.1 --rpc-port "$RPC_PORT" \
  --faucet-port "$((RPC_PORT + 2))" --gossip-port "$((RPC_PORT + 3))" \
  --dynamic-port-range "$((RPC_PORT + 3))-$((RPC_PORT + 33))" >"$test_dir/validator.log" 2>&1 &
validator_pid=$!
for attempt in $(seq 1 60); do
  kill -0 "$validator_pid"
  if solana --url "$RPC_URL" cluster-version >/dev/null 2>&1; then break; fi
  if [[ "$attempt" == 60 ]]; then
    echo "Validator did not become ready at $RPC_URL." >&2
    exit 1
  fi
  sleep 1
done

solana-keygen new --no-bip39-passphrase --silent --outfile "$test_dir/payer.json"
solana --url "$RPC_URL" airdrop 50 "$(solana-keygen pubkey "$test_dir/payer.json")"
node "$WORKSPACE_DIR/scripts/localnet-upgrades/test-upgrades.mjs" "$RPC_URL" "$test_dir"
