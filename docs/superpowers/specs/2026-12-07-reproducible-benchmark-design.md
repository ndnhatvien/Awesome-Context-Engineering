# ACE Reproducible Benchmark Design (Phase 2)

## Summary

This spec defines **Phase 2 (Reproducible Benchmark & `rg` Baseline)** of ACE's context-delivery roadmap. Previously, `src/search/eval/runOfflineBenchmark.ts` only scored pre-recorded static `retrieved` arrays in a 2-query toy fixture (`tests/benchmark/fixtures/sample-offline-benchmark.jsonl`). Phase 2 introduces a reproducible, live repository evaluation suite pinned to a fixed Git commit (`1e1a568`) that anyone can rerun in seconds without paid API keys, while also supporting `--hybrid` evaluation when Embedding/Reranker providers are configured.

## Goals

- Provide a versioned, realistic 24-task dataset (`benchmarks/ace-self-benchmark.v1.json`) pinned to commit `1e1a568` covering three real engineering task categories:
  1. `bug_localization`: pinpointing validation, locking, SSRF, rate-limiting, and index self-healing logic.
  2. `architecture_intent`: natural-language behavioral questions without exact filenames.
  3. `multi_file_edit`: cross-module changes requiring coordinated context across 2–3 files within a bounded token budget.
- Materialize an immutable snapshot of `pinnedCommit` via `git worktree add --detach` (falling back gracefully to `--working-tree` with `commitMismatch: true` in shallow clones).
- Compare side-by-side on identical queries:
  1. **`rg` baseline**: multi-term ripgrep file ranking (`rg -i -c` with deterministic Node fallback if `rg` is absent) + token cost of reading top-K full files.
  2. **`ace-lexical-packer` (100% offline)**: real ACE AST `SemanticSplitter` + SQLite `chunks_fts` + `files_fts` + `PathRecall` + RRF fusion + neighbor/breadcrumb expansion + `ContextPacker` (`overview` mode).
  3. **`ace-skeleton` (100% offline)**: same retrieval pipeline formatted with AST `skeleton` compression.
  4. **`ace-hybrid` (optional `--hybrid`)**: full `SearchService.buildContextPack` (Vector + Lexical + Path + Reranker + `GraphExpander` + `ContextPacker`) when Embedding/Reranker is configured.
- Measure and report:
  - **Ranking metrics**: `Recall@1`, `Recall@3`, `Recall@5`, `MRR`, `nDCG@3`, `nDCG@5`.
  - **Task-resolution readiness (`TaskReady@Budget`)**: fraction of tasks where **all** ground-truth `targetSymbols` appear inside the delivered context truncated to `tokenBudget` (default `4,000` tokens).
  - **Latency & token cost**: index build time (`ms`), per-query latency (`mean`, `p50`, `p95` ms), and delivered tokens per query (`mean`, `p95`).
- Enforce honest reporting: `docs/benchmarks/ace-repro-benchmark.md` is generated directly by `runReproBenchmark.ts --markdown` from an actual run, never hand-authored.

## Non-goals

- Committing binary LanceDB vector snapshots into Git.
- Modifying existing `sample-offline-benchmark.jsonl` unit tests (`offline-benchmark.test.ts` remains intact).
- Claiming unverified improvements without reproducible CLI output.

## Architecture

```text
benchmarks/
  ace-self-benchmark.v1.json         # 24 real queries + graded relevance + targetSymbols + pinnedCommit
src/search/eval/
  reproBenchmark.ts                  # Dataset loader, git worktree snapshotter, rg runner, ACE offline/hybrid runners, metrics aggregator, Markdown/JSON formatter
  runReproBenchmark.ts               # CLI entry point (pnpm benchmark:repro)
docs/benchmarks/
  ace-repro-benchmark.md             # Generated directly from runReproBenchmark.ts
tests/benchmark/
  repro-benchmark.test.ts            # Automated regression tests for rg baseline, ACE offline runner, TaskReady@Budget, and report generation
```

## Metrics Definition

1. **File Ranking (`Recall@K`, `MRR`, `nDCG@K`)**: Computed via `evaluateBenchmarkCases()` in `src/search/eval/metrics.ts` over unique ranked relative file paths.
2. **Delivered Tokens**: Estimated via `SavingsLedger.estimateTokens(deliveredText)` (~3.8 chars/token).
   - For `rg`, an agent without ACE reads the ranked matched files in order (up to Top-5 files); `deliveredTokens` measures the Top-5 full-file read cost (and `budgetedText` slices at `tokenBudget * 3.8` chars to test what fits inside the 4,000-token window).
   - For `ace-lexical-packer`, `ace-skeleton`, and `ace-hybrid`, `deliveredText` is the formatted MCP text response produced by `formatRetrievalMcpResponse()`.
3. **`TaskReady@Budget`**: For a task with `targetSymbols = [s_1, ..., s_m]`, the task scores `1` if every `s_i` appears in `deliveredText.slice(0, Math.floor(tokenBudget * 3.8))`, else `0`. Averaged across all tasks (and per category).
