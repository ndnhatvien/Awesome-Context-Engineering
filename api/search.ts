import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import '../src/config.js';
import {
  consumeQueryCreditIfRequired,
  detectByokRequest,
  ensureProjectSlotAndResolveStorageId,
  QuotaExceededError,
  resolveBearerIdentityAsync,
} from '../src/account/quotaGuard.js';
import { runWithAccountContext } from '../src/account/requestContext.js';
import { getAccountStore } from '../src/account/storage.js';
import { applyRequestOverrides } from '../src/cloud/overrides.js';
import { type RequestConfigOverrides, runWithRequestConfig } from '../src/cloud/requestConfig.js';
import { isSupabaseMode } from '../src/config.js';
import { handleCodebaseRetrieval } from '../src/mcp/tools/codebaseRetrieval.js';
import { writeSecurityAuditEvent } from '../src/security/auditLog.js';
import { applyApiSecurityHeaders } from '../src/security/httpSecurity.js';
import { checkRateLimit } from '../src/security/rateLimit.js';
import { parseBoundedJsonBody, RequestBodyError } from '../src/security/requestBody.js';
import { logger } from '../src/utils/logger.js';

/**
 * Vercel Serverless Function Handler for REST Semantic Search
 */
export default async function handler(
  req: IncomingMessage & { body?: unknown },
  res: ServerResponse,
): Promise<void> {
  if (
    !applyApiSecurityHeaders(req, res, {
      methods: 'GET, POST, OPTIONS',
      headers:
        'Content-Type, Authorization, apikey, x-embeddings-api-key, x-embeddings-base-url, x-embeddings-model, x-embeddings-dimensions, x-rerank-api-key, x-rerank-base-url, x-rerank-model, x-supabase-url, x-supabase-key, x-supabase-service-role-key',
    })
  )
    return;

  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }

  if (req.method !== 'POST') {
    res.statusCode = 405;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: 'Method Not Allowed, use POST' }));
    return;
  }

  const store = getAccountStore();
  const auth = await resolveBearerIdentityAsync(req.headers.authorization, store);
  if (!auth) {
    await writeSecurityAuditEvent({
      surface: 'search_api',
      action: 'authentication',
      outcome: 'denied',
      reason: 'missing_or_invalid_credential',
    });
    res.statusCode = 401;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    res.end(JSON.stringify({ error: 'UNAUTHORIZED', message: 'Valid Bearer token required' }));
    return;
  }

  const rate = await checkRateLimit(auth.userId, 'search');
  if (!rate.allowed) {
    await writeSecurityAuditEvent({
      surface: 'search_api',
      action: 'rate_limit',
      outcome: rate.unavailable ? 'unavailable' : 'throttled',
      reason: rate.unavailable ? 'rate_limiter_unavailable' : 'rate_limit_exceeded',
      actorId: auth.userId,
    });
    res.statusCode = rate.unavailable ? 503 : 429;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    if (!rate.unavailable) res.setHeader('Retry-After', String(rate.retryAfterSeconds));
    res.end(
      JSON.stringify({
        error: rate.unavailable ? 'RATE_LIMITER_UNAVAILABLE' : 'RATE_LIMIT_EXCEEDED',
        message: rate.unavailable
          ? 'Request protection is temporarily unavailable'
          : 'Too many requests',
        ...(rate.unavailable ? {} : { retryAfterSeconds: rate.retryAfterSeconds }),
      }),
    );
    return;
  }

  try {
    let payload: Record<string, unknown>;
    try {
      payload = await parseBoundedJsonBody(req);
    } catch (error) {
      const bodyError =
        error instanceof RequestBodyError ? error : new RequestBodyError('INVALID_BODY');
      res.statusCode = bodyError.statusCode;
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'no-store');
      res.end(
        JSON.stringify({
          error: bodyError.code,
          message:
            bodyError.code === 'PAYLOAD_TOO_LARGE'
              ? 'Request body exceeds the 1 MiB limit'
              : 'A valid JSON object is required',
        }),
      );
      return;
    }

    const queryFields = ['information_request', 'query', 'q', 'message'] as const;
    for (const field of queryFields) {
      if (payload[field] !== undefined && typeof payload[field] !== 'string') {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');
        res.end(JSON.stringify({ error: 'INVALID_QUERY' }));
        return;
      }
    }
    const query =
      queryFields
        .map((field) => payload[field] as string | undefined)
        .find((value) => Boolean(value?.trim())) ?? '';
    if (!query || query.length > 16_000) {
      res.statusCode = 400;
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'no-store');
      res.end(JSON.stringify({ error: query ? 'QUERY_TOO_LONG' : 'MISSING_QUERY' }));
      return;
    }

    const repoFields = ['repo_path', 'project_id', 'workspace_root', 'workspacePath'] as const;
    for (const field of repoFields) {
      if (
        payload[field] !== undefined &&
        (typeof payload[field] !== 'string' || payload[field].length > 4096)
      ) {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');
        res.end(JSON.stringify({ error: 'INVALID_REPOSITORY_REFERENCE' }));
        return;
      }
    }
    const repoPath =
      repoFields
        .map((field) => payload[field] as string | undefined)
        .find((value) => Boolean(value?.trim())) ?? (isSupabaseMode() ? 'default' : process.cwd());

    if (
      payload.technical_terms !== undefined &&
      (!Array.isArray(payload.technical_terms) ||
        payload.technical_terms.length > 100 ||
        payload.technical_terms.some((term) => typeof term !== 'string' || term.length > 256))
    ) {
      res.statusCode = 400;
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'no-store');
      res.end(JSON.stringify({ error: 'INVALID_TECHNICAL_TERMS' }));
      return;
    }
    const technicalTerms = payload.technical_terms as string[] | undefined;

    if (
      payload.response_mode !== undefined &&
      !new Set(['overview', 'raw', 'skeleton']).has(payload.response_mode as string)
    ) {
      res.statusCode = 400;
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'no-store');
      res.end(JSON.stringify({ error: 'INVALID_RESPONSE_MODE' }));
      return;
    }
    if (
      payload.cost_aware_ranking !== undefined &&
      typeof payload.cost_aware_ranking !== 'boolean'
    ) {
      res.statusCode = 400;
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'no-store');
      res.end(JSON.stringify({ error: 'INVALID_COST_AWARE_RANKING' }));
      return;
    }

    let requestOverrides: RequestConfigOverrides;
    try {
      requestOverrides = await applyRequestOverrides(req.headers, payload);
    } catch {
      await writeSecurityAuditEvent({
        surface: 'search_api',
        action: 'request_validation',
        outcome: 'denied',
        reason: 'invalid_provider_url',
        actorId: auth.userId,
      });
      res.statusCode = 400;
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'no-store');
      res.end(JSON.stringify({ error: 'INVALID_PROVIDER_CONFIGURATION' }));
      return;
    }

    const isByok = detectByokRequest(req.headers, payload);
    let resolvedStorageProjectId: string | undefined;
    if (!auth.isBootstrap && auth.account) {
      try {
        const cloudMode = isSupabaseMode() && !path.isAbsolute(repoPath);
        resolvedStorageProjectId = await ensureProjectSlotAndResolveStorageId(store, {
          accountId: auth.account.id,
          projectSlug: repoPath.trim(),
          displayName: repoPath.trim(),
          cloudNamespace: cloudMode,
        });
        await consumeQueryCreditIfRequired(store, auth.account.id, { isByok });
      } catch (quotaErr) {
        if (quotaErr instanceof QuotaExceededError) {
          res.statusCode = quotaErr.statusCode;
          res.setHeader('Content-Type', 'application/json');
          res.setHeader('Cache-Control', 'no-store');
          res.end(
            JSON.stringify({
              error: quotaErr.code,
              message: quotaErr.message,
              ...(quotaErr.details ?? {}),
            }),
          );
          return;
        }
        throw quotaErr;
      }
    }

    const url = (req.url || '').split('?')[0];
    const isRawMode = url.includes('/codebase-retrieval-raw') || payload.response_mode === 'raw';
    const responseMode = isRawMode
      ? 'raw'
      : (payload.response_mode as 'overview' | 'raw' | 'skeleton' | undefined) || 'overview';

    const result = await runWithRequestConfig(requestOverrides, () =>
      runWithAccountContext(
        {
          accountId: auth.userId,
          tokenId: auth.tokenId,
          role: auth.account?.role ?? 'user',
          isByok,
          isBootstrap: auth.isBootstrap,
          quotaPrechecked: true,
          resolvedStorageProjectId,
        },
        () =>
          handleCodebaseRetrieval({
            repo_path: repoPath,
            information_request: query,
            technical_terms: technicalTerms,
            cost_aware_ranking: Boolean(payload.cost_aware_ranking ?? true),
            response_mode: responseMode,
          }),
      ),
    );

    const text = result.content?.[0]?.text || '';
    res.statusCode = result.isError ? 500 : 200;
    res.setHeader('Content-Type', 'application/json');
    res.end(
      JSON.stringify({
        ...result,
        status: result.isError ? 'error' : 'ok',
        formatted_retrieval: text,
        formattedRetrieval: text,
        result: text,
      }),
    );
  } catch (err) {
    await writeSecurityAuditEvent({
      surface: 'search_api',
      action: 'request_validation',
      outcome: 'failure',
      reason: 'internal_error',
      actorId: auth.userId,
    });
    const error = err as Error;
    logger.error({ error: error.message }, 'API Search Error');
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: 'INTERNAL_SERVER_ERROR' }));
  }
}
