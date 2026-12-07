import { createHmac, randomUUID } from 'node:crypto';
import { logger } from '../utils/logger.js';

export type SecurityAuditSurface = 'search_api' | 'mcp_api' | 'token_api';
export type SecurityAuditAction =
  | 'authentication'
  | 'authorization'
  | 'rate_limit'
  | 'token_create'
  | 'token_list'
  | 'token_revoke'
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

export type SecurityAuditSink = (event: SecurityAuditEvent) => void;

function opaqueActorReference(actorId: string): string | undefined {
  const key = process.env.ACE_AUDIT_ACTOR_HMAC_KEY;
  if (!key || key.length < 32) return undefined;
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
 * Emit a bounded, allowlisted security event. The input schema intentionally
 * has no fields for credentials, request bodies, URLs, IP addresses, or messages.
 * Audit sink errors must never change the outcome of the protected request.
 */
export function writeSecurityAuditEvent(
  input: SecurityAuditInput,
  sink: SecurityAuditSink = (event) => logger.info({ securityAudit: event }, 'security_audit'),
): void {
  const event = createSecurityAuditEvent(input);
  try {
    sink(event);
  } catch {
    // Audit telemetry is best-effort; do not turn a completed auth decision into
    // an availability failure. Deployments should alert on logger transport errors.
  }
}
