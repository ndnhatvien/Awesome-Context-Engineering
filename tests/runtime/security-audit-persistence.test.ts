import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createSecurityAuditEvent,
  writeSecurityAuditEvent,
  type SecurityAuditEvent,
} from '../../src/security/auditLog.js';
import {
import { setPinnedFetchTransportForTests } from '../../src/security/pinnedFetch.js';

setPinnedFetchTransportForTests((input, init) => globalThis.fetch(input, init));
  persistSecurityAuditEvent,
  verifyPersistedSecurityAuditChain,
} from '../../src/security/auditPersistence.js';

test('security audit event uses a bounded schema and opaque actor reference', () => {
  const originalKey = process.env.ACE_AUDIT_ACTOR_HMAC_KEY;
  process.env.ACE_AUDIT_ACTOR_HMAC_KEY = 'test-only-audit-hmac-key-with-32-bytes';
  try {
    const event = createSecurityAuditEvent({
      surface: 'token_api', action: 'token_create', outcome: 'success',
      reason: 'token_created', actorId: 'user-123',
    }, new Date('2026-12-07T00:00:00.000Z'));
    assert.deepEqual(Object.keys(event).sort(), [
      'action','actorRef','eventId','occurredAt','outcome','reason','schemaVersion','surface',
    ]);
    assert.equal(event.schemaVersion, 1);
    assert.equal(event.occurredAt, '2026-12-07T00:00:00.000Z');
    assert.notEqual(event.actorRef, 'user-123');
    assert.match(event.actorRef ?? '', /^[a-f0-9]{64}$/);
  } finally {
    if (originalKey === undefined) delete process.env.ACE_AUDIT_ACTOR_HMAC_KEY;
    else process.env.ACE_AUDIT_ACTOR_HMAC_KEY = originalKey;
  }
});

test('untrusted fields and credentials are never copied into audit events', () => {
  const secret = 'Bearer super-secret-token';
  const input = {
    surface: 'search_api', action: 'authentication', outcome: 'denied',
    reason: 'missing_or_invalid_credential', actorId: 'user-123',
    authorization: secret, apiKey: secret, requestBody: secret,
    url: 'https://internal.example', message: secret,
  } as unknown as Parameters<typeof createSecurityAuditEvent>[0];
  const serialized = JSON.stringify(createSecurityAuditEvent(input));
  assert.equal(serialized.includes(secret), false);
  assert.equal(serialized.includes('authorization'), false);
  assert.equal(serialized.includes('requestBody'), false);
  assert.equal(serialized.includes('internal.example'), false);
});

test('awaited audit writer does not let sink failure alter request handling', async () => {
  let received: SecurityAuditEvent | undefined;
  await writeSecurityAuditEvent({
    surface: 'mcp_api', action: 'rate_limit', outcome: 'throttled',
    reason: 'rate_limit_exceeded', actorId: 'user-123',
  }, async (event) => { received = event; });
  assert.equal(received?.surface, 'mcp_api');
  assert.equal(received?.outcome, 'throttled');
  await assert.doesNotReject(() => writeSecurityAuditEvent({
    surface: 'mcp_api', action: 'authentication', outcome: 'denied',
    reason: 'missing_or_invalid_credential',
  }, async () => { throw new Error('sink unavailable'); }));
});

test('Supabase persistence requires service-role credentials and HTTPS', async () => {
  const previous = {
    url: process.env.SUPABASE_URL,
    key: process.env.SUPABASE_SERVICE_ROLE_KEY,
    required: process.env.ACE_AUDIT_PERSISTENCE_REQUIRED,
    fetch: globalThis.fetch,
  };
  try {
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    process.env.ACE_AUDIT_PERSISTENCE_REQUIRED = 'true';
    await assert.rejects(() => persistSecurityAuditEvent(createSecurityAuditEvent({
      surface: 'token_api', action: 'authentication', outcome: 'success',
      reason: 'authentication_succeeded',
    })), /not configured/);
    process.env.SUPABASE_URL = 'http://supabase.test';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-test';
    await assert.rejects(() => verifyPersistedSecurityAuditChain(), /HTTPS/);
  } finally {
    if (previous.url === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = previous.url;
    if (previous.key === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = previous.key;
    if (previous.required === undefined) delete process.env.ACE_AUDIT_PERSISTENCE_REQUIRED;
    else process.env.ACE_AUDIT_PERSISTENCE_REQUIRED = previous.required;
    globalThis.fetch = previous.fetch;
  }
});

test('transient HTTP failures retry and accept the idempotent acknowledgement', async () => {
  const previous = {
    url: process.env.SUPABASE_URL,
    key: process.env.SUPABASE_SERVICE_ROLE_KEY,
    fetch: globalThis.fetch,
  };
  let calls = 0;
  try {
    process.env.SUPABASE_URL = 'https://supabase.example';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-test';
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 1) return new Response('', { status: 503 });
      return Response.json({
        sequenceId: 12, entryHash: 'a'.repeat(64), persisted: true, duplicate: true,
      });
    }) as typeof fetch;
    const event = createSecurityAuditEvent({
      surface: 'token_api', action: 'token_create', outcome: 'success',
      reason: 'token_created',
    });
    assert.equal(await persistSecurityAuditEvent(event), true);
    assert.equal(calls, 2);
  } finally {
    if (previous.url === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = previous.url;
    if (previous.key === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = previous.key;
    globalThis.fetch = previous.fetch;
  }
});

test('non-retryable client failures stop immediately', async () => {
  const previous = {
    url: process.env.SUPABASE_URL,
    key: process.env.SUPABASE_SERVICE_ROLE_KEY,
    fetch: globalThis.fetch,
  };
  let calls = 0;
  try {
    process.env.SUPABASE_URL = 'https://supabase.example';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-test';
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response('', { status: 400 });
    }) as typeof fetch;
    await assert.rejects(() => persistSecurityAuditEvent(createSecurityAuditEvent({
      surface: 'token_api', action: 'token_create', outcome: 'success',
      reason: 'token_created',
    })), /HTTP 400/);
    assert.equal(calls, 1);
  } finally {
    if (previous.url === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = previous.url;
    if (previous.key === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = previous.key;
    globalThis.fetch = previous.fetch;
  }
});
