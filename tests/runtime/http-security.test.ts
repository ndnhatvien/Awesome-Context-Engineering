import assert from 'node:assert/strict';
import test from 'node:test';
import { applyApiSecurityHeaders } from '../../src/security/httpSecurity.js';

function mockResponse() {
  const headers = new Map<string, string>();
  return {
    headers,
    statusCode: 200,
    setHeader(name: string, value: string) { headers.set(name.toLowerCase(), value); },
    end() { return this; },
  };
}

test('API security headers are always applied and CORS uses an exact configured origin', () => {
  const previous = process.env.ACE_CORS_ALLOWED_ORIGINS;
  process.env.ACE_CORS_ALLOWED_ORIGINS = 'https://app.example.com';
  const response = mockResponse();
  const accepted = applyApiSecurityHeaders(
    { method: 'POST', headers: { origin: 'https://app.example.com' } } as never,
    response as never,
    { methods: 'POST, OPTIONS', headers: 'Authorization, Content-Type' },
  );
  assert.equal(accepted, true);
  assert.equal(response.headers.get('access-control-allow-origin'), 'https://app.example.com');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  if (previous === undefined) delete process.env.ACE_CORS_ALLOWED_ORIGINS;
  else process.env.ACE_CORS_ALLOWED_ORIGINS = previous;
});

test('unknown and wildcard CORS origins are denied on preflight', () => {
  const previous = process.env.ACE_CORS_ALLOWED_ORIGINS;
  process.env.ACE_CORS_ALLOWED_ORIGINS = '*';
  const response = mockResponse();
  const accepted = applyApiSecurityHeaders(
    { method: 'OPTIONS', headers: { origin: 'https://attacker.example' } } as never,
    response as never,
    { methods: 'GET, OPTIONS', headers: 'Authorization' },
  );
  assert.equal(accepted, false);
  assert.equal(response.statusCode, 403);
  assert.equal(response.headers.has('access-control-allow-origin'), false);
  if (previous === undefined) delete process.env.ACE_CORS_ALLOWED_ORIGINS;
  else process.env.ACE_CORS_ALLOWED_ORIGINS = previous;
});
