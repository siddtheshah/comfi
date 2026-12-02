#!/usr/bin/env bash
set -euo pipefail

COMFI_REPO_PATH="${1:-$(pwd)}"
COMFI_RPC_URL="${COMFI_RPC_URL:-http://127.0.0.1:8899}"
COMFI_PROGRAM_ID="${COMFI_PROGRAM_ID:-3vzvgpB5MWB2cHGPRzWtRmKeQtZVfkffu6uygjoNDDYP}"
COMFI_APP_URL="${COMFI_APP_URL:-http://127.0.0.1:5173}"

npm run build --workspace=@comfi/mcp-server --prefix "$COMFI_REPO_PATH"

claude mcp add comfi \
  -e "COMFI_RPC_URL=${COMFI_RPC_URL}" \
  -e "COMFI_PROGRAM_ID=${COMFI_PROGRAM_ID}" \
  -e "COMFI_APP_URL=${COMFI_APP_URL}" \
  -- node "${COMFI_REPO_PATH}/extensions/comfi-mcp/dist/src/cli.js"
