import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

const baseUrl = process.env.ACE_AUDIT_TEST_SUPABASE_URL;
const serviceKey = process.env.ACE_AUDIT_TEST_SUPABASE_SERVICE_ROLE_KEY;
const enabled = Boolean(baseUrl && serviceKey);

async function rpc(name: string, body: Record<string, unknown>): Promise<any> {
  const response = await fetch(`${baseUrl}/rest/v1/rpc/${name}`, {
    method: 'POST',
    headers: {
      apikey: serviceKey!,
      Authorization: `Bearer ${serviceKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  assert.equal(response.ok, true, `${name} failed: HTTP ${response.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

function event(eventId = randomUUID()) {
  return {
    schemaVersion: 1,
    eventId,
    occurredAt: new Date().toISOString(),
    surface: 'token_api',
    action: 'token_create',
    outcome: 'success',
    reason: 'token_created',
  };
}

test('PostgreSQL audit ledger serializes concurrent writes, deduplicates retries, and denies mutation', {
  skip: !enabled ? 'Set dedicated ACE_AUDIT_TEST_SUPABASE_URL and ACE_AUDIT_TEST_SUPABASE_SERVICE_ROLE_KEY' : false,
}, async () => {
  const events = Array.from({ length: 12 }, () => event());
  const appended = await Promise.all(events.map((value) =>
    rpc('append_security_audit_event', { p_event: value }),
  ));
  const sequenceIds = appended.map((item) => Number(item.sequenceId));
  assert.equal(new Set(sequenceIds).size, events.length);
  assert.equal(appended.every((item) => item.persisted === true), true);

  const duplicateEvent = event();
  const first = await rpc('append_security_audit_event', { p_event: duplicateEvent });
  const retry = await rpc('append_security_audit_event', { p_event: duplicateEvent });
  assert.equal(Number(retry.sequenceId), Number(first.sequenceId));
  assert.equal(retry.entryHash, first.entryHash);
  assert.equal(retry.duplicate, true);

  const reusedId = event();
  await rpc('append_security_audit_event', { p_event: reusedId });
  await assert.rejects(
    () => rpc('append_security_audit_event', {
      p_event: { ...reusedId, reason: 'token_listed' },
    }),
  );

  const verification = await rpc('verify_security_audit_chain', {});
  assert.equal(verification.valid, true);

  const directMutation = await fetch(`${baseUrl}/rest/v1/security_audit_events?event_id=eq.${events[0].eventId}`, {
    method: 'PATCH',
    headers: {
      apikey: serviceKey!,
      Authorization: `Bearer ${serviceKey}`,
      'Content-Type': 'application/json',
      Prefer: 'return=minimal',
    },
    body: JSON.stringify({ event: { tampered: true } }),
  });
  assert.equal([401, 403].includes(directMutation.status), true,
    'service role must not mutate ledger tables directly');
});
