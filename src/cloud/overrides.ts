import type { IncomingHttpHeaders } from 'node:http';
import { type ConfigOverrides, updateRuntimeEnv } from '../config.js';

/**
 * 从 Request Headers 或 Body 提取动态覆盖的 Embedding / Reranker / Supabase 凭据
 */
export function extractRequestOverrides(
  headers: IncomingHttpHeaders,
  payload?: Record<string, unknown>,
): ConfigOverrides {
  const getHeader = (name: string): string | undefined => {
    const val = headers[name.toLowerCase()];
    return Array.isArray(val) ? val[0] : val;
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
 * 兼容旧调用方：同步写入运行时环境变量；HTTP/Serverless 请求建议优先使用 runWithConfigOverrides + extractRequestOverrides
 */
export function applyRequestOverrides(
  headers: IncomingHttpHeaders,
  payload?: Record<string, unknown>,
): void {
  const overrides = extractRequestOverrides(headers, payload);
  if (Object.keys(overrides).length > 0) {
    updateRuntimeEnv(overrides as Record<string, string>);
  }
}
