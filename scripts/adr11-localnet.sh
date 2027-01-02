#!/usr/bin/env bash
# Prerequisites: anchor build -p reference_automations && anchor build -p comfi -- --features testing
set -euo pipefail
case "${1:-}" in
  funding) port=18520; script=test-release-funding ;;
  settlement) port=18220; script=test-rollover-settlement ;;
  recovery) port=18620; script=test-closure-claims; export COMFI_TEST_RECOVERY=1 ;;
  ballot) port=18820; script=test-closure-claims; export COMFI_TEST_BALLOT=1 ;;
  closure) port=18320; script=test-closure-claims ;;
  automation) port=18420; script=verify-automation-localnet ;;
  *) echo 'Expected funding, settlement, ballot, closure, recovery or automation' >&2; exit 2 ;;
esac
shift
if (( $# > 0 )); then
  case "$#:$script:$1" in
    1:verify-automation-localnet:--provider-failure) ;;
    1:test-release-funding:vtc|1:test-release-funding:shortfall|1:test-release-funding:exact|1:test-release-funding:conflict|1:test-release-funding:surplus|\
    1:test-release-funding:defer|1:test-release-funding:unavailable|1:test-release-funding:pages|1:test-release-funding:terminal) ;;
    *) echo 'Unexpected scenario argument' >&2; exit 2 ;;
  esac
fi
source scripts/ensure-localnet-tools.sh
export COMFI_LOCALNET_RPC="http://127.0.0.1:$port"
if solana --url "$COMFI_LOCALNET_RPC" cluster-version >/dev/null 2>&1; then
  echo "Validator already listening on $port" >&2
  exit 1
fi
work="$(mktemp -d /tmp/comfi-release.XXXXXX)"
export COMFI_LOCALNET_STATE_DIR="$work/state"
mkdir "$COMFI_LOCALNET_STATE_DIR"
pid=''
cleanup() {
  if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
    kill "$pid"
    wait "$pid" 2>/dev/null || true
  fi
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
start_validator() {
  solana-test-validator "$@" --ledger "$work/ledger-$COMFI_RELEASE_STAGE" --bind-address 127.0.0.1 \
    --rpc-port "$port" --faucet-port "$((port+2))" --gossip-port "$((port+3))" \
    --dynamic-port-range "$((port+4))-$((port+60))" \
    --bpf-program 3vzvgpB5MWB2cHGPRzWtRmKeQtZVfkffu6uygjoNDDYP target/deploy/comfi.so \
    --bpf-program H9vsDaGhtaWae7F1TvnQ8R8frNbeTdRUg3XYEvtqN1BK target/deploy/reference_automations.so \
    >"$work/validator.log" 2>&1 &
  pid=$!
  for _ in {1..60}; do
    if ! kill -0 "$pid" 2>/dev/null; then tail -40 "$work/validator.log" >&2; exit 1; fi
    if solana --url "$COMFI_LOCALNET_RPC" cluster-version >/dev/null 2>&1; then break; fi
    sleep 1
  done
  solana --url "$COMFI_LOCALNET_RPC" cluster-version
}
export COMFI_RELEASE_STAGE=0
start_validator
node scripts/initialize-release-fixture.mjs
if [[ "$script" == verify-automation-localnet ]]; then
  node scripts/create-test-pool.mjs --operation=next --administrator="$COMFI_LOCALNET_STATE_DIR/administrator.json"
else
  set -- "$COMFI_LOCALNET_RPC" "$@"
fi
# Each numbered directory is a synthetic genesis for the next time window.
while true; do
  node "scripts/$script.mjs" "$@"
  next=$((COMFI_RELEASE_STAGE + 1))
  seed="$COMFI_LOCALNET_STATE_DIR/seed-$next"
  [[ -d "$seed" ]] || break
  (( next <= 16 )) || { echo 'Too many fixture stages' >&2; exit 1; }
  kill "$pid"
  wait "$pid" 2>/dev/null || true
  pid=''
  COMFI_RELEASE_STAGE="$next"
  start_validator --account-dir "$seed"
done
