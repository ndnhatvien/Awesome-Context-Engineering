# ACE Reproducible Benchmark Report (ace-self-benchmark.v1)

## Metadata & Reproducibility

- **Dataset**: `benchmarks/ace-self-benchmark.v1.json` (24 real tasks)
- **Pinned Commit**: `1e1a568` | **Evaluated Commit**: `1e1a568` (git-worktree, exact match)
- **Corpus Size**: 322 indexed files, 2752 AST chunks
- **Token Budget**: 4,000 tokens (~3.8 chars/token)
- **Environment**: `win32/x64`, Node `v25.3.0`, rg backend: `ripgrep-binary`
- **Reproduce Command**:
  ```bash
  pnpm benchmark:repro
  ```

## Overall Comparison

| Engine | MRR | Recall@1 | Recall@3 | Recall@5 | nDCG@1 | nDCG@3 | nDCG@5 | TaskReady@4000t | Mean Tokens (p95) | Query p50 / p95 (ms) | Index (ms) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `rg-baseline` | 0.518 | 0.222 | 0.389 | 0.542 | 0.333 | 0.362 | 0.430 | **37.5%** | 28,529 (57,596) | 196.7 / 221.7 | 0 |
| `ace-lexical-packer` | 0.655 | 0.319 | 0.667 | 0.764 | 0.500 | 0.606 | 0.640 | **83.3%** | 3,761 (4,215) | 116.3 / 146.4 | 2519 |
| `ace-skeleton` | 0.655 | 0.319 | 0.667 | 0.764 | 0.500 | 0.606 | 0.640 | **79.2%** | 2,519 (3,847) | 116.5 / 146.5 | 2519 |

## Task-Resolution Readiness by Category (Budget = 4,000 tokens)

| Engine | `bug_localization` | `architecture_intent` | `multi_file_edit` | Notes |
|---|---:|---:|---:|---|
| `rg-baseline` | 40.0% | 37.5% | 33.3% | ripgrep binary (read top-5 full files) |
| `ace-lexical-packer` | 70.0% | 100.0% | 83.3% | offline AST chunks + FTS5 + PathRecall + RRF + ContextPacker (overview) |
| `ace-skeleton` | 70.0% | 87.5% | 83.3% | offline AST chunks + FTS5 + PathRecall + RRF + ContextPacker (AST skeleton) |

## Interpretation Notes

- **`rg-baseline`** uses multi-term case-insensitive matching ranked by distinct query-term coverage and term density, then reads the top-5 matched files in order (simulating an agent without context packing). When large source files rank ahead of secondary files, reading whole files exhausts the 4,000-token budget before reaching all required target symbols.
- **`ace-lexical-packer`** runs 100% offline with zero API keys using ACE's AST `SemanticSplitter`, SQLite FTS5 (`chunks_fts` + `files_fts`), `PathRecall`, RRF fusion, and `ContextPacker` to merge and slice only relevant code segments per file.
- **`ace-skeleton`** applies AST skeleton folding on top of `ContextPacker`, further reducing delivered tokens while keeping signatures and `expand-chunk` pointers.
- To evaluate full vector + reranker hybrid search on the same dataset when `EMBEDDINGS_*` and `RERANK_*` (or `EMBEDDINGS_PROVIDER=local`) are configured, run `pnpm benchmark:repro -- --hybrid`.
