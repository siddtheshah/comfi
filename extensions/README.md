# ComFi AI Extensions & Local MCP Server

This directory contains the local Model Context Protocol (MCP) server for ComFi and installable bridges for major AI clients so users can connect their own AI subscriptions (Antigravity, Claude, ChatGPT, Cursor, Codex, and Chrome WebMCP) without ever exposing wallet private keys.

## Architecture

- **[`extensions/comfi-mcp`](./comfi-mcp)**: Local Node.js MCP server supporting both `stdio` (default) and local `127.0.0.1:3847` Streamable HTTP/REST (`--http`).
  - Read tools query Solana RPC directly (`comfi_get_network_status`, `comfi_list_pools`, `comfi_get_pool_governance`, `comfi_get_member_status`).
  - Write actions use `comfi_prepare_action_link` to return a ComFi web app deep-link for wallet signing in the browser.
- **[`extensions/bridges`](./bridges)**: Ready-to-install configs, plugins, and scripts for:
  - **Antigravity** (`bridges/antigravity`)
  - **Claude Desktop & Claude Code** (`bridges/claude`)
  - **ChatGPT** (`bridges/chatgpt`)
  - **Cursor** (`bridges/cursor`)
  - **OpenAI Codex CLI** (`bridges/codex`)
  - **Chrome / WebMCP** (`bridges/chrome-webmcp`)
- **[`extensions/manifest.json`](./manifest.json)**: Deterministic SHA-256 checksums and GitHub verification links for every file, also embedded in `@comfi/web` and exposed in HTML page metadata (`<head>`).

## Quick Start

```bash
# 1. Build the local MCP server
npm run build --workspace=@comfi/mcp-server

# 2. Run in stdio mode (for Antigravity, Claude, Cursor, Codex)
npm run start --workspace=@comfi/mcp-server

# Or run in local HTTP mode (for ChatGPT / Chrome WebMCP bridge)
npm run start:http --workspace=@comfi/mcp-server

# 3. Regenerate verification checksums & web manifest after edits
npm run extensions:manifest
```
