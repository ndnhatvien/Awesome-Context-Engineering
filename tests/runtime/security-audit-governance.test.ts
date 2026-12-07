import assert from 'node:assert/strict';
import test from 'node:test';
import {
  signSecurityAuditCheckpoint,
  verifySecurityAuditCheckpoint,
  exportSecurityAuditEvents,
  monitorSecurityAuditIntegrity,
} from '../../src/security/auditGovernance.js';
import { setPinnedFetchTransportForTests } from '../../src/security/pinnedFetch.js';

setPinnedFetchTransportForTests((input, init) => globalThis.fetch(input, init));

test('checkpoint signatures are stable, verifiable, and tamper evident', () => {
  const old = {
    key: process.env.ACE_AUDIT_CHECKPOINT_HMAC_KEY,
    id: process.env.ACE_AUDIT_CHECKPOINT_KEY_ID,
    actor: process.env.ACE_AUDIT_ACTOR_HMAC_KEY,
  };
  process.env.ACE_AUDIT_CHECKPOINT_HMAC_KEY = 'test-checkpoint-key-with-more-than-32-characters';
  process.env.ACE_AUDIT_CHECKPOINT_KEY_ID = 'test-key-v1';
  try {
    const checkpoint = signSecurityAuditCheckpoint({
      throughSequenceId: 42,
      chainHash: 'a'.repeat(64),
    }, new Date('2026-12-08T00:00:00.000Z'));
    assert.equal(verifySecurityAuditCheckpoint(checkpoint), true);
    assert.equal(verifySecurityAuditCheckpoint({ ...checkpoint, throughSequenceId: 43 }), false);
    assert.equal(verifySecurityAuditCheckpoint(checkpoint, 'different-key-with-more-than-32-chars'), false);
  } finally {
    if (old.key === undefined) delete process.env.ACE_AUDIT_CHECKPOINT_HMAC_KEY;
    else process.env.ACE_AUDIT_CHECKPOINT_HMAC_KEY = old.key;
    if (old.id === undefined) delete process.env.ACE_AUDIT_CHECKPOINT_KEY_ID;
    else process.env.ACE_AUDIT_CHECKPOINT_KEY_ID = old.id;
    if (old.actor === undefined) delete process.env.ACE_AUDIT_ACTOR_HMAC_KEY;
    else process.env.ACE_AUDIT_ACTOR_HMAC_KEY = old.actor;
  }
});

test('export validates bounded pagination before making a request', async () => {
  await assert.rejects(() => exportSecurityAuditEvents({ limit: 501 }), /Invalid/);
  await assert.rejects(() => exportSecurityAuditEvents({ afterSequenceId: -1 }), /Invalid/);
});

test('integrity monitor reports unavailable verifier without leaking details', async () => {
  const old = {
    url: process.env.SUPABASE_URL,
    key: process.env.SUPABASE_SERVICE_ROLE_KEY,
    fetch: globalThis.fetch,
  };
  const alerts: Array<{ type: string; reason: string }> = [];
  try {
    process.env.SUPABASE_URL = 'https://supabase.example';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role';
    globalThis.fetch = (async () => new Response('failure', { status: 503 })) as typeof fetch;
    const result = await monitorSecurityAuditIntegrity((alert) => { alerts.push(alert); });
    assert.deepEqual(result, { valid: false });
    assert.deepEqual(alerts, [{
      type: 'verification_unavailable',
      reason: 'verification_rpc_unavailable',
    }]);
  } finally {
    if (old.url === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = old.url;
    if (old.key === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = old.key;
    globalThis.fetch = old.fetch;
  }
});

test('checkpoint signing rejects reuse of the actor pseudonymization key', () => {
  const old = {
    checkpoint: process.env.ACE_AUDIT_CHECKPOINT_HMAC_KEY,
    actor: process.env.ACE_AUDIT_ACTOR_HMAC_KEY,
    id: process.env.ACE_AUDIT_CHECKPOINT_KEY_ID,
  };
  const shared = 'shared-audit-key-material-with-32-characters';
  process.env.ACE_AUDIT_CHECKPOINT_HMAC_KEY = shared;
  process.env.ACE_AUDIT_ACTOR_HMAC_KEY = shared;
  process.env.ACE_AUDIT_CHECKPOINT_KEY_ID = 'shared-key-test';
  try {
    assert.throws(
      () => signSecurityAuditCheckpoint({
        throughSequenceId: 1,
        chainHash: 'b'.repeat(64),
      }),
      /must be distinct/,
    );
  } finally {
    if (old.checkpoint === undefined) delete process.env.ACE_AUDIT_CHECKPOINT_HMAC_KEY;
    else process.env.ACE_AUDIT_CHECKPOINT_HMAC_KEY = old.checkpoint;
    if (old.actor === undefined) delete process.env.ACE_AUDIT_ACTOR_HMAC_KEY;
    else process.env.ACE_AUDIT_ACTOR_HMAC_KEY = old.actor;
    if (old.id === undefined) delete process.env.ACE_AUDIT_CHECKPOINT_KEY_ID;
    else process.env.ACE_AUDIT_CHECKPOINT_KEY_ID = old.id;
  }
});
