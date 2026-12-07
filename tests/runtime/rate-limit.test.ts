import assert from 'node:assert/strict';
import test from 'node:test';
import { checkRateLimit } from '../../src/security/rateLimit.js';
import { setPinnedFetchTransportForTests } from '../../src/security/pinnedFetch.js';

setPinnedFetchTransportForTests((input, init) => globalThis.fetch(input, init));

const originalFetch = globalThis.fetch;
const originalUrl = process.env.UPSTASH_REDIS_REST_URL;
const originalToken = process.env.UPSTASH_REDIS_REST_TOKEN;

test('distributed limiter uses an atomic Redis script and isolates identities', async () => {
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'secret';
  const requests: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    requests.push(String(input));
    return new Response(JSON.stringify({ result: [2, 41] }), { status: 200 });
  }) as typeof fetch;

  try {
    const first = await checkRateLimit('user-a', 'search', 1_700_000_000_000);
    const second = await checkRateLimit('user-b', 'search', 1_700_000_000_000);
    assert.equal(first.allowed, true);
    assert.equal(second.allowed, true);
    assert.notEqual(requests[0], requests[1]);
    assert.match(decodeURIComponent(requests[0]), /INCR/);
    assert.match(decodeURIComponent(requests[0]), /EXPIRE/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('distributed limiter returns a bounded retry delay when the limit is exceeded', async () => {
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'secret';
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ result: [31, 17] }), { status: 200 })) as typeof fetch;

  try {
    const result = await checkRateLimit('user-a', 'search');
    assert.equal(result.allowed, false);
    if (!result.allowed && !('unavailable' in result)) {
      assert.equal(result.retryAfterSeconds, 17);
    } else {
      assert.fail('Expected a rate-limit decision');
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('distributed limiter fails closed when shared storage is not configured', async () => {
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  try {
    assert.deepEqual(await checkRateLimit('user-a', 'mcp'), {
      allowed: false,
      unavailable: true,
    });
  } finally {
    if (originalUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
    else process.env.UPSTASH_REDIS_REST_URL = originalUrl;
    if (originalToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
    else process.env.UPSTASH_REDIS_REST_TOKEN = originalToken;
  }
});
