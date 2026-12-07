/**
 * MCP 统一精简工具注册表与调用分发中心 (MCP Slim Registry)
 *
 * 作为 stdio、HTTP Server 与 Serverless API 三端的单一真相源：
 * 1. 消除三端重复且不一致的 schema 声明
 * 2. 压缩冗长工具说明以降低每次会话的 tools/list Token 成本
 * 3. 统一 Zod 参数校验与 handler 分发逻辑
 */

import type { ProgressCallback } from './tools/codebaseRetrieval.js';
import {
  agentMemorySchema,
  codebaseImpactSchema,
  codebaseRetrievalSchema,
  detectTasksSchema,
  expandChunkSchema,
  generateCommitMessageSchema,
  handleAgentMemory,
  handleCodebaseImpact,
  handleCodebaseRetrieval,
  handleDetectTasks,
  handleExpandChunk,
  handleGenerateCommitMessage,
} from './tools/index.js';

export interface McpToolDefinition {
  name: McpToolName;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, Record<string, unknown>>;
    required: readonly string[];
  };
}

export type McpToolCallResult = {
  [key: string]: unknown;
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

export const MCP_TOOL_NAMES = [
  'codebase-retrieval',
  'expand-chunk',
  'codebase-impact',
  'agent-memory',
  'detect-tasks',
  'generate-commit-message',
] as const;

export type McpToolName = (typeof MCP_TOOL_NAMES)[number];

/**
 * 精简且与 Zod Schema 1:1 对齐的 6 个核心 MCP 工具声明
 */
export const MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'codebase-retrieval',
    description:
      'Primary hybrid (semantic + lexical) code search. Use first to locate logic; pair natural-language intent with exact known symbols.',
    inputSchema: {
      type: 'object',
      properties: {
        repo_path: { type: 'string' },
        information_request: {
          type: 'string',
          description: 'Natural-language goal or behavior to find.',
        },
        technical_terms: {
          type: 'array',
          items: { type: 'string' },
          description: 'Exact known identifiers (hard filter).',
        },
        response_mode: {
          type: 'string',
          enum: ['overview', 'raw', 'skeleton'],
        },
        raw_top_n: { type: 'number' },
        include_globs: { type: 'array', items: { type: 'string' } },
        exclude_globs: { type: 'array', items: { type: 'string' } },
        source_code_only: {
          type: 'boolean',
          description: 'Exclude docs/config files.',
        },
        include_languages: { type: 'array', items: { type: 'string' } },
        exclude_languages: { type: 'array', items: { type: 'string' } },
        cost_aware_ranking: { type: 'boolean' },
      },
      required: ['repo_path', 'information_request'],
    },
  },
  {
    name: 'expand-chunk',
    description: 'Expand full source lines for a chunk_id ("file#L10-25") or file_path line span.',
    inputSchema: {
      type: 'object',
      properties: {
        repo_path: { type: 'string' },
        chunk_id: { type: 'string', description: 'e.g. "src/a.ts#L10-25"' },
        file_path: { type: 'string' },
        start_line: { type: 'number' },
        end_line: { type: 'number' },
      },
      required: ['repo_path'],
    },
  },
  {
    name: 'codebase-impact',
    description: 'Find affected files and tests for target TS/JS file(s) or symbol(s).',
    inputSchema: {
      type: 'object',
      properties: {
        repo_path: { type: 'string' },
        target: {
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
          description: 'File path, "file:symbol", or symbol.',
        },
        mode: { type: 'string', enum: ['impact', 'affected'] },
        depth: { type: 'number' },
        tests_only: { type: 'boolean' },
        include_paths: { type: 'boolean' },
      },
      required: ['repo_path', 'target'],
    },
  },
  {
    name: 'agent-memory',
    description:
      'Record/query project memory (failure, strategy, constraint, decision), compile context, or setup Claude hooks.',
    inputSchema: {
      type: 'object',
      properties: {
        repo_path: { type: 'string' },
        action: {
          type: 'string',
          enum: [
            'record_failure',
            'record_strategy',
            'record_constraint',
            'record_decision',
            'query',
            'compile_context',
            'setup_hooks',
          ],
        },
        title: { type: 'string' },
        content: { type: 'string' },
        target_files: { type: 'array', items: { type: 'string' } },
        tags: { type: 'array', items: { type: 'string' } },
        priority: { type: 'number' },
        query: { type: 'string' },
        task: { type: 'string' },
        max_chars: { type: 'number' },
        include_pre_compact: { type: 'boolean' },
      },
      required: ['repo_path', 'action'],
    },
  },
  {
    name: 'detect-tasks',
    description:
      'List runnable project scripts from package.json, Makefile, Justfile, deno.json, or Cargo.toml.',
    inputSchema: {
      type: 'object',
      properties: {
        repo_path: { type: 'string' },
      },
      required: ['repo_path'],
    },
  },
  {
    name: 'generate-commit-message',
    description: 'Generate a commit message from staged git changes.',
    inputSchema: {
      type: 'object',
      properties: {
        repo_path: { type: 'string' },
        style: { type: 'string', enum: ['conventional', 'simple', 'detailed'] },
        include_body: { type: 'boolean' },
      },
      required: ['repo_path'],
    },
  },
];

const KNOWN_TOOL_SET = new Set<string>(MCP_TOOL_NAMES);

export function isKnownMcpTool(name: string | undefined): name is McpToolName {
  return typeof name === 'string' && KNOWN_TOOL_SET.has(name);
}

/**
 * 统一校验并分发 MCP 工具调用
 */
export async function dispatchMcpToolCall(
  name: string,
  rawArgs: unknown,
  options?: { onProgress?: ProgressCallback },
): Promise<McpToolCallResult> {
  switch (name) {
    case 'codebase-retrieval': {
      const parsed = codebaseRetrievalSchema.parse(rawArgs);
      return await handleCodebaseRetrieval(parsed, undefined, options?.onProgress);
    }
    case 'expand-chunk': {
      const parsed = expandChunkSchema.parse(rawArgs);
      return await handleExpandChunk(parsed);
    }
    case 'codebase-impact': {
      const parsed = codebaseImpactSchema.parse(rawArgs);
      return await handleCodebaseImpact(parsed);
    }
    case 'agent-memory': {
      const parsed = agentMemorySchema.parse(rawArgs);
      return await handleAgentMemory(parsed);
    }
    case 'detect-tasks': {
      const parsed = detectTasksSchema.parse(rawArgs);
      return await handleDetectTasks(parsed);
    }
    case 'generate-commit-message': {
      const parsed = generateCommitMessageSchema.parse(rawArgs);
      return await handleGenerateCommitMessage(parsed);
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}
