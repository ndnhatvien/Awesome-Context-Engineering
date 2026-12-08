import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import mcpServerlessHandler from '../../api/mcp.js';
import { createToken } from '../../src/auth/tokenManager.js';
import { createHttpServerApp } from '../../src/mcp/httpServer.js';
import {
  LEGACY_STDIO_TOOLS_BASELINE,
  measureToolResponseTokens,
  measureToolsListTokens,
} from '../../src/mcp/tokenMetrics.js';
import { MCP_TOOL_NAMES, MCP_TOOLS } from '../../src/mcp/toolRegistry.js';
import {
  codebaseRetrievalSchema,
  formatRetrievalMcpResponse,
} from '../../src/mcp/tools/codebaseRetrieval.js';
import { expandChunkSchema, handleExpandChunk } from '../../src/mcp/tools/expandChunk.js';
import {
  agentMemorySchema,
  codebaseImpactSchema,
  detectTasksSchema,
  generateCommitMessageSchema,
} from '../../src/mcp/tools/index.js';
import type { ContextPack } from '../../src/search/types.js';
import { setPinnedFetchTransportForTests } from '../../src/security/pinnedFetch.js';

setPinnedFetchTransportForTests((input, init) => globalThis.fetch(input, init));

// 为 serverless 端测试配置确定性限流桩
process.env.UPSTASH_REDIS_REST_URL = 'https://redis.test';
process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (url.startsWith('https://redis.test/eval/')) {
    return new Response(JSON.stringify({ result: [1, 60] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  return originalFetch(input, init);
}) as typeof fetch;

function createServerlessReqRes(options: {
  method: string;
  body?: unknown;
  authorization?: string;
}) {
  const req = new EventEmitter() as unknown as IncomingMessage & {
    method: string;
    url: string;
    body?: unknown;
    headers: Record<string, string>;
  };
  req.method = options.method;
  req.url = '/api/mcp';
  req.body = options.body;
  req.headers = {
    host: 'localhost',
    ...(options.authorization ? { authorization: options.authorization } : {}),
  };

  let raw = '';
  const headers: Record<string, string> = {};
  const res = {
    statusCode: 200,
    setHeader(name: string, value: string) {
      headers[name.toLowerCase()] = value;
      return res;
    },
    getHeader(name: string) {
      return headers[name.toLowerCase()];
    },
    end(chunk?: string) {
      if (chunk) raw += chunk;
    },
    get json() {
      return raw ? JSON.parse(raw) : null;
    },
  } as unknown as ServerResponse & { statusCode: number; json: any };

  return { req, res };
}

test('MCP Slim Registry: 6 个核心工具与底层 Zod Schema 属性键及枚举 1:1 对齐', () => {
  assert.deepEqual(
    MCP_TOOLS.map((t) => t.name),
    [...MCP_TOOL_NAMES],
  );

  const zodShapeMap = {
    'codebase-retrieval': codebaseRetrievalSchema.shape,
    'expand-chunk': expandChunkSchema.shape,
    'codebase-impact': codebaseImpactSchema.shape,
    'agent-memory': agentMemorySchema.shape,
    'detect-tasks': detectTasksSchema.shape,
    'generate-commit-message': generateCommitMessageSchema.shape,
  } as const;

  for (const tool of MCP_TOOLS) {
    const zodKeys = Object.keys(zodShapeMap[tool.name]).sort();
    const schemaKeys = Object.keys(tool.inputSchema.properties).sort();
    assert.deepEqual(
      schemaKeys,
      zodKeys,
      `${tool.name} 的 inputSchema 属性必须与 Zod Schema 完全一致`,
    );

    for (const reqKey of tool.inputSchema.required) {
      assert.ok(schemaKeys.includes(reqKey), `${tool.name} 的 required 字段 ${reqKey} 必须存在`);
    }
  }

  // 校验枚举值与 Zod 一致
  const retrievalModeEnum = MCP_TOOLS.find((t) => t.name === 'codebase-retrieval')?.inputSchema
    .properties.response_mode.enum as string[];
  assert.deepEqual(retrievalModeEnum, ['overview', 'raw', 'skeleton']);

  const memoryActionEnum = MCP_TOOLS.find((t) => t.name === 'agent-memory')?.inputSchema.properties
    .action.enum as string[];
  assert.deepEqual(memoryActionEnum, [
    'record_failure',
    'record_strategy',
    'record_constraint',
    'record_decision',
    'query',
    'compile_context',
    'setup_hooks',
  ]);
});

test('MCP Slim Registry: tools/list Token 预算相比基线下降 >= 65%（<= 850 tokens）', () => {
  const report = measureToolsListTokens(MCP_TOOLS);

  assert.equal(report.toolCount, 6);
  assert.ok(
    report.totalTokens <= 850,
    `期望精简后 tools/list <= 850 tokens，实际为 ${report.totalTokens} tokens (${report.totalChars} chars)`,
  );
  assert.ok(
    report.reductionPctVsBaseline >= 65,
    `期望相比基线 (${LEGACY_STDIO_TOOLS_BASELINE.tokens} tokens) 缩减 >= 65%，实际为 ${report.reductionPctVsBaseline}%`,
  );
  assert.equal(report.perTool.length, 6);
});

test('HTTP POST /mcp 与 Serverless /api/mcp 统一暴露相同 6 个工具并支持 detect-tasks 调用', async () => {
  const authToken = createToken({ userId: 'slim-test-user' }).token;

  // 1. Serverless GET discovery & POST tools/list
  const { req: getReq, res: getRes } = createServerlessReqRes({ method: 'GET' });
  await mcpServerlessHandler(getReq, getRes);
  assert.equal(getRes.statusCode, 200);
  assert.deepEqual(getRes.json.tools, [...MCP_TOOL_NAMES]);

  const { req: listReq, res: listRes } = createServerlessReqRes({
    method: 'POST',
    authorization: `Bearer ${authToken}`,
    body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
  });
  await mcpServerlessHandler(listReq, listRes);
  assert.equal(listRes.statusCode, 200);
  assert.deepEqual(listRes.json.result.tools, MCP_TOOLS);

  // Serverless Zod 参数校验拦截非法参数（返回 400 / -32602）
  const { req: badCallReq, res: badCallRes } = createServerlessReqRes({
    method: 'POST',
    authorization: `Bearer ${authToken}`,
    body: {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'agent-memory', arguments: { repo_path: '/tmp', action: 'invalid_action' } },
    },
  });
  await mcpServerlessHandler(badCallReq, badCallRes);
  assert.equal(badCallRes.statusCode, 400);
  assert.equal(badCallRes.json.error.code, -32602);

  // 2. Express HTTP POST /mcp tools/list & detect-tasks (不再返回 stub 错误)
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'ace-mcp-slim-repo-'));
  fs.writeFileSync(
    path.join(tmpRepo, 'package.json'),
    JSON.stringify({ name: 'demo', scripts: { build: 'tsup', test: 'tsx test.ts' } }),
    'utf-8',
  );

  const app = createHttpServerApp('127.0.0.1');
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });

  try {
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const httpListRes = await originalFetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authToken}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/list' }),
    });
    assert.equal(httpListRes.status, 200);
    const httpListJson = (await httpListRes.json()) as any;
    assert.deepEqual(httpListJson.result.tools, MCP_TOOLS);

    const detectRes = await originalFetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authToken}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'detect-tasks', arguments: { repo_path: tmpRepo } },
      }),
    });
    assert.equal(detectRes.status, 200);
    const detectJson = (await detectRes.json()) as any;
    assert.notEqual(detectJson.result.isError, true);
    assert.ok(detectJson.result.content[0].text.includes('build'));
    assert.ok(!detectJson.result.content[0].text.includes('Tool not yet implemented'));
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('codebase-retrieval structuredContent: 紧凑元数据不重复代码体、清洗敏感信息并与 expand-chunk 联动', async () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'ace-structured-expand-'));
  const relFile = 'src/authService.ts';
  const absFile = path.join(tmpRepo, relFile);
  fs.mkdirSync(path.dirname(absFile), { recursive: true });

  const fileLines = [
    'import crypto from "node:crypto";',
    '',
    'export function verifyBearerHeader(header?: string): boolean {',
    '  const UNIQUE_IMPLEMENTATION_MARKER = "Bearer ";',
    '  return Boolean(header && header.startsWith(UNIQUE_IMPLEMENTATION_MARKER));',
    '}',
    '',
    'export const UNRELATED_TRAILING_LINE = 42;',
  ];
  fs.writeFileSync(absFile, fileLines.join('\n'), 'utf-8');

  const fakeGhToken = ['ghp_', '123456789012345678901234567890123456'].join('');
  const segmentCode = fileLines.slice(2, 6).join('\n');

  const mockPack: ContextPack = {
    query: 'verify bearer header',
    seeds: [
      {
        filePath: relFile,
        chunkIndex: 0,
        score: 0.91234,
        source: 'both',
        record: {
          chunk_id: `${relFile}#0`,
          file_path: relFile,
          file_hash: 'hash0',
          chunk_index: 0,
          vector: [],
          display_code: segmentCode,
          vector_text: segmentCode,
          language: 'typescript',
          breadcrumb: `authService > verifyBearerHeader // token=${fakeGhToken}`,
          start_index: 35,
          end_index: 195,
          raw_start: 35,
          raw_end: 195,
          vec_start: 35,
          vec_end: 195,
          _distance: 0.08,
        },
      },
    ],
    expanded: [],
    files: [
      {
        filePath: relFile,
        segments: [
          {
            filePath: relFile,
            rawStart: 35,
            rawEnd: 195,
            startLine: 3,
            endLine: 6,
            score: 0.91234,
            breadcrumb: `authService > verifyBearerHeader // token=${fakeGhToken}`,
            text: segmentCode,
          },
        ],
      },
    ],
  };

  try {
    const response = formatRetrievalMcpResponse(mockPack, {
      responseMode: 'overview',
      rawTopN: 5,
      includeGlobs: ['src/**'],
      excludeGlobs: [],
      rawCodeBlocks: [],
      sourceCodeOnly: true,
    });

    assert.ok(response.content[0].text.includes('UNIQUE_IMPLEMENTATION_MARKER'));
    assert.ok(response.structuredContent);

    const sc = response.structuredContent;
    assert.equal(sc.mode, 'overview');
    assert.deepEqual(sc.summary, { seedCount: 1, fileCount: 1, segmentCount: 1 });
    assert.deepEqual(sc.filters, { includeGlobs: ['src/**'], sourceCodeOnly: true });

    // structuredContent 不得重复包含代码实现体，也不得泄露明文密钥
    const serializedStructured = JSON.stringify(sc);
    assert.equal(serializedStructured.includes('UNIQUE_IMPLEMENTATION_MARKER'), false);
    assert.equal(serializedStructured.includes(fakeGhToken), false);
    assert.ok(serializedStructured.includes('[REDACTED_GITHUB_TOKEN]'));

    // Token 统计一致性检查
    const measured = measureToolResponseTokens(response);
    assert.equal(sc.tokenMetrics.textTokens, measured.textTokens);
    assert.equal(sc.tokenMetrics.structuredTokens, measured.structuredTokens);
    assert.equal(sc.tokenMetrics.totalResponseTokens, measured.totalResponseTokens);
    assert.ok(sc.tokenMetrics.structuredTokens > 0);

    // 直接将 structuredContent 中的 chunkId 传给 expand-chunk，精确展开第 3-6 行
    const targetChunkId = sc.files[0].segments[0].chunkId;
    assert.equal(targetChunkId, 'src/authService.ts#L3-6');

    const expanded = await handleExpandChunk({
      repo_path: tmpRepo,
      chunk_id: targetChunkId,
    });

    assert.ok(expanded.content[0].text.includes('Lines 3-6 of 8'));
    assert.ok(expanded.content[0].text.includes('UNIQUE_IMPLEMENTATION_MARKER'));
    assert.equal(expanded.content[0].text.includes('UNRELATED_TRAILING_LINE'), false);
    assert.deepEqual(expanded.structuredContent, {
      filePath: 'src/authService.ts',
      startLine: 3,
      endLine: 6,
      totalLines: 8,
    });
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});
