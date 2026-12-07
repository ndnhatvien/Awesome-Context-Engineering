import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createSecurityAuditEvent,
  writeSecurityAuditEvent,
  type SecurityAuditEvent,
} from '../../src/security/auditLog.js';

test('security audit event uses a bounded schema and opaque actor reference', () => {
  const originalKey = process.env.ACE_AUDIT_ACTOR_HMAC_KEY;
  process.env.ACE_AUDIT_ACTOR_HMAC_KEY = 'test-only-audit-hmac-key-with-32-bytes';
  const event = createSecurityAuditEvent(
    {
      surface: 'token_api',
      action: 'token_create',
      outcome: 'success',
      reason: 'token_created',
      actorId: 'user-123',
    },
    new Date('2026-12-07T00:00:00.000Z'),
  );

  assert.deepEqual(Object.keys(event).sort(), [
    'action',
    'actorRef',
    'eventId',
    'occurredAt',
    'outcome',
    'reason',
    'schemaVersion',
    'surface',
  ]);
  assert.equal(event.schemaVersion, 1);
  assert.equal(event.occurredAt, '2026-12-07T00:00:00.000Z');
  assert.notEqual(event.actorRef, 'user-123');
  assert.match(event.actorRef ?? '', /^[a-f0-9]{64}$/);
  if (originalKey === undefined) delete process.env.ACE_AUDIT_ACTOR_HMAC_KEY;
  else process.env.ACE_AUDIT_ACTOR_HMAC_KEY = originalKey;
});

test('untrusted fields and credential values are never copied into audit events', () => {
  const secret = 'Bearer super-secret-token';
  const input = {
    surface: 'search_api',
    action: 'authentication',
    outcome: 'denied',
    reason: 'missing_or_invalid_credential',
    actorId: 'user-123',
    authorization: secret,
    apiKey: secret,
    requestBody: secret,
    url: 'https://internal.example',
    message: secret,
  } as unknown as Parameters<typeof createSecurityAuditEvent>[0];

  const event = createSecurityAuditEvent(input);
  const serialized = JSON.stringify(event);
  assert.equal(serialized.includes(secret), false);
  assert.equal(serialized.includes('authorization'), false);
  assert.equal(serialized.includes('requestBody'), false);
  assert.equal(serialized.includes('internal.example'), false);
});

test('audit sink receives the event and sink failures do not affect request handling', () => {
  let received: SecurityAuditEvent | undefined;
  writeSecurityAuditEvent(
    {
      surface: 'mcp_api',
      action: 'rate_limit',
      outcome: 'throttled',
      reason: 'rate_limit_exceeded',
      actorId: 'user-123',
    },
    (event) => {
      received = event;
    },
  );
  assert.equal(received?.surface, 'mcp_api');
  assert.equal(received?.outcome, 'throttled');

  assert.doesNotThrow(() =>
    writeSecurityAuditEvent(
      {
        surface: 'mcp_api',
        action: 'authentication',
        outcome: 'denied',
        reason: 'missing_or_invalid_credential',
      },
      () => {
        throw new Error('sink unavailable');
      },
    ),
  );
});

test('actor pseudonymization is disabled when the checkpoint signing key is reused', () => {
  const oldActor = process.env.ACE_AUDIT_ACTOR_HMAC_KEY;
  const oldCheckpoint = process.env.ACE_AUDIT_CHECKPOINT_HMAC_KEY;
  const shared = 'same-key-material-with-at-least-32-characters';
  process.env.ACE_AUDIT_ACTOR_HMAC_KEY = shared;
  process.env.ACE_AUDIT_CHECKPOINT_HMAC_KEY = shared;
  try {
    const event = createSecurityAuditEvent({
      surface: 'token_api',
      action: 'authentication',
      outcome: 'success',
      reason: 'authentication_succeeded',
      actorId: 'user-123',
    });
    assert.equal(event.actorRef, undefined);
  } finally {
    if (oldActor === undefined) delete process.env.ACE_AUDIT_ACTOR_HMAC_KEY;
    else process.env.ACE_AUDIT_ACTOR_HMAC_KEY = oldActor;
    if (oldCheckpoint === undefined) delete process.env.ACE_AUDIT_CHECKPOINT_HMAC_KEY;
    else process.env.ACE_AUDIT_CHECKPOINT_HMAC_KEY = oldCheckpoint;
  }
});
