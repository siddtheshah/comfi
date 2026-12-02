param(
  [string]$RepoPath = (Get-Location).Path,
  [string]$RpcUrl = "http://127.0.0.1:8899",
  [string]$ProgramId = "3vzvgpB5MWB2cHGPRzWtRmKeQtZVfkffu6uygjoNDDYP",
  [string]$AppUrl = "http://127.0.0.1:5173"
)

$ErrorActionPreference = "Stop"

npm run build --workspace=@comfi/mcp-server --prefix $RepoPath

claude mcp add comfi `
  -e "COMFI_RPC_URL=$RpcUrl" `
  -e "COMFI_PROGRAM_ID=$ProgramId" `
  -e "COMFI_APP_URL=$AppUrl" `
  -- node "$RepoPath\extensions\comfi-mcp\dist\src\cli.js"
