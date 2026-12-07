# ACE Session Lifecycle Hooks Design (Phase 4)

## Summary

This spec defines **Phase 4 (Automatic Session Context Injection & Pre-Compact Snapshot)** of ACE's context-delivery roadmap. Previously, `src/memory/hooksGenerator.ts` generated a `SessionStart` hook script that invoked `spawnSync('npx', ['ace', ...])` (which failed silently with `ENOENT` on Windows without `.cmd`, incurred ~1–2s `npx` startup overhead on POSIX, and wrote a legacy flat `{ matcher, command }` object to `.claude/settings.json`). Phase 4 hardens cross-OS `SessionStart` execution, adds an opt-in rolling `PreCompact` working-state snapshot hook, and provides built-in latency and token budget benchmarking (`ace memory benchmark-hooks`).

## Goals

- **Cross-OS reliability & low latency**: Execute ACE's compiled CLI entry (`dist/index.js`) directly via `process.execPath` (`node <entry>`) without `npx`, with safe fallbacks (`ACE_CLI_ENTRY`, repo `dist/index.js`, and OS-aware `ace` / `cmd.exe /d /s /c ace`).
- **Claude Code current hook schema**: Write nested `{ matcher: ".*", hooks: [{ type: "command", command: "node \".claude/hooks/<script>.mjs\"" }] }` entries in `.claude/settings.json`, automatically upgrading legacy flat ACE entries while preserving third-party hooks.
- **Zero-token empty state**: When a repository has 0 recorded memory items, `SessionStart` emits empty `additionalContext` (0 injected tokens) rather than an empty Markdown banner.
- **Opt-in rolling `PreCompact` hook (`--pre-compact` / `include_pre_compact: true`)**:
  - Reads Claude Code's `PreCompact` stdin JSON (`transcript_path`, `trigger`, `custom_instructions`).
  - Captures current git branch + up to 12 dirty/modified files (`git status --porcelain -b`) and the latest user objective from the last 16 KB of `transcript_path`.
  - Scrubs all captured text through `SecretScrubber.scrub()` and enforces a strict character cap (default `600` chars, ~150 tokens).
  - Replaces any previous `pre-compact-snapshot`-tagged row in `agent_memory` so repeated `/compact` cycles never accumulate unbounded rows.
- **Empirical measurement before broader rollout**: Provide `benchmarkLifecycleHooks()` and `ace memory benchmark-hooks [path] [--iterations N] [--json]` measuring subprocess wall-clock latency (`mean`, `p50`, `p95` ms) and `injectedTokens`.

## Non-goals

- Enabling `PreCompact` globally without explicit opt-in (`includePreCompact` defaults to `false`).
- Reading entire multi-megabyte conversation transcripts (strictly bounded to a 16 KB tail read).

## Architecture

```text
src/memory/
  hooksGenerator.ts        # setupClaudeCodeHooks(), capturePreCompactSnapshot(), benchmarkLifecycleHooks()
  index.ts                 # Re-exports new hook types and functions
src/mcp/
  tools/agentMemory.ts     # Adds optional include_pre_compact boolean for action="setup_hooks"
  toolRegistry.ts          # Exposes include_pre_compact in slim MCP_TOOLS (staying <= 850 tokens)
src/index.ts               # Adds `--pre-compact`, `ace memory capture-compact`, and `ace memory benchmark-hooks`
tests/runtime/
  lifecycle-hooks.test.ts  # Subprocess e2e execution, secret scrubbing, rolling upsert, settings migration, latency/token benchmark
```
