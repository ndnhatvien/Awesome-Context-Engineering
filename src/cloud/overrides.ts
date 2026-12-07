import type { IncomingHttpHeaders } from 'node:http';
import { isIP } from 'node:net';
import type { RequestConfigOverrides } from './requestConfig.js';

/**
 * Build per-request provider overrides without mutating process-wide environment state.
 * Values are consumed through runWithRequestConfig() by config getters.
 */
export function applyRequestOverrides(
  headers: IncomingHttpHeaders,
  payload?: Record<string, unknown>,
): RequestConfigOverrides {
  const getHeader = (name: string): string | undefined => {
    const value = headers[name.toLowerCase()];
    return Array.isArray(value) ? value[0] : value;
  };

  const readString = (header: string, ...payloadKeys: string[]): string | undefined => {
    const candidate =
      getHeader(header) ??
      payloadKeys.map((key) => payload?.[key]).find((value) => value !== undefined);
    if (candidate === undefined) return undefined;
    const normalizedCandidate =
      header === 'x-embeddings-dimensions' &&
      typeof candidate === 'number' &&
      Number.isInteger(candidate)
        ? String(candidate)
        : candidate;
    if (
      typeof normalizedCandidate !== 'string' ||
      normalizedCandidate.length > 4096 ||
      /[\r\n\0]/.test(normalizedCandidate)
    ) {
      throw new Error(`Invalid request configuration: ${header}`);
    }
    const value = normalizedCandidate.trim();
    return value || undefined;
  };

  const readUrl = (header: string, ...payloadKeys: string[]): string | undefined => {
    const value = readString(header, ...payloadKeys);
    if (!value) return undefined;
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      throw new Error(`Invalid request URL: ${header}`);
    }
    const hostname = parsed.hostname.toLowerCase().replace(/^\\[|\\]$/g, '');
    const blockedHost =
      isIP(hostname) !== 0 ||
      hostname === 'localhost' ||
      hostname.endsWith('.localhost') ||
      hostname.endsWith('.local') ||
      hostname === 'metadata.google.internal' ||
      hostname === 'metadata';
    if (
      !['http:', 'https:'].includes(parsed.protocol) ||
      parsed.username ||
      parsed.password ||
      blockedHost
    ) {
      throw new Error(`Invalid request URL: ${header}`);
    }
    return value;
  };

  const overrides: Record<string, string> = {};
  const values: Array<[string, string | undefined]> = [
    [
      'EMBEDDINGS_API_KEYS',
      readString('x-embeddings-api-key', 'embeddings_api_key', 'embeddings_api_keys'),
    ],
    [
      'EMBEDDINGS_API_KEY',
      readString('x-embeddings-api-key', 'embeddings_api_key', 'embeddings_api_keys'),
    ],
    ['EMBEDDINGS_BASE_URL', readUrl('x-embeddings-base-url', 'embeddings_base_url')],
    ['EMBEDDINGS_MODEL', readString('x-embeddings-model', 'embeddings_model')],
    ['EMBEDDINGS_DIMENSIONS', readString('x-embeddings-dimensions', 'embeddings_dimensions')],
    ['RERANK_API_KEYS', readString('x-rerank-api-key', 'rerank_api_key', 'rerank_api_keys')],
    ['RERANK_API_KEY', readString('x-rerank-api-key', 'rerank_api_key', 'rerank_api_keys')],
    ['RERANK_BASE_URL', readUrl('x-rerank-base-url', 'rerank_base_url')],
    ['RERANK_MODEL', readString('x-rerank-model', 'rerank_model')],
    ['SUPABASE_URL', readUrl('x-supabase-url', 'supabase_url')],
    [
      'SUPABASE_SERVICE_ROLE_KEY',
      readString('x-supabase-service-role-key', 'supabase_service_role_key', 'supabase_key') ??
        readString('x-supabase-key'),
    ],
  ];

  for (const [key, value] of values) {
    if (value !== undefined) overrides[key] = value;
  }

  return Object.freeze(overrides);
}
