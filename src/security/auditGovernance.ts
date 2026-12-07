import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { verifyPersistedSecurityAuditChain } from './auditPersistence.js';
import { fetchPinnedHttps } from './pinnedFetch.js';

const REQUEST_TIMEOUT_MS = 4_000;
const MAX_EXPORT_PAGE_SIZE = 500;

export interface SecurityAuditExportPage {
  events: Array<{
    sequence_id: number;
    event_id: string;
    occurred_at: string;
    event: Record<string, unknown>;
    previous_hash: string;
    entry_hash: string;
  }>;
  nextAfterSequenceId: number;
  hasMore: boolean;
  throughSequenceId: number;
  chainHeadSequenceId: number;
  chainHeadHash: string;
  retentionPolicy: {
    policyVersion: number;
    minimumRetentionDays: number;
    archiveAfterDays: number;
    archiveRequired: boolean;
  };
}

export interface SecurityAuditCheckpoint {
  checkpointId: string;
  generatedAt: string;
  throughSequenceId: number;
  chainHash: string;
  keyId: string;
  signature: string;
}

function getConfig(): { url: string; key: string } {
  const rawUrl = process.env.SUPABASE_URL?.trim();
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!rawUrl || !key) throw new Error('Supabase service-role configuration is required');
  const url = new URL(rawUrl);
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error('Audit governance requires an HTTPS Supabase URL');
  }
  return { url: url.origin, key };
}

async function rpc<T>(name: string, body: Record<string, unknown>): Promise<T> {
  const config = getConfig();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  timer.unref?.();
  try {
    const response = await fetchPinnedHttps(`${config.url}/rest/v1/rpc/${name}`, {
      method: 'POST',
      headers: {
        apikey: config.key,
        Authorization: `Bearer ${config.key}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`Audit governance RPC failed (HTTP ${response.status})`);
    return (await response.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

export async function exportSecurityAuditEvents(
  options: { afterSequenceId?: number; throughSequenceId?: number; limit?: number } = {},
): Promise<SecurityAuditExportPage> {
  const after = options.afterSequenceId ?? 0;
  const limit = options.limit ?? 200;
  if (
    !Number.isSafeInteger(after) ||
    after < 0 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > MAX_EXPORT_PAGE_SIZE ||
    (options.throughSequenceId !== undefined &&
      (!Number.isSafeInteger(options.throughSequenceId) || options.throughSequenceId < after))
  ) {
    throw new Error('Invalid security audit export range');
  }
  const page = await rpc<SecurityAuditExportPage>('export_security_audit_events', {
    p_after_sequence_id: after,
    p_through_sequence_id: options.throughSequenceId ?? null,
    p_limit: limit,
  });
  if (
    !page ||
    !Array.isArray(page.events) ||
    typeof page.nextAfterSequenceId !== 'number' ||
    typeof page.hasMore !== 'boolean' ||
    typeof page.chainHeadHash !== 'string'
  ) {
    throw new Error('Audit export returned an invalid page');
  }
  return page;
}

function checkpointSigningPayload(checkpoint: Omit<SecurityAuditCheckpoint, 'signature'>): string {
  return JSON.stringify({
    checkpointId: checkpoint.checkpointId,
    generatedAt: checkpoint.generatedAt,
    throughSequenceId: checkpoint.throughSequenceId,
    chainHash: checkpoint.chainHash,
    keyId: checkpoint.keyId,
  });
}

export function signSecurityAuditCheckpoint(
  input: Omit<SecurityAuditCheckpoint, 'checkpointId' | 'generatedAt' | 'signature'>,
  now = new Date(),
): SecurityAuditCheckpoint {
  const secret = process.env.ACE_AUDIT_CHECKPOINT_HMAC_KEY;
  const keyId = process.env.ACE_AUDIT_CHECKPOINT_KEY_ID;
  if (secret && secret === process.env.ACE_AUDIT_ACTOR_HMAC_KEY) {
    throw new Error('Audit actor and checkpoint HMAC keys must be distinct');
  }
  if (!secret || secret.length < 32 || !keyId || !/^[A-Za-z0-9._-]{1,64}$/.test(keyId)) {
    throw new Error('Audit checkpoint signing key and key ID are required');
  }
  if (
    !Number.isSafeInteger(input.throughSequenceId) ||
    input.throughSequenceId < 0 ||
    !/^[a-f0-9]{64}$/.test(input.chainHash)
  ) {
    throw new Error('Invalid audit checkpoint chain position');
  }
  const unsigned = {
    checkpointId: randomUUID(),
    generatedAt: now.toISOString(),
    throughSequenceId: input.throughSequenceId,
    chainHash: input.chainHash,
    keyId,
  };
  const signature = createHmac('sha256', secret)
    .update(checkpointSigningPayload(unsigned))
    .digest('hex');
  return { ...unsigned, signature };
}

export function verifySecurityAuditCheckpoint(
  checkpoint: SecurityAuditCheckpoint,
  secret = process.env.ACE_AUDIT_CHECKPOINT_HMAC_KEY,
): boolean {
  if (
    !secret ||
    secret.length < 32 ||
    secret === process.env.ACE_AUDIT_ACTOR_HMAC_KEY ||
    !/^[a-f0-9]{64}$/.test(checkpoint.signature)
  ) return false;
  const { signature, ...unsigned } = checkpoint;
  const expected = createHmac('sha256', secret).update(checkpointSigningPayload(unsigned)).digest();
  const supplied = Buffer.from(signature, 'hex');
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

export async function createAndPersistSecurityAuditCheckpoint(): Promise<SecurityAuditCheckpoint> {
  const verification = await verifyPersistedSecurityAuditChain();
  if (!verification.valid) {
    throw new Error(
      `Cannot checkpoint an invalid audit chain: ${verification.reason ?? 'unknown'}`,
    );
  }
  const page = await exportSecurityAuditEvents({ limit: 1 });
  const finalVerification = await verifyPersistedSecurityAuditChain();
  if (!finalVerification.valid || finalVerification.checked < page.chainHeadSequenceId) {
    throw new Error('Audit chain changed or failed verification while creating checkpoint');
  }
  const checkpoint = signSecurityAuditCheckpoint({
    throughSequenceId: page.chainHeadSequenceId,
    chainHash: page.chainHeadHash,
  });
  await rpc('record_security_audit_checkpoint', { p_checkpoint: checkpoint });
  return checkpoint;
}

/** Monitoring adapter: caller owns alert delivery and its retry/dead-letter policy. */
export async function monitorSecurityAuditIntegrity(
  onAlert: (alert: {
    type: 'chain_invalid' | 'verification_unavailable';
    reason: string;
  }) => void | Promise<void>,
): Promise<{ valid: boolean; checked?: number }> {
  try {
    const result = await verifyPersistedSecurityAuditChain();
    if (!result.valid) {
      await onAlert({ type: 'chain_invalid', reason: result.reason ?? 'integrity_check_failed' });
    }
    return { valid: result.valid, checked: result.checked };
  } catch {
    await onAlert({ type: 'verification_unavailable', reason: 'verification_rpc_unavailable' });
    return { valid: false };
  }
}

export async function recordSecurityAuditArchiveReceipt(input: {
  receiptId: string;
  throughSequenceId: number;
  chainHash: string;
  archiveUriRef: string;
  archivedAt?: string;
  verified: boolean;
}): Promise<void> {
  if (
    !/^[0-9a-f-]{36}$/i.test(input.receiptId) ||
    !Number.isSafeInteger(input.throughSequenceId) ||
    input.throughSequenceId < 0 ||
    !/^[a-f0-9]{64}$/.test(input.chainHash) ||
    input.archiveUriRef.length < 1 ||
    input.archiveUriRef.length > 128 ||
    /https?:\/\//i.test(input.archiveUriRef)
  ) {
    throw new Error('Invalid security audit archive receipt');
  }
  await rpc('record_security_audit_archive_receipt', {
    p_receipt: {
      receiptId: input.receiptId,
      throughSequenceId: input.throughSequenceId,
      chainHash: input.chainHash,
      archiveUriRef: input.archiveUriRef,
      archivedAt: input.archivedAt ?? new Date().toISOString(),
      verified: input.verified,
    },
  });
}
