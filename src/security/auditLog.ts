import { createHmac, randomUUID } from 'node:crypto';
import { logger } from '../utils/logger.js';
import { persistSecurityAuditEvent } from './auditPersistence.js';

export type SecurityAuditSurface =
  | 'search_api'
  | 'mcp_api'
  | 'token_api'
  | 'auth_api'
  | 'admin_api';
export type SecurityAuditAction =
  | 'authentication'
  | 'authorization'
  | 'rate_limit'
  | 'token_create'
  | 'token_list'
  | 'token_revoke'
  | 'cdk_redeem'
  | 'quota_update'
  | 'request_validation';
export type SecurityAuditOutcome = 'success' | 'denied' | 'throttled' | 'unavailable' | 'failure';
export type SecurityAuditReason =
  | 'missing_or_invalid_credential'
  | 'authentication_succeeded'
  | 'identity_mismatch'
  | 'rate_limit_exceeded'
  | 'rate_limiter_unavailable'
  | 'invalid_provider_url'
  | 'token_created'
  | 'token_listed'
  | 'token_revoked'
  | 'token_not_found_or_not_owned'
  | 'internal_error';

export interface SecurityAuditInput {
  surface: SecurityAuditSurface;
  action: SecurityAuditAction;
  outcome: SecurityAuditOutcome;
  reason: SecurityAuditReason;
  actorId?: string;
}
export interface SecurityAuditEvent {
  schemaVersion: 1;
  eventId: string;
  occurredAt: string;
  surface: SecurityAuditSurface;
  action: SecurityAuditAction;
  outcome: SecurityAuditOutcome;
  reason: SecurityAuditReason;
  actorRef?: string;
}
export type SecurityAuditSink = (event: SecurityAuditEvent) => void | Promise<void>;

function opaqueActorReference(actorId: string): string | undefined {
  const key = process.env.ACE_AUDIT_ACTOR_HMAC_KEY;
  if (!key || key.length < 32 || key === process.env.ACE_AUDIT_CHECKPOINT_HMAC_KEY) {
    return undefined;
  }
  return createHmac('sha256', key).update(actorId).digest('hex');
}

export function createSecurityAuditEvent(
  input: SecurityAuditInput,
  now: Date = new Date(),
): SecurityAuditEvent {
  const event: SecurityAuditEvent = {
    schemaVersion: 1,
    eventId: randomUUID(),
    occurredAt: now.toISOString(),
    surface: input.surface,
    action: input.action,
    outcome: input.outcome,
    reason: input.reason,
  };
  if (input.actorId) {
    const actorRef = opaqueActorReference(input.actorId);
    if (actorRef) event.actorRef = actorRef;
  }
  return event;
}

/**
 * Emit a bounded event to application telemetry and, when configured, the
 * transactional PostgreSQL audit ledger. Persistence failures are observable
 * but do not rewrite the already-made authentication/authorization decision.
 */
export async function writeSecurityAuditEvent(
  input: SecurityAuditInput,
  sink: SecurityAuditSink = async (event) => {
    logger.info({ securityAudit: event }, 'security_audit');
    const persisted = await persistSecurityAuditEvent(event);
    if (!persisted && process.env.NODE_ENV === 'production') {
      logger.warn(
        { securityAuditPersistence: 'not_configured' },
        'security_audit_persistence_unavailable',
      );
    }
  },
): Promise<void> {
  const event = createSecurityAuditEvent(input);
  try {
    await sink(event);
  } catch {
    logger.error(
      { securityAuditPersistence: 'failed', eventId: event.eventId },
      'security_audit_persistence_failed',
    );
  }
}
