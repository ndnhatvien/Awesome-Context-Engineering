import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import test from 'node:test';
import searchHandler from '../../api/search.js';
import mcpHandler from '../../api/mcp.js';

function createRequest(method: string, url: string, authorization?: string) {
  const req = new EventEmitter() as unknown as IncomingMessage & {
    method: string;
    url: string;
    headers: Record<string, string>;
    body?: unknown;
  };
  req.method = method;
  req.url = url;
  req.headers = {
    host: 'localhost',
    ...(authorization ? { authorization } : {}),
  };

  let payload = '';
  const res = {
    statusCode: 200,
    headers: {} as Record<string, string>,
    setHeader(name: string, value: string) {
      this.headers[name.toLowerCase()] = value;
    },
    end(chunk?: string) {
      payload += chunk || '';
    },
    get json() {
      return payload ? JSON.parse(payload) : null;
    },
  } as unknown as ServerResponse & {
    statusCode: number;
    headers: Record<string, string>;
    json: unknown;
  };

  return { req, res };
}

test('serverless Search rejects missing, malformed, and query-string credentials', async () => {
  for (const url of ['/api/search', '/api/search?token=ace_fake_token']) {
    const { req, res } = createRequest('POST', url);
    await searchHandler(req, res);
    assert.equal(res.statusCode, 401);
    assert.equal((res as any).json.error, 'UNAUTHORIZED');
    assert.equal(res.headers['cache-control'], 'no-store');
  }

  const { req, res } = createRequest('POST', '/api/search', 'Basic abc123');
  await searchHandler(req, res);
  assert.equal(res.statusCode, 401);
});

test('serverless MCP requires bearer auth for JSON-RPC but leaves discovery public', async () => {
  for (const url of ['/api/mcp', '/api/mcp?token=ace_fake_token']) {
    const { req, res } = createRequest('POST', url);
    await mcpHandler(req, res);
    assert.equal(res.statusCode, 401);
    assert.equal((res as any).json.error.code, -32001);
  }

  const { req, res } = createRequest('GET', '/api/mcp');
  await mcpHandler(req, res);
  assert.equal(res.statusCode, 200);
  assert.equal((res as any).json.status, 'ready');
});

test('serverless MCP rejects unsupported HTTP methods', async () => {
  const { req, res } = createRequest('PUT', '/api/mcp');
  await mcpHandler(req, res);
  assert.equal(res.statusCode, 405);
  assert.equal((res as any).json.error, 'METHOD_NOT_ALLOWED');
});
