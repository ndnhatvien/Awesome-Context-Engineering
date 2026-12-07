import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Request } from 'express';
import '../src/config.js';
import { verifyRequestAuth } from '../src/mcp/sseAuth.js';
import { writeSecurityAuditEvent } from '../src/security/auditLog.js';
import { checkRateLimit } from '../src/security/rateLimit.js';

interface CreateTokenBody {
  userId?: unknown;
  description?: unknown;
  expiresInDays?: unknown;
}

const MAX_BODY_BYTES = 16 * 1024;
const MAX_TOKEN_LIFETIME_DAYS = 365;

async function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '';
    let size = 0;
    let exceeded = false;
    req.on('data', (chunk: Buffer | string) => {
      size += Buffer.byteLength(chunk);
      if (size > MAX_BODY_BYTES) {
        if (!exceeded) reject(new Error('PAYLOAD_TOO_LARGE'));
        exceeded = true;
        return;
      }
      if (!exceeded) body += chunk.toString();
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

function getAuthenticatedUser(req: IncomingMessage): { userId: string; tokenId: string } | null {
  const authorization = req.headers.authorization;
  if (!authorization || !/^Bearer\s+\S+$/i.test(authorization)) return null;

  // Deliberately require the Authorization header; query-string tokens leak through
  // browser history, reverse-proxy logs, and analytics.
  return verifyRequestAuth(req as unknown as Request);
}

async function parseBody(req: IncomingMessage & { body?: unknown }): Promise<CreateTokenBody> {
  if (req.body !== undefined) {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      throw new Error('INVALID_BODY');
    }
    return req.body as CreateTokenBody;
  }

  const raw = await readBody(req);
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('INVALID_BODY');
    }
    return parsed as CreateTokenBody;
  } catch {
    throw new Error('INVALID_JSON');
  }
}

export default async function handler(
  req: IncomingMessage & { body?: unknown },
  res: ServerResponse,
): Promise<void> {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }

  if (!['GET', 'POST', 'DELETE'].includes(req.method || '')) {
    sendJson(res, 405, { error: 'METHOD_NOT_ALLOWED' });
    return;
  }

  const auth = getAuthenticatedUser(req);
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
      const code = (error as Error).message;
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
    } catch {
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
      const { revokeToken } = await import('../src/auth/tokenManager.js');
      const success = revokeToken(requestedTokenId, auth.userId);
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
