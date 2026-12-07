import type { SecurityAuditEvent } from './auditLog.js';
import { fetchPinnedHttps } from './pinnedFetch.js';

const REQUEST_TIMEOUT_MS = 4_000;
const MAX_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 150;

function getAuditRpcConfig(): { url: string; key: string } | null {
  const url = process.env.SUPABASE_URL?.trim();
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !key) return null;

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('Invalid Supabase URL for audit persistence');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error('Audit persistence requires an HTTPS Supabase URL');
  }
  return { url: parsed.origin, key };
}

class RetryableAuditError extends Error {}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function retryDelay(attempt: number): number {
  const exponential = RETRY_BASE_DELAY_MS * 2 ** (attempt - 1);
  return exponential + Math.floor(Math.random() * RETRY_BASE_DELAY_MS);
}

function waitForRetry(delayMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

/**
 * Persist one bounded event using a stable event_id idempotency key.
 * PostgreSQL serializes writers and deduplicates retries transactionally.
 */
export async function persistSecurityAuditEvent(event: SecurityAuditEvent): Promise<boolean> {
  const config = getAuditRpcConfig();
  if (!config) {
    if (process.env.ACE_AUDIT_PERSISTENCE_REQUIRED === 'true') {
      throw new Error('Required security audit persistence is not configured');
    }
    return false;
  }

  let lastError: Error | undefined;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    timer.unref?.();
    try {
      const response = await fetchPinnedHttps(
        `${config.url}/rest/v1/rpc/append_security_audit_event`,
        {
          method: 'POST',
          headers: {
            apikey: config.key,
            Authorization: `Bearer ${config.key}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({ p_event: event }),
          signal: controller.signal,
        },
      );

      if (!response.ok) {
        const message = `Security audit persistence failed (HTTP ${response.status})`;
        if (!isRetryableStatus(response.status)) {
          throw new Error(message);
        }
        const error = new RetryableAuditError(message);
        if (attempt === MAX_ATTEMPTS) throw error;
        lastError = error;
      } else {
        const result: unknown = await response.json();
        if (
          !result ||
          typeof result !== 'object' ||
          (result as { persisted?: unknown }).persisted !== true ||
          typeof (result as { sequenceId?: unknown }).sequenceId !== 'number' &&
            typeof (result as { sequenceId?: unknown }).sequenceId !== 'string'
        ) {
          throw new Error('Security audit persistence returned an invalid acknowledgement');
        }
        return true;
      }
    } catch (error) {
      const normalized = error instanceof Error
        ? error
        : new Error('Unknown audit persistence error');
      if (
        !(normalized instanceof RetryableAuditError) &&
        !(error instanceof TypeError) &&
        !(error instanceof DOMException && error.name === 'AbortError')
      ) {
        throw normalized;
      }
      if (attempt === MAX_ATTEMPTS) throw normalized;
      lastError = normalized;
    } finally {
      clearTimeout(timer);
    }

    await waitForRetry(retryDelay(attempt));
  }

  throw lastError ?? new Error('Security audit persistence exhausted retries');
}

export async function verifyPersistedSecurityAuditChain(): Promise<{
  valid: boolean;
  checked: number;
  reason?: string;
  failedSequence?: number;
}> {
  const config = getAuditRpcConfig();
  if (!config) throw new Error('Supabase service-role configuration is required');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  timer.unref?.();
  try {
    const response = await fetchPinnedHttps(
      `${config.url}/rest/v1/rpc/verify_security_audit_chain`,
      {
        method: 'POST',
        headers: {
          apikey: config.key,
          Authorization: `Bearer ${config.key}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: '{}',
        signal: controller.signal,
      },
    );
    if (!response.ok) {
      throw new Error(`Security audit verification failed (HTTP ${response.status})`);
    }
    const result: unknown = await response.json();
    if (
      !result ||
      typeof result !== 'object' ||
      typeof (result as { valid?: unknown }).valid !== 'boolean' ||
      typeof (result as { checked?: unknown }).checked !== 'number'
    ) {
      throw new Error('Security audit verification returned an invalid response');
    }
    return result as { valid: boolean; checked: number; reason?: string; failedSequence?: number };
  } finally {
    clearTimeout(timer);
  }
}
