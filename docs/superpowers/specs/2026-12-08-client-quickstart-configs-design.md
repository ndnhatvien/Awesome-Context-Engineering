# ACE Per-Client Quickstart & Config Generator Design (Phase 3)

## Summary

This spec defines **Phase 3 (Per-Client Setup & "Start in Minutes" Guide)** of ACE's context-delivery roadmap. Previously, `README.md` only documented a basic `claude_desktop_config.json` snippet (plus an unauthenticated `/api/mcp` Cloud snippet that returns `401 Unauthorized` after Bearer-header hardening). Phase 3 provides:

1. **A zero-dependency typed config generator (`src/cli/clientConfig.ts`)** and **`ace mcp-config` CLI command** producing platform-aware (`win32` vs `posix`) configurations and non-destructive config-file merges for **Claude Code**, **OpenAI Codex**, **Cursor**, **Windsurf**, and **Claude Desktop**.
2. **A dedicated "Start in Minutes" guide (`docs/QUICKSTART_CLIENTS.md`)** separating **Local (`stdio` — Zero-Key CPU ONNX or Remote/Loopback API)** vs **Cloud (`Streamable HTTP` + Bearer auth + optional BYOK headers)**.
3. **Automated documentation & generator tests (`tests/runtime/client-configs.test.ts`)** that parse and validate both generated outputs and every fenced `json` / `toml` block in `docs/QUICKSTART_CLIENTS.md`.

## Goals

- Cover all 4 target AI coding clients (**Claude Code**, **Codex**, **Cursor**, **Windsurf**) plus **Claude Desktop** compatibility, clearly split into **Local (`stdio`)** and **Cloud (`HTTP`)**.
- Handle real platform and client differences:
  - **Windows `.cmd` shim compatibility**: emit `"command": "cmd", "args": ["/c", "ace", "mcp"]` on `win32` for `stdio` clients that spawn executables without a shell.
  - **Claude Code**: support both `claude mcp add` CLI one-liners and `.mcp.json` (`type: "http"` + `headers.Authorization` in Cloud mode).
  - **Codex**: emit valid TOML (`~/.codex/config.toml`) using `[mcp_servers.ace]` for Local `stdio` and `[mcp_servers.ace_cloud]` with `url` + `bearer_token_env_var = "ACE_API_TOKEN"` (and optional `env_http_headers` for BYOK) in Cloud mode.
  - **Cursor**: emit `.cursor/mcp.json` (`command`/`args` for Local; `url` + `headers.Authorization` for Cloud).
  - **Windsurf**: emit `~/.codeium/windsurf/mcp_config.json` (`command`/`args` for Local; `serverUrl` + `headers.Authorization` per Cascade remote MCP schema for Cloud).
- Support non-destructive `--write [path]` merges that preserve existing MCP servers in JSON and TOML files.
- Keep `pnpm-lock.yaml` untouched (zero new npm dependencies so `pnpm install --frozen-lockfile` succeeds in CI).
- Fix the outdated Cloud MCP snippet and tool descriptions in `README.md`.

## Non-goals

- Interactive TUI prompts that block headless/CI automation.
- Modifying server authentication or MCP transport protocols.

## Architecture

```text
src/cli/
  clientConfig.ts                    # Config generator, non-destructive JSON/TOML merger, lightweight TOML validator
src/index.ts                         # Registers `ace mcp-config [client]`
docs/
  QUICKSTART_CLIENTS.md              # Tested 3-minute Local vs Cloud guide for Claude Code, Codex, Cursor, Windsurf
README.md                            # Prominent quickstart links + fixed Cloud Bearer auth snippet + synced 6-tool docs
tests/runtime/
  client-configs.test.ts             # Matrix tests (clients x modes x OS) + safe merge tests + doc fenced-block parser tests
```

## CLI Contract (`ace mcp-config`)

```bash
ace mcp-config [client]
  --mode <local|cloud>       # Deployment mode (default: local)
  --url <url>                # Cloud/HTTP MCP endpoint (default: https://your-ace-app.vercel.app/api/mcp)
  --token <token>            # Bearer token or placeholder for Cloud/HTTP mode
  --byok                     # Include BYOK Embedding/Reranker header placeholders in Cloud mode
  --platform <win32|posix>   # Target OS command convention (default: current OS)
  --write [path]             # Non-destructively merge into target config file (or default client path)
```

Supported `[client]` values: `claude-code`, `codex`, `cursor`, `windsurf`, `claude-desktop`, `all` (default `all` prints all 4 primary clients).
