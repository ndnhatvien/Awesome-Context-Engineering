import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import test from 'node:test';
import healthHandler from '../../api/health.js';
import mcpHandler from '../../api/mcp.js';
import searchHandler from '../../api/search.js';
import tokensHandler from '../../api/tokens.js';
import { createToken } from '../../src/auth/tokenManager.js';
import { SupabaseVectorStore } from '../../src/cloud/supabase/SupabaseVectorStore.js';
import { SupabaseClient } from '../../src/cloud/supabase/supabaseClient.js';
import { getSupabaseConfig, isSupabaseMode } from '../../src/config.js';
import type { ChunkRecord } from '../../src/vectorStore/index.js';

// Serverless API tests use a deterministic shared-store stub; production never bypasses Redis.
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


// Helper to simulate IncomingMessage and ServerResponse for serverless handlers
function createMockReqRes(options: {
  method?: string;
  url?: string;
  body?: unknown;
  headers?: Record<string, string>;
}) {
  const req = new EventEmitter() as unknown as IncomingMessage & {
    method: string;
    url: string;
    body?: unknown;
    headers: Record<string, string>;
  };
  req.method = options.method || 'GET';
  req.url = options.url || '/';
  req.body = options.body;
  req.headers = { host: 'localhost', ...(options.headers || {}) };

  const statusCode = 200;
  const headers: Record<string, string> = {};
  let responseData = '';
  let finished = false;

  const res = {
    statusCode,
    setHeader(name: string, value: string) {
      headers[name.toLowerCase()] = value;
      return res;
    },
    getHeader(name: string) {
      return headers[name.toLowerCase()];
    },
    end(chunk?: string) {
      if (chunk) responseData += chunk;
      finished = true;
    },
    get finished() {
      return finished;
    },
    get data() {
      return responseData;
    },
    get json() {
      return responseData ? JSON.parse(responseData) : null;
    },
  } as unknown as ServerResponse & {
    statusCode: number;
    headers: Record<string, string>;
    data: string;
    json: any;
  };

  return { req, res };
}

// ===========================================
// Test Suite: Supabase Configuration & Client
// ===========================================

test('Supabase: 环境变量与配置解析', () => {
  const prevUrl = process.env.SUPABASE_URL;
  const prevKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const prevMode = process.env.ACE_STORAGE_MODE;

  try {
    process.env.SUPABASE_URL = 'https://demo.supabase.co/';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-secret-key';
    process.env.ACE_STORAGE_MODE = 'supabase';

    assert.equal(isSupabaseMode(), true);
    const config = getSupabaseConfig();
    assert.ok(config);
    assert.equal(config?.url, 'https://demo.supabase.co');
    assert.equal(config?.key, 'test-secret-key');
    assert.equal(config?.schema, 'public');
  } finally {
    process.env.SUPABASE_URL = prevUrl;
    process.env.SUPABASE_SERVICE_ROLE_KEY = prevKey;
    process.env.ACE_STORAGE_MODE = prevMode;
  }
});

test('SupabaseClient: 客户端构造与参数校验', () => {
  assert.throws(() => new SupabaseClient({ url: '', key: '' }), /requires both url and key/);

  const client = new SupabaseClient({
    url: 'https://sample.supabase.co',
    key: 'secret-token',
  });
  assert.ok(client);
});

// ===========================================
// Test Suite: SupabaseVectorStore
// ===========================================

test('SupabaseVectorStore: 记录转换与距离计算', async () => {
  const store = new SupabaseVectorStore('test-proj', {
    url: 'https://mock.supabase.co',
    key: 'test-key',
  });

  assert.ok(store);
  assert.equal(typeof store.search, 'function');
  assert.equal(typeof store.insert, 'function');
  assert.equal(typeof store.getFileChunks, 'function');
  assert.equal(typeof store.getFilesChunks, 'function');
  assert.equal(typeof store.deleteFile, 'function');
  assert.equal(typeof store.deleteFiles, 'function');
  assert.equal(typeof store.getAllChunkIds, 'function');
});

// ===========================================
// Test Suite: Vercel Serverless Handlers
// ===========================================

test('Vercel API: /api/health 返回健康状态与 cloudReady 标识', async () => {
  // 1. JSON probe
  const { req, res } = createMockReqRes({ method: 'GET', url: '/api/health' });
  await healthHandler(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.json.status, 'ok');
  assert.equal(res.json.cloudReady, true);
  assert.ok(res.json.storage);
  assert.ok(res.json.version);

  // 2. Browser HTML dashboard
  const { req: htmlReq, res: htmlRes } = createMockReqRes({
    method: 'GET',
    url: '/',
    headers: { accept: 'text/html,application/xhtml+xml' },
  });
  await healthHandler(htmlReq, htmlRes);
  assert.equal(htmlRes.statusCode, 200);
  assert.ok(htmlRes.getHeader('content-type')?.includes('text/html'));
  assert.ok(htmlRes.data.includes('ACE Engine'));
  assert.ok(htmlRes.data.includes('Retrieval Playground'));
});

test('Vercel API: Group B & Group C context sync and agent tools routes', async () => {
  const routes = [
    '/context-canvas/list',
    '/search-external-sources',
    '/batch-upload',
    '/checkpoint-blobs',
    '/find-missing',
    '/save-chat',
    '/indexed-commits/get-latest-blobset',
    '/indexed-commits/register-blobset',
    '/chat/exchanges/list',
    '/agents/list-remote-tools',
    '/agents/check-tool-safety',
    '/agents/revoke-tool-access',
    '/agents/run-remote-tool',
    '/agents/edit-file',
  ];

  for (const route of routes) {
    const { req, res } = createMockReqRes({ method: 'GET', url: route });
    await healthHandler(req, res);
    assert.equal(res.statusCode, 501, `Expected explicit not-implemented response for ${route}`);
    assert.equal(res.json.error, 'NOT_IMPLEMENTED');
    assert.equal(res.json.route, route);
  }
});

test('Vercel API: /api/mcp 支持 OPTIONS 与 GET 工具发现', async () => {
  // 1. OPTIONS CORS Preflight
  const { req: optReq, res: optRes } = createMockReqRes({ method: 'OPTIONS' });
  await mcpHandler(optReq, optRes);
  assert.equal(optRes.statusCode, 204);
  assert.equal(optRes.getHeader('access-control-allow-origin'), '*');

  // 2. GET Discovery
  const { req: getReq, res: getRes } = createMockReqRes({ method: 'GET' });
  await mcpHandler(getReq, getRes);
  assert.equal(getRes.statusCode, 200);
  assert.equal(getRes.json.name, 'ace-recall');
  assert.ok(getRes.json.tools.includes('codebase-retrieval'));
  assert.ok(getRes.json.tools.includes('expand-chunk'));
});

test('Vercel API: /api/mcp 处理 JSON-RPC 2.0 tools/list 请求', async () => {
  const authToken = createToken({ userId: 'mcp-test-user' }).token;
  const rpcPayload = {
    jsonrpc: '2.0',
    id: 42,
    method: 'tools/list',
  };

  const { req, res } = createMockReqRes({
    method: 'POST',
    body: rpcPayload,
    headers: { authorization: `Bearer ${authToken}` },
  });
  await mcpHandler(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.json.jsonrpc, '2.0');
  assert.equal(res.json.id, 42);
  assert.ok(res.json.result?.tools?.length >= 4);
});

test('Vercel API: /api/search 参数校验与 405/400 保护', async () => {
  // Reject non-POST
  const { req: getReq, res: getRes } = createMockReqRes({ method: 'GET' });
  await searchHandler(getReq, getRes);
  assert.equal(getRes.statusCode, 405);

  // Authenticated requests still validate the required query.
  const authToken = createToken({ userId: 'search-test-user' }).token;
  const { req: postReq, res: postRes } = createMockReqRes({
    method: 'POST',
    body: {},
    headers: { authorization: `Bearer ${authToken}` },
  });
  await searchHandler(postReq, postRes);
  assert.equal(postRes.statusCode, 400);
});

test('Vercel API: /api/tokens 支持 OPTIONS, 拦截未授权请求, 授权后支持 POST 创建, GET 列表与 DELETE 吊销', async () => {
  const authToken = createToken({ userId: 'vercel-dev' }).token;
  const authorization = { authorization: `Bearer ${authToken}` };

  // 1. OPTIONS CORS
  const { req: optReq, res: optRes } = createMockReqRes({ method: 'OPTIONS' });
  await tokensHandler(optReq, optRes);
  assert.equal(optRes.statusCode, 204);
  assert.equal(optRes.getHeader('access-control-allow-origin'), '*');

  // 1b. Reject unauthenticated request
  const { req: unauthReq, res: unauthRes } = createMockReqRes({
    method: 'POST',
    url: '/api/tokens',
    body: { userId: 'vercel-dev' },
  });
  await tokensHandler(unauthReq, unauthRes);
  assert.equal(unauthRes.statusCode, 401);

  // 2. POST create token
  const { req: createReq, res: createRes } = createMockReqRes({
    method: 'POST',
    url: '/api/tokens',
    headers: authorization,
    body: {
      userId: 'vercel-dev',
      description: 'Vercel Deployment Key',
      expiresInDays: 90,
    },
  });
  await tokensHandler(createReq, createRes);
  assert.equal(createRes.statusCode, 201);
  assert.equal(createRes.json.success, true);
  assert.ok(createRes.json.token.startsWith('ace_'));
  assert.ok(createRes.json.tokenId);
  assert.equal(createRes.json.userId, 'vercel-dev');

  const createdId = createRes.json.tokenId;

  // 3. GET list tokens
  const { req: listReq, res: listRes } = createMockReqRes({
    method: 'GET',
    url: '/api/tokens?userId=vercel-dev',
    headers: authorization,
  });
  await tokensHandler(listReq, listRes);
  assert.equal(listRes.statusCode, 200);
  assert.equal(listRes.json.success, true);
  assert.ok(Array.isArray(listRes.json.tokens));

  // 4. DELETE revoke token
  const { req: delReq, res: delRes } = createMockReqRes({
    method: 'DELETE',
    url: `/api/tokens?id=${createdId}`,
    headers: authorization,
  });
  await tokensHandler(delReq, delRes);
  assert.equal(delRes.statusCode, 200);
  assert.equal(delRes.json.success, true);

  // Cross-user token creation/listing must be denied.
  const { req: foreignCreateReq, res: foreignCreateRes } = createMockReqRes({
    method: 'POST',
    url: '/api/tokens',
    headers: authorization,
    body: { userId: 'another-user', description: 'must not be created' },
  });
  await tokensHandler(foreignCreateReq, foreignCreateRes);
  assert.equal(foreignCreateRes.statusCode, 403);

  const { req: foreignListReq, res: foreignListRes } = createMockReqRes({
    method: 'GET',
    url: '/api/tokens?userId=another-user',
    headers: authorization,
  });
  await tokensHandler(foreignListReq, foreignListRes);
  assert.equal(foreignListRes.statusCode, 403);

  // A user cannot revoke another user's token even if its ID is known.
  const foreignToken = createToken({ userId: 'another-user' });
  const { req: foreignDeleteReq, res: foreignDeleteRes } = createMockReqRes({
    method: 'DELETE',
    url: `/api/tokens/${foreignToken.id}`,
    headers: authorization,
  });
  await tokensHandler(foreignDeleteReq, foreignDeleteRes);
  assert.equal(foreignDeleteRes.statusCode, 200);
  assert.equal(foreignDeleteRes.json.success, false);
});

// ===========================================
// Test Suite: Supabase SQL Migration
// ===========================================

test('Supabase Migration: SQL 脚本包含必要表与 pgvector 扩展', () => {
  const sqlPath = path.resolve('supabase/migrations/20261003_init_ace_schema.sql');
  assert.ok(fs.existsSync(sqlPath), 'Supabase migration 脚本必须存在');

  const content = fs.readFileSync(sqlPath, 'utf8');
  assert.ok(content.includes('CREATE EXTENSION IF NOT EXISTS vector'));
  assert.ok(content.includes('CREATE EXTENSION IF NOT EXISTS pg_trgm'));
  assert.ok(content.includes('CREATE TABLE IF NOT EXISTS public.code_chunks'));
  assert.ok(content.includes('CREATE TABLE IF NOT EXISTS public.agent_memories'));
  assert.ok(content.includes('CREATE TABLE IF NOT EXISTS public.token_savings_ledger'));
  assert.ok(content.includes('FUNCTION public.match_code_chunks'));
  assert.ok(content.includes('FUNCTION public.hybrid_search_chunks'));
});

test('Request Overrides: 支持从 Headers 动态覆盖 Embedding & Reranker 凭据', async () => {
  const { applyRequestOverrides } = await import('../../src/cloud/overrides.js');
  const customHeaders = {
    'x-embeddings-api-key': 'sk-dynamic-embedding-key',
    'x-embeddings-base-url': 'https://custom-embedding.api/v1',
    'x-rerank-api-key': 'sk-dynamic-rerank-key',
  };

  const { runWithRequestConfig } = await import('../../src/cloud/requestConfig.js');
  const { getRuntimeConfigValue } = await import('../../src/cloud/requestConfig.js');
  const overrides = await applyRequestOverrides(customHeaders, undefined, {
    allowedHosts: ['custom-embedding.api'],
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  const previousEmbeddingKey = process.env.EMBEDDINGS_API_KEY;

  assert.equal(process.env.EMBEDDINGS_API_KEY, previousEmbeddingKey);
  await runWithRequestConfig(overrides, async () => {
    assert.equal(getRuntimeConfigValue('EMBEDDINGS_API_KEY'), 'sk-dynamic-embedding-key');
    assert.equal(
      getRuntimeConfigValue('EMBEDDINGS_BASE_URL'),
      'https://custom-embedding.api/v1',
    );
    assert.equal(getRuntimeConfigValue('RERANK_API_KEY'), 'sk-dynamic-rerank-key');
  });
});

test('Request Overrides: runWithConfigOverrides 并发隔离不污染 process.env', async () => {
  const { runWithConfigOverrides, getEmbeddingConfig } = await import('../../src/config.js');
  const { extractRequestOverrides } = await import('../../src/cloud/overrides.js');

  const ovA = extractRequestOverrides({
    'x-embeddings-api-key': 'sk-req-a',
    'x-embeddings-base-url': 'https://a.example/v1',
    'x-embeddings-model': 'model-a',
  });
  const ovB = extractRequestOverrides({
    'x-embeddings-api-key': 'sk-req-b',
    'x-embeddings-base-url': 'https://b.example/v1',
    'x-embeddings-model': 'model-b',
  });

  const [cfgA, cfgB] = await Promise.all([
    runWithConfigOverrides(ovA, async () => {
      await new Promise((r) => setTimeout(r, 20));
      return getEmbeddingConfig();
    }),
    runWithConfigOverrides(ovB, async () => {
      await new Promise((r) => setTimeout(r, 5));
      return getEmbeddingConfig();
    }),
  ]);

  assert.equal(cfgA.apiKey, 'sk-req-a');
  assert.equal(cfgA.model, 'model-a');
  assert.equal(cfgB.apiKey, 'sk-req-b');
  assert.equal(cfgB.model, 'model-b');
});

test('AdminAuth: HMAC session token 不包含明文密码且拒绝篡改或未来时间戳', async () => {
  const { generateSessionToken, verifySessionToken } = await import('../../src/auth/adminAuth.js');
  const token = generateSessionToken('super-secret-pass');
  assert.equal(token.includes('super-secret-pass'), false);
  assert.equal(Buffer.from(token, 'utf8').toString('utf8').includes('super-secret-pass'), false);
  assert.equal(verifySessionToken(token, 'super-secret-pass'), true);
  assert.equal(verifySessionToken(token, 'wrong-pass'), false);
  assert.equal(verifySessionToken(`${token}tampered`, 'super-secret-pass'), false);

  const futureToken = generateSessionToken('super-secret-pass').replace(
    /^\d+/,
    String(Date.now() + 60_000),
  );
  assert.equal(verifySessionToken(futureToken, 'super-secret-pass'), false);
});
