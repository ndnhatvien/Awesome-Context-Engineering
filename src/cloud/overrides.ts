import type { IncomingHttpHeaders } from 'node:http';
import type { ConfigOverrides } from '../config.js';
import type { UrlSafetyOptions } from '../security/urlSafety.js';
import { validateOutboundProviderUrl } from '../security/urlSafety.js';
import type { RequestConfigOverrides } from './requestConfig.js';

/**
 * Synchronous helper for extracting raw header/body overrides for runWithConfigOverrides().
 */
export function extractRequestOverrides(
  headers: IncomingHttpHeaders,
  payload?: Record<string, unknown>,
): ConfigOverrides {
  const getHeader = (name: string): string | undefined => {
    const value = headers[name.toLowerCase()];
    return Array.isArray(value) ? value[0] : value;
  };

  const overrides: ConfigOverrides = {};

  const embKey =
    getHeader('x-embeddings-api-key') ||
    getHeader('x-embeddings-api-keys') ||
    (payload?.embeddings_api_key as string) ||
    (payload?.embeddings_api_keys as string);
  if (embKey) overrides.EMBEDDINGS_API_KEY = embKey;

  const embBase = getHeader('x-embeddings-base-url') || (payload?.embeddings_base_url as string);
  if (embBase) overrides.EMBEDDINGS_BASE_URL = embBase;

  const embModel = getHeader('x-embeddings-model') || (payload?.embeddings_model as string);
  if (embModel) overrides.EMBEDDINGS_MODEL = embModel;

  const embDim =
    getHeader('x-embeddings-dimensions') ||
    (payload?.embeddings_dimensions !== undefined
      ? String(payload.embeddings_dimensions)
      : undefined);
  if (embDim) overrides.EMBEDDINGS_DIMENSIONS = embDim;

  const rerankKey =
    getHeader('x-rerank-api-key') ||
    getHeader('x-rerank-api-keys') ||
    (payload?.rerank_api_key as string) ||
    (payload?.rerank_api_keys as string);
  if (rerankKey) overrides.RERANK_API_KEY = rerankKey;

  const rerankBase = getHeader('x-rerank-base-url') || (payload?.rerank_base_url as string);
  if (rerankBase) overrides.RERANK_BASE_URL = rerankBase;

  const rerankModel = getHeader('x-rerank-model') || (payload?.rerank_model as string);
  if (rerankModel) overrides.RERANK_MODEL = rerankModel;

  const supabaseUrl = getHeader('x-supabase-url') || (payload?.supabase_url as string);
  if (supabaseUrl) overrides.SUPABASE_URL = supabaseUrl;

  const supabaseKey =
    getHeader('x-supabase-service-role-key') ||
    getHeader('x-supabase-key') ||
    (payload?.supabase_service_role_key as string) ||
    (payload?.supabase_key as string);
  if (supabaseKey) overrides.SUPABASE_SERVICE_ROLE_KEY = supabaseKey;

  return overrides;
}

/**
 * Build per-request provider overrides without mutating process-wide environment state.
 * Values are consumed through runWithRequestConfig() by config getters.
 */
export async function applyRequestOverrides(
  headers: IncomingHttpHeaders,
  payload?: Record<string, unknown>,
  urlSafetyOptions?: UrlSafetyOptions,
): Promise<RequestConfigOverrides> {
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

  const readUrl = async (header: string, ...payloadKeys: string[]): Promise<string | undefined> => {
    const value = readString(header, ...payloadKeys);
    if (!value) return undefined;
    return validateOutboundProviderUrl(value, urlSafetyOptions);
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
    ['EMBEDDINGS_BASE_URL', await readUrl('x-embeddings-base-url', 'embeddings_base_url')],
    ['EMBEDDINGS_MODEL', readString('x-embeddings-model', 'embeddings_model')],
    ['EMBEDDINGS_DIMENSIONS', readString('x-embeddings-dimensions', 'embeddings_dimensions')],
    ['RERANK_API_KEYS', readString('x-rerank-api-key', 'rerank_api_key', 'rerank_api_keys')],
    ['RERANK_API_KEY', readString('x-rerank-api-key', 'rerank_api_key', 'rerank_api_keys')],
    ['RERANK_BASE_URL', await readUrl('x-rerank-base-url', 'rerank_base_url')],
    ['RERANK_MODEL', readString('x-rerank-model', 'rerank_model')],
    ['SUPABASE_URL', await readUrl('x-supabase-url', 'supabase_url')],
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
