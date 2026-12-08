import type { IncomingMessage, ServerResponse } from 'node:http';
import '../src/config.js';
import {
  issueAccountApiToken,
  QuotaExceededError,
  resolveBearerIdentityAsync,
} from '../src/account/quotaGuard.js';
import { getAccountStore } from '../src/account/storage.js';
import { writeSecurityAuditEvent } from '../src/security/auditLog.js';
import { applyApiSecurityHeaders } from '../src/security/httpSecurity.js';
import { checkRateLimit } from '../src/security/rateLimit.js';
import { parseBoundedJsonBody, RequestBodyError } from '../src/security/requestBody.js';

interface CreateTokenBody {
  userId?: unknown;
  description?: unknown;
  expiresInDays?: unknown;
}

const MAX_BODY_BYTES = 16 * 1024;
const MAX_TOKEN_LIFETIME_DAYS = 365;

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

async function parseBody(req: IncomingMessage & { body?: unknown }): Promise<CreateTokenBody> {
  const body = await parseBoundedJsonBody(req, MAX_BODY_BYTES);
  return body as CreateTokenBody;
}

export default async function handler(
  req: IncomingMessage & { body?: unknown },
  res: ServerResponse,
): Promise<void> {
  if (
    !applyApiSecurityHeaders(req, res, {
      methods: 'GET, POST, DELETE, OPTIONS',
      headers: 'Content-Type, Authorization',
    })
  )
    return;

  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }

  if (!['GET', 'POST', 'DELETE'].includes(req.method || '')) {
    sendJson(res, 405, { error: 'METHOD_NOT_ALLOWED' });
    return;
  }

  const store = getAccountStore();
  const auth = await resolveBearerIdentityAsync(req.headers.authorization, store);
  if (!auth) {
    await writeSecurityAuditEvent({
      surface: 'token_api',
      action: 'authentication',
      outcome: 'denied',
      reason: 'missing_or_invalid_credential',
    });
    sendJson(res, 401, { error: 'UNAUTHORIZED', message: 'Bearer token required' });
    return;
  }

  await writeSecurityAuditEvent({
    surface: 'token_api',
    action: 'authentication',
    outcome: 'success',
    reason: 'authentication_succeeded',
    actorId: auth.userId,
  });
  const rate = await checkRateLimit(auth.userId, 'tokens');
  if (!rate.allowed) {
    await writeSecurityAuditEvent({
      surface: 'token_api',
      action: 'rate_limit',
      outcome: rate.unavailable ? 'unavailable' : 'throttled',
      reason: rate.unavailable ? 'rate_limiter_unavailable' : 'rate_limit_exceeded',
      actorId: auth.userId,
    });
    if (!rate.unavailable) res.setHeader('Retry-After', String(rate.retryAfterSeconds));
    sendJson(res, rate.unavailable ? 503 : 429, {
      error: rate.unavailable ? 'RATE_LIMITER_UNAVAILABLE' : 'RATE_LIMIT_EXCEEDED',
      message: rate.unavailable
        ? 'Request protection is temporarily unavailable'
        : 'Too many requests',
      ...(rate.unavailable ? {} : { retryAfterSeconds: rate.retryAfterSeconds }),
    });
    return;
  }

  const url = new URL(req.url || '/', 'http://localhost');
  const pathParts = url.pathname.split('/').filter(Boolean);
  const tokenId =
    pathParts.length === 3 && pathParts[0] === 'api' && pathParts[1] === 'tokens'
      ? pathParts[2]
      : null;

  if (req.method === 'POST') {
    let body: CreateTokenBody;
    try {
      body = await parseBody(req);
    } catch (error) {
      const code = error instanceof RequestBodyError ? error.code : (error as Error).message;
      sendJson(res, code === 'PAYLOAD_TOO_LARGE' ? 413 : 400, {
        error: code === 'PAYLOAD_TOO_LARGE' ? code : 'INVALID_REQUEST_BODY',
      });
      return;
    }

    if (body.userId !== undefined && body.userId !== auth.userId) {
      await writeSecurityAuditEvent({
        surface: 'token_api',
        action: 'authorization',
        outcome: 'denied',
        reason: 'identity_mismatch',
        actorId: auth.userId,
      });
      sendJson(res, 403, {
        error: 'FORBIDDEN',
        message: 'Tokens can only be created for the authenticated user',
      });
      return;
    }

    const description = typeof body.description === 'string' ? body.description.trim() : undefined;
    if (description && description.length > 200) {
      sendJson(res, 400, { error: 'INVALID_DESCRIPTION' });
      return;
    }

    let expiresInDays: number | undefined;
    if (body.expiresInDays !== undefined) {
      expiresInDays = Number(body.expiresInDays);
      if (
        !Number.isInteger(expiresInDays) ||
        expiresInDays < 1 ||
        expiresInDays > MAX_TOKEN_LIFETIME_DAYS
      ) {
        sendJson(res, 400, {
          error: 'INVALID_EXPIRATION',
          message: `expiresInDays must be an integer from 1 to ${MAX_TOKEN_LIFETIME_DAYS}`,
        });
        return;
      }
    }

    try {
      if (!auth.isBootstrap && auth.account) {
        const issued = await issueAccountApiToken(store, {
          accountId: auth.account.id,
          description: description || undefined,
          expiresInDays,
        });
        await writeSecurityAuditEvent({
          surface: 'token_api',
          action: 'token_create',
          outcome: 'success',
          reason: 'authentication_succeeded',
          actorId: auth.userId,
        });
        sendJson(res, 201, {
          success: true,
          token: issued.token,
          tokenId: issued.id,
          tokenPrefix: issued.tokenPrefix,
          userId: auth.userId,
          description: description || undefined,
          createdAt: issued.createdAt,
          expiresAt: issued.expiresAt,
        });
        return;
      }

      const { createToken } = await import('../src/auth/tokenManager.js');
      const createdAt = Date.now();
      const created = createToken({
        userId: auth.userId,
        description: description || undefined,
        expiresInDays,
      });
      await writeSecurityAuditEvent({
        surface: 'token_api',
        action: 'token_create',
        outcome: 'success',
        reason: 'authentication_succeeded',
        actorId: auth.userId,
      });
      sendJson(res, 201, {
        success: true,
        token: created.token,
        tokenId: created.id,
        userId: auth.userId,
        description: description || undefined,
        createdAt,
        expiresAt: expiresInDays ? createdAt + expiresInDays * 24 * 60 * 60 * 1000 : null,
      });
    } catch (error) {
      if (error instanceof QuotaExceededError) {
        sendJson(res, error.statusCode, {
          error: error.code,
          message: error.message,
          ...(error.details ?? {}),
        });
        return;
      }
      sendJson(res, 500, { error: 'TOKEN_CREATION_FAILED' });
    }
    return;
  }

  if (req.method === 'GET') {
    if (url.searchParams.has('userId')) {
      const requestedUserId = url.searchParams.get('userId');
      if (requestedUserId !== auth.userId) {
        sendJson(res, 403, { error: 'FORBIDDEN' });
        return;
      }
    }
    try {
      if (!auth.isBootstrap && auth.account) {
        const accountTokens = await store.listApiTokens(auth.account.id);
        const tokens = accountTokens.map((t) => ({
          id: t.id,
          tokenPrefix: t.tokenPrefix,
          userId: t.accountId,
          description: t.description ?? undefined,
          createdAt: t.createdAt,
          expiresAt: t.expiresAt ?? undefined,
          lastUsedAt: t.lastUsedAt ?? undefined,
        }));
        await writeSecurityAuditEvent({
          surface: 'token_api',
          action: 'token_list',
          outcome: 'success',
          reason: 'token_listed',
          actorId: auth.userId,
        });
        sendJson(res, 200, { success: true, tokens });
        return;
      }

      const { listTokens } = await import('../src/auth/tokenManager.js');
      const tokens = listTokens(auth.userId);
      await writeSecurityAuditEvent({
        surface: 'token_api',
        action: 'token_list',
        outcome: 'success',
        reason: 'token_listed',
        actorId: auth.userId,
      });
      sendJson(res, 200, { success: true, tokens });
    } catch {
      sendJson(res, 500, { error: 'TOKEN_LIST_FAILED' });
    }
    return;
  }

  if (req.method === 'DELETE') {
    const requestedTokenId =
      tokenId || url.searchParams.get('tokenId') || url.searchParams.get('id');
    if (!requestedTokenId || !/^[a-f0-9]{32}$/i.test(requestedTokenId)) {
      sendJson(res, 400, { error: 'INVALID_TOKEN_ID' });
      return;
    }

    try {
      let success = false;
      if (!auth.isBootstrap && auth.account) {
        success = await store.revokeApiToken(requestedTokenId, auth.account.id);
      }
      if (!success) {
        const { revokeToken } = await import('../src/auth/tokenManager.js');
        success = revokeToken(requestedTokenId, auth.userId);
      }
      await writeSecurityAuditEvent({
        surface: 'token_api',
        action: 'token_revoke',
        outcome: success ? 'success' : 'denied',
        reason: success ? 'token_revoked' : 'token_not_found_or_not_owned',
        actorId: auth.userId,
      });
      // Return the same response for missing and foreign tokens to avoid ID probing.
      sendJson(res, 200, { success });
    } catch {
      sendJson(res, 500, { error: 'TOKEN_REVOCATION_FAILED' });
    }
    return;
  }

  sendJson(res, 405, { error: 'METHOD_NOT_ALLOWED' });
}
