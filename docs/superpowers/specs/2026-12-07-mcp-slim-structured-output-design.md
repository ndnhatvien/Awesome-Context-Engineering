# ACE MCP Slim & Structured Output Design (Phase 1)

## Summary

This spec defines **Phase 1 (MCP Cost Reduction & Structured Output)** of ACE's context-delivery roadmap. Instead of modifying the hybrid retrieval algorithm, Phase 1 optimizes the MCP boundary where ACE meets LLM hosts:

1. **Deduplicate and slim `tools/list` schemas** across stdio (`src/mcp/server.ts`), HTTP (`src/mcp/httpServer.ts`), and Vercel serverless (`api/mcp.ts`) via a single registry (`src/mcp/toolRegistry.ts`).
2. **Measure MCP token cost** for `tools/list` (per tool and total) and individual tool responses (`textTokens`, `structuredTokens`, `totalResponseTokens`) via `src/mcp/tokenMetrics.ts`.
3. **Return compact `structuredContent`** alongside `content: [{ type: 'text', text }]` in `codebase-retrieval` (and `/api/search`) without duplicating raw code blocks.

## Baseline Measurements

Measured on `JSON.stringify({ tools })` using `SavingsLedger.estimateTokens` (~3.8 chars/token):

| Surface | File | Tools Exposed | JSON Chars | Est. Tokens | Issues Identified |
|---|---|---:|---:|---:|---|
| Stdio | `src/mcp/server.ts` | 6 | 9,384 | 2,470 | Verbose prompt rules in `description`; omits `response_mode`, globs, `source_code_only`, `cost_aware_ranking` |
| HTTP | `src/mcp/httpServer.ts` | 6 | 8,284 | 2,180 | Duplicate definitions; `POST /mcp` left `generate-commit-message` and `detect-tasks` stubbed |
| Serverless | `api/mcp.ts` | 4 | 1,643 | 433 | Missing `codebase-impact` and `detect-tasks`; outdated `agent-memory` enum and `expand-chunk` required fields |

## Goals

- Cut `tools/list` payload size for all 6 tools from **9,384 chars (~2,470 tokens)** to **≤ 3,200 chars (≤ 850 tokens)** (>65% reduction).
- Guarantee 1:1 schema alignment between `MCP_TOOLS` JSON Schemas and the 6 Zod validation schemas in `src/mcp/tools/`.
- Expose high-leverage token-saving parameters (`response_mode`, `raw_top_n`, `include_globs`, `exclude_globs`, `source_code_only`, `include_languages`, `exclude_languages`, `cost_aware_ranking`) concisely in `codebase-retrieval`.
- Share a single `dispatchMcpToolCall()` across stdio, HTTP SDK, HTTP `POST /mcp`, and serverless `api/mcp.ts`.
- Emit MCP-compliant `structuredContent` on `codebase-retrieval` containing structured file/segment/seed navigation metadata and token telemetry, without duplicating code strings already present in `content[0].text`.
- Ensure `chunkId` values in `structuredContent` (`<filePath>#L<startLine>-<endLine>`) work directly when passed to `expand-chunk`.

## Non-goals

- Changing hybrid vector + FTS retrieval, RRF fusion, reranking, or `GraphExpander` scoring.
- Replacing the existing `content: [{ type: 'text', text }]` output (must remain backwards-compatible).
- Introducing an external MCP proxy process.

## Architecture

```text
src/mcp/
  tokenMetrics.ts      # Token estimation for tools/list and CallToolResult payloads
  toolRegistry.ts      # Single source of truth: MCP_TOOLS, MCP_TOOL_NAMES, dispatchMcpToolCall()
  server.ts            # Stdio transport -> consumes MCP_TOOLS + dispatchMcpToolCall()
  httpServer.ts        # Express + StreamableHTTP -> consumes MCP_TOOLS + dispatchMcpToolCall()
  tools/
    codebaseRetrieval.ts # Emits content + compact structuredContent + tokenMetrics
    expandChunk.ts       # Supports #L<start>-<end> chunk_id spans directly
api/
  mcp.ts               # Serverless JSON-RPC -> consumes MCP_TOOLS + dispatchMcpToolCall()
  search.ts            # REST search -> automatically forwards structuredContent
```

### 1. Shared Registry & Dispatcher (`src/mcp/toolRegistry.ts`)

- `MCP_TOOLS`: Readonly array of 6 MCP tool definitions (`codebase-retrieval`, `expand-chunk`, `codebase-impact`, `agent-memory`, `detect-tasks`, `generate-commit-message`) with concise 1-2 sentence descriptions and compact property descriptions.
- `isKnownMcpTool(name: string)`: Fast membership check so HTTP `POST /mcp` and `api/mcp.ts` preserve their 404 unknown-tool JSON-RPC semantics before dispatching.
- `dispatchMcpToolCall(name, rawArgs, options)`: Parses `rawArgs` with the tool's Zod schema and invokes the corresponding handler, forwarding optional `onProgress` to `handleCodebaseRetrieval`.

### 2. Token Telemetry (`src/mcp/tokenMetrics.ts`)

- `measureToolsListTokens(tools)`: Computes total JSON character length, estimated tokens (`SavingsLedger.estimateTokens`), and per-tool character/token breakdown, plus comparison against the legacy baseline (`LEGACY_STDIO_TOOLS_BASELINE = { chars: 9384, tokens: 2470 }`).
- `measureToolResponseTokens(response)`: Computes `textTokens` (from `content` blocks), `structuredTokens` (from `JSON.stringify(structuredContent)` when present), and `totalResponseTokens`.

### 3. Compact `structuredContent` (`src/mcp/tools/codebaseRetrieval.ts`)

Every non-error `handleCodebaseRetrieval` response includes:

```ts
export interface CodebaseRetrievalStructuredContent {
  mode: 'overview' | 'raw' | 'skeleton';
  summary: {
    seedCount: number;
    fileCount: number;
    segmentCount: number;
  };
  filters?: {
    includeGlobs?: string[];
    excludeGlobs?: string[];
    includeLanguages?: string[];
    excludeLanguages?: string[];
    sourceCodeOnly?: boolean;
  };
  files: Array<{
    filePath: string;
    language: string;
    segments: Array<{
      chunkId: string;
      startLine: number;
      endLine: number;
      breadcrumb?: string;
    }>;
  }>;
  seeds: Array<{
    chunkId: string;
    filePath: string;
    chunkIndex: number;
    score: number;
    source: string;
  }>;
  tokenMetrics: {
    textTokens: number;
    structuredTokens: number;
    totalResponseTokens: number;
    baselineTokens?: number;
    savedTokens?: number;
    reductionPct?: number;
  };
}
```

All `breadcrumb` strings in `structuredContent` are passed through `SecretScrubber.scrub()` so no credential in comments/signatures can leak via structured metadata.

### 4. Line-Span `chunk_id` Support (`src/mcp/tools/expandChunk.ts`)

When `chunk_id` has a line-span suffix (`src/foo.ts#L10-25` or `src/foo.ts#10-25`) and explicit `start_line` / `end_line` arguments are omitted, `handleExpandChunk` automatically extracts lines `10..25` instead of returning the entire file. Legacy `src/foo.ts#2` identifiers and explicit `start_line` / `end_line` parameters continue to work unchanged.

## Testing & Verification

`tests/runtime/mcp-slim-registry.test.ts` verifies:
1. All 6 tools exist in `MCP_TOOLS`, and every property key and enum value in `MCP_TOOLS` matches the underlying Zod schemas in `src/mcp/tools/`.
2. `measureToolsListTokens(MCP_TOOLS)` proves ≥ 65% token reduction vs the 2,470-token baseline (`tokens <= 850`).
3. Stdio/HTTP/serverless surfaces all expose the exact same 6 tool names, and HTTP `POST /mcp` executes `detect-tasks` and `generate-commit-message` instead of returning stub errors.
4. `codebase-retrieval` formatting builds compact `structuredContent` without duplicate raw code strings, scrubs secrets in breadcrumbs, records accurate `tokenMetrics`, and produces `chunkId` spans directly consumable by `handleExpandChunk`.
