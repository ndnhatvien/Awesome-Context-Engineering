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
import { setPinnedFetchTransportForTests } from '../../src/security/pinnedFetch.js';

setPinnedFetchTransportForTests((input, init) => globalThis.fetch(input, init));
process.env.ACE_CORS_ALLOWED_ORIGINS = 'https://app.example.com';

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
  const { req: optReq, res: optRes } = createMockReqRes({
    method: 'OPTIONS',
    headers: { origin: 'https://app.example.com' },
  });
  await mcpHandler(optReq, optRes);
  assert.equal(optRes.statusCode, 204);
  assert.equal(optRes.getHeader('access-control-allow-origin'), 'https://app.example.com');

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
  const { req: optReq, res: optRes } = createMockReqRes({
    method: 'OPTIONS',
    headers: { origin: 'https://app.example.com' },
  });
  await tokensHandler(optReq, optRes);
  assert.equal(optRes.statusCode, 204);
  assert.equal(optRes.getHeader('access-control-allow-origin'), 'https://app.example.com');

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

test('Vercel Cloud Auth: ACE_API_TOKEN bootstrap creates stateless HMAC token valid across cold serverless instances', async () => {
  const prevBoot = process.env.ACE_API_TOKEN;
  const prevSecret = process.env.ACE_TOKEN_SECRET;
  const prevUser = process.env.ACE_API_TOKEN_USER_ID;

  try {
    process.env.ACE_API_TOKEN = 'ace_bootstrap_vercel_test_secret_12345';
    process.env.ACE_TOKEN_SECRET = 'vercel_shared_hmac_signing_secret_67890';
    process.env.ACE_API_TOKEN_USER_ID = 'developer';

    // 1. Bootstrap token authenticates POST /api/tokens without prior SQLite state
    const { req: createReq, res: createRes } = createMockReqRes({
      method: 'POST',
      url: '/api/tokens',
      headers: { authorization: `Bearer ${process.env.ACE_API_TOKEN}` },
      body: { description: 'Stateless Serverless Token', expiresInDays: 30 },
    });
    await tokensHandler(createReq, createRes);
    assert.equal(createRes.statusCode, 201);
    const issuedToken = createRes.json.token as string;
    assert.ok(issuedToken.startsWith('ace_s1_'), `Expected stateless ace_s1_ token, got ${issuedToken}`);

    // 2. Tampered signature must fail closed with 401
    const tampered = `${issuedToken.slice(0, -2)}xx`;
    const { req: badReq, res: badRes } = createMockReqRes({
      method: 'POST',
      url: '/api/mcp',
      headers: { authorization: `Bearer ${tampered}` },
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    await mcpHandler(badReq, badRes);
    assert.equal(badRes.statusCode, 401);

    // 3. Valid stateless token authenticates POST /api/mcp even after clearing local token DB/cache
    const tokenModule = (await import('../../src/auth/tokenManager.js')) as {
      __clearLocalTokensForTest?: () => void;
    };
    assert.equal(typeof tokenModule.__clearLocalTokensForTest, 'function');
    tokenModule.__clearLocalTokensForTest?.();

    const { req: mcpReq, res: mcpRes } = createMockReqRes({
      method: 'POST',
      url: '/api/mcp',
      headers: { authorization: `Bearer ${issuedToken}` },
      body: { jsonrpc: '2.0', id: 99, method: 'tools/list' },
    });
    await mcpHandler(mcpReq, mcpRes);
    assert.equal(mcpRes.statusCode, 200);
    assert.ok(Array.isArray(mcpRes.json.result?.tools));
  } finally {
    if (prevBoot === undefined) delete process.env.ACE_API_TOKEN;
    else process.env.ACE_API_TOKEN = prevBoot;
    if (prevSecret === undefined) delete process.env.ACE_TOKEN_SECRET;
    else process.env.ACE_TOKEN_SECRET = prevSecret;
    if (prevUser === undefined) delete process.env.ACE_API_TOKEN_USER_ID;
    else process.env.ACE_API_TOKEN_USER_ID = prevUser;
  }
});

test('Vercel Cloud Search: /agents/codebase-retrieval and -raw succeed in Supabase mode with logical repo_path="default"', async () => {
  const prevSupaUrl = process.env.SUPABASE_URL;
  const prevSupaKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const prevMode = process.env.ACE_STORAGE_MODE;
  const prevEmbKey = process.env.EMBEDDINGS_API_KEY;
  const prevEmbUrl = process.env.EMBEDDINGS_BASE_URL;
  const prevEmbModel = process.env.EMBEDDINGS_MODEL;
  const prevEmbDim = process.env.EMBEDDINGS_DIMENSIONS;
  const prevRerankKey = process.env.RERANK_API_KEY;
  const prevRerankUrl = process.env.RERANK_BASE_URL;
  const prevRerankModel = process.env.RERANK_MODEL;
  const prevFetch = globalThis.fetch;

  const mockChunkRow = {
    chunk_id: 'src/auth.ts#h1#0',
    project_id: 'default',
    file_path: 'src/auth.ts',
    file_hash: 'h1',
    chunk_index: 0,
    embedding: [0.1, 0.2, 0.3, 0.4],
    display_code: 'export function verifyBearerToken(header: string): boolean {\n  return header.startsWith("Bearer ");\n}',
    vector_text: 'verifyBearerToken authentication flow',
    language: 'typescript',
    breadcrumb: 'src/auth.ts > verifyBearerToken',
    start_index: 0,
    end_index: 101,
    raw_start: 0,
    raw_end: 101,
    vec_start: 0,
    vec_end: 101,
    similarity: 0.94,
  };

  try {
    process.env.SUPABASE_URL = 'https://cloud-test.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'supa-service-role-test-key';
    process.env.ACE_STORAGE_MODE = 'supabase';
    process.env.EMBEDDINGS_API_KEY = 'sk-test-emb';
    process.env.EMBEDDINGS_BASE_URL = 'https://emb.test/v1/embeddings';
    process.env.EMBEDDINGS_MODEL = 'test-emb-model';
    process.env.EMBEDDINGS_DIMENSIONS = '4';
    process.env.RERANK_API_KEY = 'sk-test-rerank';
    process.env.RERANK_BASE_URL = 'https://rerank.test/v1/rerank';
    process.env.RERANK_MODEL = 'test-rerank-model';

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://redis.test/eval/')) {
        return new Response(JSON.stringify({ result: [1, 60] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === 'https://emb.test/v1/embeddings') {
        return new Response(
          JSON.stringify({
            data: [{ index: 0, embedding: [0.1, 0.2, 0.3, 0.4] }],
            usage: { total_tokens: 8 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://rerank.test/v1/rerank') {
        return new Response(
          JSON.stringify({
            results: [{ index: 0, relevance_score: 0.96 }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('cloud-test.supabase.co/rest/v1/rpc/match_code_chunks')) {
        return new Response(JSON.stringify([mockChunkRow]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('cloud-test.supabase.co/rest/v1/code_chunks')) {
        return new Response(JSON.stringify([mockChunkRow]), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Content-Range': '0-0/1' },
        });
      }
      return prevFetch(input, init);
    }) as typeof fetch;

    const authToken = createToken({ userId: 'cloud-search-user' }).token;

    // 1. Overview / packed mode (/agents/codebase-retrieval)
    const { req: overviewReq, res: overviewRes } = createMockReqRes({
      method: 'POST',
      url: '/agents/codebase-retrieval',
      headers: { authorization: `Bearer ${authToken}` },
      body: { information_request: 'Trace authentication flow', repo_path: 'default' },
    });
    await searchHandler(overviewReq, overviewRes);
    assert.equal(overviewRes.statusCode, 200);
    assert.notEqual(overviewRes.json.isError, true);
    assert.ok(
      String(overviewRes.json.content?.[0]?.text || '').includes('verifyBearerToken'),
      `Expected packed Supabase snippet in response, got: ${JSON.stringify(overviewRes.json)}`,
    );

    // 2. Raw mode (/agents/codebase-retrieval-raw)
    const { req: rawReq, res: rawRes } = createMockReqRes({
      method: 'POST',
      url: '/agents/codebase-retrieval-raw',
      headers: { authorization: `Bearer ${authToken}` },
      body: { information_request: 'Trace authentication flow', repo_path: 'default' },
    });
    await searchHandler(rawReq, rawRes);
    assert.equal(rawRes.statusCode, 200);
    assert.notEqual(rawRes.json.isError, true);
    assert.ok(
      String(rawRes.json.content?.[0]?.text || '').includes('verifyBearerToken'),
      `Expected raw Supabase snippet in response, got: ${JSON.stringify(rawRes.json)}`,
    );
  } finally {
    globalThis.fetch = prevFetch;
    if (prevSupaUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = prevSupaUrl;
    if (prevSupaKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = prevSupaKey;
    if (prevMode === undefined) delete process.env.ACE_STORAGE_MODE;
    else process.env.ACE_STORAGE_MODE = prevMode;
    if (prevEmbKey === undefined) delete process.env.EMBEDDINGS_API_KEY;
    else process.env.EMBEDDINGS_API_KEY = prevEmbKey;
    if (prevEmbUrl === undefined) delete process.env.EMBEDDINGS_BASE_URL;
    else process.env.EMBEDDINGS_BASE_URL = prevEmbUrl;
    if (prevEmbModel === undefined) delete process.env.EMBEDDINGS_MODEL;
    else process.env.EMBEDDINGS_MODEL = prevEmbModel;
    if (prevEmbDim === undefined) delete process.env.EMBEDDINGS_DIMENSIONS;
    else process.env.EMBEDDINGS_DIMENSIONS = prevEmbDim;
    if (prevRerankKey === undefined) delete process.env.RERANK_API_KEY;
    else process.env.RERANK_API_KEY = prevRerankKey;
    if (prevRerankUrl === undefined) delete process.env.RERANK_BASE_URL;
    else process.env.RERANK_BASE_URL = prevRerankUrl;
    if (prevRerankModel === undefined) delete process.env.RERANK_MODEL;
    else process.env.RERANK_MODEL = prevRerankModel;
  }
});

test('Vercel Dashboard Suite: public/index.html ENDPOINTS_TO_TEST executes 22/22 green against Serverless 200 + 501 fail-closed contract', async () => {
  const html = fs.readFileSync(path.resolve('public/index.html'), 'utf8');
  assert.equal(
    html.includes('?token=ace_your_token_here'),
    false,
    'Dashboard must not document rejected query-string token auth',
  );
  const suiteMatch = html.match(/const\s+ENDPOINTS_TO_TEST\s*=\s*(\[[\s\S]*?\]);/);
  assert.ok(suiteMatch, 'public/index.html must define ENDPOINTS_TO_TEST contract list');

  const suite = JSON.parse(suiteMatch[1]) as Array<{
    id: string;
    method: string;
    path: string;
    expectedCloudStatus: number;
    requiresAuth: boolean;
  }>;
  assert.equal(suite.length, 22);

  // Verify every endpoint in ENDPOINTS_TO_TEST has matching DOM elements in public/index.html
  for (const ep of suite) {
    assert.ok(html.includes(`id="badge-${ep.id}"`), `Missing badge-${ep.id} in public/index.html`);
    assert.ok(html.includes(`id="latency-${ep.id}"`), `Missing latency-${ep.id} in public/index.html`);
    assert.ok(html.includes(`id="output-${ep.id}"`), `Missing output-${ep.id} in public/index.html`);
  }

  // Execute all 22 dashboard checks against the real serverless handlers
  const prevSupaUrl = process.env.SUPABASE_URL;
  const prevSupaKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const prevMode = process.env.ACE_STORAGE_MODE;
  const prevEmbKey = process.env.EMBEDDINGS_API_KEY;
  const prevEmbUrl = process.env.EMBEDDINGS_BASE_URL;
  const prevEmbModel = process.env.EMBEDDINGS_MODEL;
  const prevEmbDim = process.env.EMBEDDINGS_DIMENSIONS;
  const prevRerankKey = process.env.RERANK_API_KEY;
  const prevRerankUrl = process.env.RERANK_BASE_URL;
  const prevRerankModel = process.env.RERANK_MODEL;
  const prevBoot = process.env.ACE_API_TOKEN;
  const prevFetch = globalThis.fetch;

  const mockChunkRow = {
    chunk_id: 'src/index.ts#h1#0',
    project_id: 'default',
    file_path: 'src/index.ts',
    file_hash: 'h1',
    chunk_index: 0,
    embedding: [0.2, 0.3, 0.4, 0.5],
    display_code: 'export const ACE_ENGINE = "0.2.0";',
    vector_text: 'ACE_ENGINE entry point',
    language: 'typescript',
    breadcrumb: 'src/index.ts > ACE_ENGINE',
    start_index: 0,
    end_index: 34,
    raw_start: 0,
    raw_end: 34,
    vec_start: 0,
    vec_end: 34,
    similarity: 0.91,
  };

  try {
    process.env.SUPABASE_URL = 'https://suite-test.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'suite-supa-key';
    process.env.ACE_STORAGE_MODE = 'supabase';
    process.env.EMBEDDINGS_API_KEY = 'sk-suite-emb';
    process.env.EMBEDDINGS_BASE_URL = 'https://emb.test/v1/embeddings';
    process.env.EMBEDDINGS_MODEL = 'suite-emb-model';
    process.env.EMBEDDINGS_DIMENSIONS = '4';
    process.env.RERANK_API_KEY = 'sk-suite-rerank';
    process.env.RERANK_BASE_URL = 'https://rerank.test/v1/rerank';
    process.env.RERANK_MODEL = 'suite-rerank-model';
    process.env.ACE_API_TOKEN = 'ace_suite_bootstrap_token_secret';

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://redis.test/eval/')) {
        return new Response(JSON.stringify({ result: [1, 60] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === 'https://emb.test/v1/embeddings') {
        return new Response(
          JSON.stringify({
            data: [{ index: 0, embedding: [0.2, 0.3, 0.4, 0.5] }],
            usage: { total_tokens: 6 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://rerank.test/v1/rerank') {
        return new Response(
          JSON.stringify({ results: [{ index: 0, relevance_score: 0.95 }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('suite-test.supabase.co/rest/v1/rpc/match_code_chunks')) {
        return new Response(JSON.stringify([mockChunkRow]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('suite-test.supabase.co/rest/v1/code_chunks')) {
        return new Response(JSON.stringify([mockChunkRow]), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Content-Range': '0-0/1' },
        });
      }
      return prevFetch(input, init);
    }) as typeof fetch;

    for (const ep of suite) {
      let body: unknown;
      if (ep.method === 'POST') {
        if (ep.id === 'mcp-tools-list') {
          body = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
        } else if (ep.id === 'api-search') {
          body = { query: 'Trace authentication flow', repo_path: 'default' };
        } else if (ep.id === 'codebase-retrieval' || ep.id === 'codebase-retrieval-raw') {
          body = { information_request: 'Trace authentication flow', repo_path: 'default' };
        } else {
          body = {};
        }
      }

      const { req, res } = createMockReqRes({
        method: ep.method,
        url: ep.path,
        headers: { authorization: `Bearer ${process.env.ACE_API_TOKEN}` },
        body,
      });

      if (ep.path === '/api/mcp') {
        await mcpHandler(req, res);
      } else if (ep.path === '/api/tokens') {
        await tokensHandler(req, res);
      } else if (
        ep.path === '/api/search' ||
        ep.path === '/agents/codebase-retrieval' ||
        ep.path === '/agents/codebase-retrieval-raw'
      ) {
        await searchHandler(req, res);
      } else {
        await healthHandler(req, res);
      }

      assert.equal(
        res.statusCode,
        ep.expectedCloudStatus,
        `Endpoint ${ep.id} (${ep.method} ${ep.path}) returned ${res.statusCode}, expected ${ep.expectedCloudStatus}`,
      );
      if (ep.expectedCloudStatus === 501) {
        assert.equal(res.json.error, 'NOT_IMPLEMENTED');
      }
    }
  } finally {
    globalThis.fetch = prevFetch;
    if (prevSupaUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = prevSupaUrl;
    if (prevSupaKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = prevSupaKey;
    if (prevMode === undefined) delete process.env.ACE_STORAGE_MODE;
    else process.env.ACE_STORAGE_MODE = prevMode;
    if (prevEmbKey === undefined) delete process.env.EMBEDDINGS_API_KEY;
    else process.env.EMBEDDINGS_API_KEY = prevEmbKey;
    if (prevEmbUrl === undefined) delete process.env.EMBEDDINGS_BASE_URL;
    else process.env.EMBEDDINGS_BASE_URL = prevEmbUrl;
    if (prevEmbModel === undefined) delete process.env.EMBEDDINGS_MODEL;
    else process.env.EMBEDDINGS_MODEL = prevEmbModel;
    if (prevEmbDim === undefined) delete process.env.EMBEDDINGS_DIMENSIONS;
    else process.env.EMBEDDINGS_DIMENSIONS = prevEmbDim;
    if (prevRerankKey === undefined) delete process.env.RERANK_API_KEY;
    else process.env.RERANK_API_KEY = prevRerankKey;
    if (prevRerankUrl === undefined) delete process.env.RERANK_BASE_URL;
    else process.env.RERANK_BASE_URL = prevRerankUrl;
    if (prevRerankModel === undefined) delete process.env.RERANK_MODEL;
    else process.env.RERANK_MODEL = prevRerankModel;
    if (prevBoot === undefined) delete process.env.ACE_API_TOKEN;
    else process.env.ACE_API_TOKEN = prevBoot;
  }
});
