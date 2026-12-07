import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import test from 'node:test';
import tokensHandler from '../../api/tokens.js';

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

test('API token management rejects unauthenticated create/list/revoke requests', async () => {
  const cases = [
    ['POST', '/api/tokens'],
    ['GET', '/api/tokens?userId=developer'],
    ['DELETE', '/api/tokens/0123456789abcdef0123456789abcdef'],
  ] as const;

  for (const [method, url] of cases) {
    const { req, res } = createRequest(method, url);
    await tokensHandler(req, res);
    assert.equal(res.statusCode, 401, `${method} ${url} must require authentication`);
    assert.equal((res as any).json.error, 'UNAUTHORIZED');
  }
});

test('API token management does not accept query-string tokens as credentials', async () => {
  const { req, res } = createRequest('GET', '/api/tokens?token=ace_fake_token');
  await tokensHandler(req, res);
  assert.equal(res.statusCode, 401);
  assert.equal((res as any).json.error, 'UNAUTHORIZED');
});

test('API token management rejects unsupported methods before token operations', async () => {
  const { req, res } = createRequest('PUT', '/api/tokens');
  await tokensHandler(req, res);
  assert.equal(res.statusCode, 405);
  assert.equal((res as any).json.error, 'METHOD_NOT_ALLOWED');
});
