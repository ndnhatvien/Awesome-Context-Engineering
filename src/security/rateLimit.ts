import { createHash } from 'node:crypto';
import { fetchPinnedHttps } from './pinnedFetch.js';

export type RateLimitPolicy = {
  name: 'search' | 'mcp' | 'tokens';
  limit: number;
  windowSeconds: number;
};

export type RateLimitDecision =
  | { allowed: true; remaining: number; resetAt: number }
  | { allowed: false; retryAfterSeconds: number; resetAt: number; unavailable?: false }
  | { allowed: false; unavailable: true; retryAfterSeconds?: never; resetAt?: never };

const POLICIES: Record<RateLimitPolicy['name'], RateLimitPolicy> = {
  search: { name: 'search', limit: 30, windowSeconds: 60 },
  mcp: { name: 'mcp', limit: 60, windowSeconds: 60 },
  tokens: { name: 'tokens', limit: 10, windowSeconds: 60 },
};

const FIXED_WINDOW_SCRIPT = [
  'local count = redis.call("INCR", KEYS[1])',
  'if count == 1 then redis.call("EXPIRE", KEYS[1], ARGV[1]) end',
  'local ttl = redis.call("TTL", KEYS[1])',
  'return {count, ttl}',
].join('\n');

function getRedisConfig(): { url: string; token: string } | null {
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
  if (!url || !token) return null;

  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
    return { url: parsed.toString().replace(/\/$/, ''), token };
  } catch {
    return null;
  }
}

function opaqueKey(identity: string): string {
  return createHash('sha256').update(identity).digest('hex');
}

/**
 * Distributed fixed-window limiter backed by Upstash Redis REST.
 * Redis executes INCR + initial EXPIRE in one Lua script, so concurrent
 * serverless instances share an atomic counter. Missing/broken storage fails closed.
 */
export async function checkRateLimit(
  identity: string,
  policyName: RateLimitPolicy['name'],
  now = Date.now(),
): Promise<RateLimitDecision> {
  const config = getRedisConfig();
  if (!config || !identity.trim()) return { allowed: false, unavailable: true };

  const policy = POLICIES[policyName];
  const windowId = Math.floor(now / (policy.windowSeconds * 1000));
  const key = `ace:rl:v1:${policy.name}:${opaqueKey(identity)}:${windowId}`;
  const endpoint = `${config.url}/eval/${encodeURIComponent(FIXED_WINDOW_SCRIPT)}/1/${encodeURIComponent(key)}/${policy.windowSeconds}`;

  try {
    const response = await fetchPinnedHttps(endpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.token}` },
      signal: AbortSignal.timeout(2500),
      cache: 'no-store',
    });
    if (!response.ok) return { allowed: false, unavailable: true };

    const payload = (await response.json()) as {
      result?: unknown;
      error?: unknown;
    };
    if (payload.error || !Array.isArray(payload.result)) {
      return { allowed: false, unavailable: true };
    }

    const count = Number(payload.result[0]);
    const ttl = Number(payload.result[1]);
    if (!Number.isSafeInteger(count) || count < 1 || !Number.isFinite(ttl) || ttl < 0) {
      return { allowed: false, unavailable: true };
    }

    const resetAt = now + ttl * 1000;
    if (count > policy.limit) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, ttl),
        resetAt,
      };
    }
    return { allowed: true, remaining: policy.limit - count, resetAt };
  } catch {
    return { allowed: false, unavailable: true };
  }
}

export function getRateLimitPolicy(name: RateLimitPolicy['name']): RateLimitPolicy {
  return { ...POLICIES[name] };
}
