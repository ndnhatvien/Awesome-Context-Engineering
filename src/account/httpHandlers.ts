/**
 * 框架无关的 /api/auth/* 与 /api/admin/* HTTP 处理器（同时挂载于 Vercel Serverless 与 Express）
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  generateSessionToken,
  getAdminAuthConfig,
  verifyAdminPassword,
  verifySessionToken,
} from '../auth/adminAuth.js';
import { SupabaseClient } from '../cloud/supabase/supabaseClient.js';
import {
  getAccountQuotaDefaults,
  getAdminBootstrapIdentities,
  getLinuxDoOAuthConfig,
  getPublicBaseUrl,
  getResendEmailConfig,
  getSessionSecret,
  getSupabaseConfig,
  isDev,
  isRateLimiterConfigured,
} from '../config.js';
import { writeSecurityAuditEvent } from '../security/auditLog.js';
import { applyApiSecurityHeaders } from '../security/httpSecurity.js';
import { checkRateLimit } from '../security/rateLimit.js';
import { parseBoundedJsonBody, RequestBodyError } from '../security/requestBody.js';
import {
  exportCdkBatch,
  generateCdkBatch,
  redeemCdkForAccount,
  registerAccountWithOptionalInvite,
} from './cdkService.js';
import { issueEmailVerificationOtp, verifyEmailOtpCode } from './emailVerification.js';
import {
  buildLinuxDoAuthorizationStart,
  completePendingLinuxDoRegistration,
  exchangeLinuxDoCodeAndFetchUser,
  type LinuxDoOAuthCookieState,
  processLinuxDoAuthenticatedProfile,
} from './linuxdoOAuth.js';
import {
  hashScryptPassword,
  signWebSessionToken,
  verifyScryptPassword,
  verifyShortLivedState,
  verifyWebSessionToken,
} from './password.js';
import {
  issueAccountApiToken,
  QuotaExceededError,
  resolveBearerIdentityAsync,
} from './quotaGuard.js';
import { type AccountStore, getAccountStore } from './storage.js';
import {
  type Account,
  type CdkCodeType,
  type PublicAccountProfile,
  toPublicAccountProfile,
} from './types.js';

const MAX_JSON_BYTES = 32 * 1024;
const USER_SESSION_COOKIE = 'ace_user_session';
const LINUXDO_STATE_COOKIE = 'ace_linuxdo_oauth';
const LINUXDO_PENDING_COOKIE = 'ace_pending_linuxdo';
const ADMIN_SESSION_COOKIE = 'ace_session';
const SESSION_MAX_AGE_SEC = 7 * 24 * 60 * 60;

// 当未配置外部 Upstash Redis 时提供实例级内存滑动窗口防爆破，确保零外部依赖即可安全登录与兑码
const localActionWindows = new Map<string, { count: number; resetAt: number }>();

async function enforceActionRateLimit(
  identity: string,
  bucket: 'login' | 'register' | 'cdk' | 'admin_login' | 'otp',
  limit: number,
  windowSec = 60,
): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
  if (isRateLimiterConfigured()) {
    const decision = await checkRateLimit(`${bucket}:${identity}`, 'tokens');
    if (!decision.allowed && !decision.unavailable) {
      return { allowed: false, retryAfterSeconds: decision.retryAfterSeconds };
    }
    if (decision.allowed) {
      return { allowed: true, retryAfterSeconds: 0 };
    }
  }

  const now = Date.now();
  if (localActionWindows.size > 4096) {
    for (const [k, v] of localActionWindows) {
      if (now >= v.resetAt) localActionWindows.delete(k);
    }
  }
  const key = `${bucket}:${identity}`;
  const entry = localActionWindows.get(key);
  if (!entry || now >= entry.resetAt) {
    localActionWindows.set(key, { count: 1, resetAt: now + windowSec * 1000 });
    return { allowed: true, retryAfterSeconds: 0 };
  }
  entry.count += 1;
  if (entry.count > limit) {
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
    };
  }
  return { allowed: true, retryAfterSeconds: 0 };
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

function sendRedirect(res: ServerResponse, location: string): void {
  res.statusCode = 302;
  res.setHeader('Location', location);
  res.setHeader('Cache-Control', 'no-store');
  res.end();
}

function parseCookies(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  const raw = req.headers.cookie;
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

function isHttpsRequest(req: IncomingMessage): boolean {
  const proto = req.headers['x-forwarded-proto'];
  if (typeof proto === 'string' && proto.split(',')[0].trim().toLowerCase() === 'https') {
    return true;
  }
  return (
    !isDev &&
    Boolean(
      req.headers.host &&
        !req.headers.host.startsWith('localhost') &&
        !req.headers.host.startsWith('127.0.0.1'),
    )
  );
}

function appendSetCookie(res: ServerResponse, cookieValue: string): void {
  const existing = (res as ServerResponse & { getHeader?: (name: string) => unknown }).getHeader?.(
    'Set-Cookie',
  );
  if (!existing) {
    res.setHeader('Set-Cookie', [cookieValue]);
  } else if (Array.isArray(existing)) {
    res.setHeader('Set-Cookie', [...existing.map(String), cookieValue]);
  } else {
    res.setHeader('Set-Cookie', [String(existing), cookieValue]);
  }
}

function buildCookieString(
  req: IncomingMessage,
  name: string,
  value: string,
  maxAgeSec: number,
): string {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSec}`,
  ];
  if (isHttpsRequest(req)) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

function getClientIp(req: IncomingMessage): string {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    return xff.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

function deriveRequestOrigin(req: IncomingMessage): string {
  const configured = getPublicBaseUrl();
  if (configured) return configured;
  const proto = isHttpsRequest(req) ? 'https' : 'http';
  const host = req.headers.host || 'localhost:3000';
  return `${proto}://${host}`;
}

/**
 * 防止基于 Cookie 的跨站请求伪造（CSRF）：所有状态变更方法强制要求 Content-Type: application/json
 */
function hasJsonContentType(req: IncomingMessage): boolean {
  const ct = req.headers['content-type'];
  if (typeof ct !== 'string') return false;
  return ct.toLowerCase().includes('application/json');
}

async function buildAccountProfile(
  store: AccountStore,
  account: Account,
): Promise<PublicAccountProfile> {
  const [usedProjects, usedApiTokens] = await Promise.all([
    store.countAccountProjects(account.id),
    store.countActiveApiTokens(account.id),
  ]);
  return toPublicAccountProfile(account, { usedProjects, usedApiTokens });
}

async function resolveAuthenticatedWebOrBearerAccount(
  req: IncomingMessage,
  store: AccountStore,
): Promise<{ account: Account; authMode: 'cookie' | 'bearer' } | null> {
  if (req.headers.authorization && /^Bearer\s+\S+$/i.test(req.headers.authorization)) {
    const resolved = await resolveBearerIdentityAsync(req.headers.authorization, store);
    if (resolved?.account && resolved.account.status === 'active') {
      return { account: resolved.account, authMode: 'bearer' };
    }
  }

  const cookies = parseCookies(req);
  const rawSession = cookies[USER_SESSION_COOKIE];
  if (!rawSession) return null;
  const claims = verifyWebSessionToken(rawSession, getSessionSecret());
  if (!claims) return null;

  const account = await store.getAccountById(claims.accountId);
  if (!account || account.status !== 'active') return null;
  if (account.sessionVersion !== claims.sessionVersion) return null;
  return { account, authMode: 'cookie' };
}

async function resolveAdminAuthorization(
  req: IncomingMessage,
  store: AccountStore,
): Promise<{ authorized: boolean; actorId: string; viaCookie: boolean }> {
  // 1. Basic Auth admin:<ACE_ADMIN_PASSWORD>
  const authHeader = req.headers.authorization;
  const adminCfg = getAdminAuthConfig();
  if (authHeader?.startsWith('Basic ') && adminCfg.password) {
    try {
      const decoded = Buffer.from(authHeader.slice(6), 'base64').toString('utf8');
      const sep = decoded.indexOf(':');
      if (sep > 0) {
        const user = decoded.slice(0, sep);
        const pw = decoded.slice(sep + 1);
        if (user === 'admin' && verifyAdminPassword(pw, adminCfg.password)) {
          return { authorized: true, actorId: 'admin_basic', viaCookie: false };
        }
      }
    } catch {
      // ignore malformed basic header
    }
  }

  // 2. Bearer token of role === 'admin' account
  if (authHeader && /^Bearer\s+\S+$/i.test(authHeader)) {
    const resolved = await resolveBearerIdentityAsync(authHeader, store);
    if (
      resolved?.account &&
      resolved.account.role === 'admin' &&
      resolved.account.status === 'active'
    ) {
      return { authorized: true, actorId: resolved.account.id, viaCookie: false };
    }
  }

  // 3. Admin password session cookie (ace_session)
  const cookies = parseCookies(req);
  const adminCookie = cookies[ADMIN_SESSION_COOKIE];
  if (adminCookie && adminCfg.password && verifySessionToken(adminCookie, adminCfg.password)) {
    return { authorized: true, actorId: 'admin_session', viaCookie: true };
  }

  // 4. Web user session cookie of role === 'admin' account
  const userSession = cookies[USER_SESSION_COOKIE];
  if (userSession) {
    const claims = verifyWebSessionToken(userSession, getSessionSecret());
    if (claims) {
      const acct = await store.getAccountById(claims.accountId);
      if (
        acct &&
        acct.status === 'active' &&
        acct.role === 'admin' &&
        acct.sessionVersion === claims.sessionVersion
      ) {
        return { authorized: true, actorId: acct.id, viaCookie: true };
      }
    }
  }

  return { authorized: false, actorId: 'anonymous', viaCookie: false };
}

function isValidEmailFormat(email: string): boolean {
  if (!email || email.length > 254) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

async function maybeEnsureBootstrapAdminRole(
  store: AccountStore,
  account: Account,
): Promise<Account> {
  if (account.role === 'admin') return account;
  const bootstrap = getAdminBootstrapIdentities();
  const emailMatch = account.email ? bootstrap.emails.includes(account.email.toLowerCase()) : false;
  const ldMatch = account.linuxdoUsername
    ? bootstrap.linuxdoUsernames.includes(account.linuxdoUsername.toLowerCase())
    : false;
  if (!emailMatch && !ldMatch) return account;
  return (await store.updateAccount(account.id, { role: 'admin' })) ?? account;
}

type StorageDiagKind =
  | 'ok'
  | 'schema_missing'
  | 'supabase_auth_error'
  | 'supabase_unreachable'
  | 'storage_error';

function classifyAccountStorageError(err: unknown): StorageDiagKind {
  const msg = err instanceof Error ? err.message : String(err);
  if (
    /PGRST205|PGRST204|42P01|Could not find the table|schema cache|relation\s+"?ace_|failed \(404\)/i.test(
      msg,
    )
  ) {
    return 'schema_missing';
  }
  if (
    /failed \(401\)|failed \(403\)|42501|permission denied|Invalid API key|JWT|row-level security/i.test(
      msg,
    )
  ) {
    return 'supabase_auth_error';
  }
  if (
    /ENOTFOUND|ECONNREFUSED|ETIMEDOUT|fetch failed|AbortError|network|failed \(5\d\d\)/i.test(msg)
  ) {
    return 'supabase_unreachable';
  }
  return 'storage_error';
}

function isMissingAccountSchemaError(err: unknown): boolean {
  const kind = classifyAccountStorageError(err);
  return (
    kind === 'schema_missing' || kind === 'supabase_auth_error' || kind === 'supabase_unreachable'
  );
}

function handleUnexpectedAccountHttpError(res: ServerResponse, err: unknown): void {
  if (res.writableEnded) return;
  const kind = classifyAccountStorageError(err);
  if (kind === 'schema_missing') {
    sendJson(res, 503, {
      error: 'ACCOUNT_SCHEMA_NOT_INITIALIZED',
      message:
        'Supabase account tables are not initialized yet. Run supabase/migrations/20261210_account_auth_cdk_quotas.sql in your Supabase SQL Editor.',
    });
    return;
  }
  if (kind === 'supabase_auth_error') {
    sendJson(res, 503, {
      error: 'SUPABASE_AUTH_ERROR',
      message:
        'Supabase rejected the request (401/403). Verify SUPABASE_SERVICE_ROLE_KEY in your environment variables and ensure supabase/migrations/20261210_account_auth_cdk_quotas.sql has been executed.',
    });
    return;
  }
  if (kind === 'supabase_unreachable') {
    sendJson(res, 503, {
      error: 'SUPABASE_UNREACHABLE',
      message:
        'Cannot reach SUPABASE_URL (project may be paused or URL invalid). Check SUPABASE_URL in your environment variables.',
    });
    return;
  }
  sendJson(res, 500, {
    error: 'INTERNAL_SERVER_ERROR',
    message: 'An unexpected error occurred while processing the request.',
  });
}

/**
 * 处理 /api/auth/* 用户注册、邮箱登录、Linux.do OAuth2、CDK 兑换、项目槽位与个人 Key 管理
 */
export async function handleAuthHttpRequest(
  req: IncomingMessage & { body?: unknown },
  res: ServerResponse,
): Promise<void> {
  try {
    await handleAuthHttpRequestInner(req, res);
  } catch (err) {
    handleUnexpectedAccountHttpError(res, err);
  }
}

async function handleAuthHttpRequestInner(
  req: IncomingMessage & { body?: unknown },
  res: ServerResponse,
): Promise<void> {
  if (
    !applyApiSecurityHeaders(req, res, {
      methods: 'GET, POST, DELETE, OPTIONS',
      headers: 'Content-Type, Authorization',
    })
  ) {
    return;
  }

  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }

  const method = (req.method || 'GET').toUpperCase();
  const rawUrl =
    (req as IncomingMessage & { originalUrl?: string }).originalUrl || req.url || '/api/auth';
  const url = new URL(rawUrl, 'http://localhost');
  const subPath = url.pathname.replace(/^\/api\/auth\/?/, '').replace(/\/+$/, '');
  const store = getAccountStore();
  const sessionSecret = getSessionSecret();

  // GET /api/auth/providers
  if (method === 'GET' && (subPath === 'providers' || subPath === '')) {
    const defaults = getAccountQuotaDefaults();
    let schemaReady = true;
    let storageStatus: StorageDiagKind = 'ok';
    let settings = {
      registrationEnabled: true,
      inviteRequired: false,
      emailVerificationRequired: false,
      defaultMaxProjects: defaults.maxProjects,
      defaultMaxApiTokens: defaults.maxApiTokens,
      defaultQueryCredits: defaults.queryCredits,
    };
    try {
      settings = await store.getSystemSettings();
    } catch (err) {
      schemaReady = false;
      storageStatus = classifyAccountStorageError(err);
    }
    const ldCfg = getLinuxDoOAuthConfig();
    sendJson(res, 200, {
      schemaReady,
      storageStatus,
      registrationEnabled: settings.registrationEnabled,
      inviteRequired: settings.inviteRequired,
      emailVerificationRequired: settings.emailVerificationRequired,
      linuxdoEnabled: Boolean(ldCfg),
      linuxdoEndpoints: {
        authorizeUrl: ldCfg?.authorizeUrl ?? 'https://connect.linux.do/oauth2/authorize',
        tokenUrl: ldCfg?.tokenUrl ?? 'https://connect.linux.do/oauth2/token',
        userInfoUrl: ldCfg?.userInfoUrl ?? 'https://connect.linux.do/api/user',
        oidcDiscoveryUrl:
          ldCfg?.oidcDiscoveryUrl ?? 'https://connect.linux.do/.well-known/openid-configuration',
        callbackUrl: ldCfg?.redirectUri ?? `${deriveRequestOrigin(req)}/api/auth/linuxdo/callback`,
      },
      emailOtpDeliveryConfigured: Boolean(getResendEmailConfig()),
      defaults: {
        maxProjects: settings.defaultMaxProjects ?? defaults.maxProjects,
        maxApiTokens: settings.defaultMaxApiTokens ?? defaults.maxApiTokens,
        queryCredits: settings.defaultQueryCredits ?? defaults.queryCredits,
      },
    });
    return;
  }

  // GET /api/auth/linuxdo/start
  if (method === 'GET' && subPath === 'linuxdo/start') {
    const linuxdoCfg = getLinuxDoOAuthConfig();
    if (!linuxdoCfg) {
      sendJson(res, 503, {
        error: 'LINUXDO_OAUTH_NOT_CONFIGURED',
        message: 'LINUXDO_CLIENT_ID and LINUXDO_CLIENT_SECRET are not configured on this server.',
      });
      return;
    }

    const mode = url.searchParams.get('mode') || 'login';
    const inviteCode = url.searchParams.get('invite_code')?.trim() || undefined;
    let bindAccountId: string | undefined;
    if (mode === 'bind') {
      const current = await resolveAuthenticatedWebOrBearerAccount(req, store);
      if (!current) {
        sendRedirect(res, '/?auth_error=login_required_to_bind');
        return;
      }
      bindAccountId = current.account.id;
    }

    const redirectUri =
      linuxdoCfg.redirectUri || `${deriveRequestOrigin(req)}/api/auth/linuxdo/callback`;
    const started = buildLinuxDoAuthorizationStart({
      config: linuxdoCfg,
      redirectUri,
      sessionSecret,
      inviteCode,
      bindAccountId,
    });

    appendSetCookie(
      res,
      buildCookieString(req, LINUXDO_STATE_COOKIE, started.stateCookieValue, 600),
    );
    sendRedirect(res, started.authorizationUrl);
    return;
  }

  // GET /api/auth/linuxdo/callback
  if (method === 'GET' && subPath === 'linuxdo/callback') {
    const linuxdoCfg = getLinuxDoOAuthConfig();
    if (!linuxdoCfg) {
      sendRedirect(res, '/?auth_error=linuxdo_not_configured');
      return;
    }

    const code = url.searchParams.get('code')?.trim() || '';
    const state = url.searchParams.get('state')?.trim() || '';
    const cookies = parseCookies(req);
    const rawStateCookie = cookies[LINUXDO_STATE_COOKIE];
    appendSetCookie(res, buildCookieString(req, LINUXDO_STATE_COOKIE, '', 0));

    if (!code || !state || !rawStateCookie) {
      sendRedirect(res, '/?auth_error=invalid_oauth_state');
      return;
    }

    const savedState = verifyShortLivedState<LinuxDoOAuthCookieState>(
      rawStateCookie,
      sessionSecret,
    );
    if (!savedState || savedState.nonce !== state) {
      sendRedirect(res, '/?auth_error=oauth_state_mismatch');
      return;
    }

    try {
      const profile = await exchangeLinuxDoCodeAndFetchUser({
        config: linuxdoCfg,
        code,
        redirectUri: savedState.redirectUri,
        codeVerifier: savedState.codeVerifier,
      });

      const outcome = await processLinuxDoAuthenticatedProfile({
        store,
        profile,
        sessionSecret,
        inviteCode: savedState.inviteCode,
        bindAccountId: savedState.bindAccountId,
      });

      if (outcome.kind === 'pending_invite') {
        appendSetCookie(
          res,
          buildCookieString(req, LINUXDO_PENDING_COOKIE, outcome.pendingToken, 600),
        );
        sendRedirect(
          res,
          `/?auth=need_invite&linuxdo_user=${encodeURIComponent(outcome.profile.username)}`,
        );
        return;
      }

      const finalAccount = await maybeEnsureBootstrapAdminRole(store, outcome.account);
      const sessionToken = signWebSessionToken(
        {
          accountId: finalAccount.id,
          sessionVersion: finalAccount.sessionVersion,
          expiresAt: Date.now() + SESSION_MAX_AGE_SEC * 1000,
        },
        sessionSecret,
      );
      appendSetCookie(
        res,
        buildCookieString(req, USER_SESSION_COOKIE, sessionToken, SESSION_MAX_AGE_SEC),
      );
      await writeSecurityAuditEvent({
        surface: 'auth_api',
        action: 'authentication',
        outcome: 'success',
        reason: 'authentication_succeeded',
        actorId: finalAccount.id,
      });
      sendRedirect(res, '/?auth=success');
      return;
    } catch (err) {
      const codeMsg = (err as Error).message || 'oauth_failed';
      sendRedirect(res, `/?auth_error=${encodeURIComponent(codeMsg.slice(0, 64))}`);
      return;
    }
  }

  // POST /api/auth/register
  if (method === 'POST' && subPath === 'register') {
    if (!hasJsonContentType(req)) {
      sendJson(res, 415, { error: 'UNSUPPORTED_MEDIA_TYPE', message: 'Use application/json' });
      return;
    }
    const rl = await enforceActionRateLimit(getClientIp(req), 'register', 10, 60);
    if (!rl.allowed) {
      res.setHeader('Retry-After', String(rl.retryAfterSeconds));
      sendJson(res, 429, { error: 'RATE_LIMIT_EXCEEDED' });
      return;
    }

    let body: Record<string, unknown>;
    try {
      body = await parseBoundedJsonBody(req, MAX_JSON_BYTES);
    } catch (err) {
      const code = err instanceof RequestBodyError ? err.code : 'INVALID_BODY';
      sendJson(res, code === 'PAYLOAD_TOO_LARGE' ? 413 : 400, { error: code });
      return;
    }

    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const inviteCode = typeof body.inviteCode === 'string' ? body.inviteCode.trim() : '';

    if (!isValidEmailFormat(email)) {
      sendJson(res, 400, {
        error: 'INVALID_EMAIL',
        message: 'Please provide a valid email address.',
      });
      return;
    }
    if (password.length < 8 || password.length > 128) {
      sendJson(res, 400, {
        error: 'INVALID_PASSWORD',
        message: 'Password must be between 8 and 128 characters.',
      });
      return;
    }

    try {
      const passwordHash = await hashScryptPassword(password);
      const createdAccount = await registerAccountWithOptionalInvite(store, {
        email,
        passwordHash,
        inviteCode: inviteCode || null,
      });
      const account = await maybeEnsureBootstrapAdminRole(store, createdAccount);

      const settings = await store.getSystemSettings();
      let otpSent = false;
      if (settings.emailVerificationRequired && getResendEmailConfig()) {
        await issueEmailVerificationOtp(store, email);
        otpSent = true;
      }

      const sessionToken = signWebSessionToken(
        {
          accountId: account.id,
          sessionVersion: account.sessionVersion,
          expiresAt: Date.now() + SESSION_MAX_AGE_SEC * 1000,
        },
        sessionSecret,
      );
      appendSetCookie(
        res,
        buildCookieString(req, USER_SESSION_COOKIE, sessionToken, SESSION_MAX_AGE_SEC),
      );
      await writeSecurityAuditEvent({
        surface: 'auth_api',
        action: 'authentication',
        outcome: 'success',
        reason: 'authentication_succeeded',
        actorId: account.id,
      });
      sendJson(res, 201, {
        success: true,
        otpSent,
        account: await buildAccountProfile(store, account),
      });
      return;
    } catch (err) {
      if (isMissingAccountSchemaError(err)) throw err;
      const errCode = (err as Error).message || 'REGISTRATION_FAILED';
      const status =
        errCode === 'EMAIL_ALREADY_EXISTS'
          ? 409
          : errCode === 'REGISTRATION_DISABLED' || errCode === 'INVITE_CODE_REQUIRED'
            ? 403
            : errCode.startsWith('CDK_')
              ? 400
              : 500;
      sendJson(res, status, { error: errCode, message: errCode });
      return;
    }
  }

  // POST /api/auth/login
  if (method === 'POST' && subPath === 'login') {
    if (!hasJsonContentType(req)) {
      sendJson(res, 415, { error: 'UNSUPPORTED_MEDIA_TYPE', message: 'Use application/json' });
      return;
    }
    let body: Record<string, unknown>;
    try {
      body = await parseBoundedJsonBody(req, MAX_JSON_BYTES);
    } catch (err) {
      const code = err instanceof RequestBodyError ? err.code : 'INVALID_BODY';
      sendJson(res, code === 'PAYLOAD_TOO_LARGE' ? 413 : 400, { error: code });
      return;
    }

    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const rl = await enforceActionRateLimit(`${getClientIp(req)}:${email}`, 'login', 10, 60);
    if (!rl.allowed) {
      res.setHeader('Retry-After', String(rl.retryAfterSeconds));
      sendJson(res, 429, { error: 'RATE_LIMIT_EXCEEDED' });
      return;
    }

    if (!email || !password) {
      sendJson(res, 400, { error: 'MISSING_CREDENTIALS' });
      return;
    }

    const account = await store.getAccountByEmail(email);
    const valid = account?.passwordHash
      ? await verifyScryptPassword(password, account.passwordHash)
      : false;
    if (!account || !valid) {
      await writeSecurityAuditEvent({
        surface: 'auth_api',
        action: 'authentication',
        outcome: 'denied',
        reason: 'missing_or_invalid_credential',
      });
      sendJson(res, 401, { error: 'INVALID_CREDENTIALS', message: 'Invalid email or password.' });
      return;
    }
    if (account.status !== 'active') {
      sendJson(res, 403, { error: 'ACCOUNT_DISABLED', message: 'This account has been disabled.' });
      return;
    }

    const updatedLogin =
      (await store.updateAccount(account.id, { lastLoginAt: Date.now() })) ?? account;
    const refreshed = await maybeEnsureBootstrapAdminRole(store, updatedLogin);
    const sessionToken = signWebSessionToken(
      {
        accountId: refreshed.id,
        sessionVersion: refreshed.sessionVersion,
        expiresAt: Date.now() + SESSION_MAX_AGE_SEC * 1000,
      },
      sessionSecret,
    );
    appendSetCookie(
      res,
      buildCookieString(req, USER_SESSION_COOKIE, sessionToken, SESSION_MAX_AGE_SEC),
    );
    await writeSecurityAuditEvent({
      surface: 'auth_api',
      action: 'authentication',
      outcome: 'success',
      reason: 'authentication_succeeded',
      actorId: refreshed.id,
    });
    sendJson(res, 200, {
      success: true,
      account: await buildAccountProfile(store, refreshed),
    });
    return;
  }

  // POST /api/auth/linuxdo/complete (complete invite-gated Linux.do registration)
  if (method === 'POST' && subPath === 'linuxdo/complete') {
    if (!hasJsonContentType(req)) {
      sendJson(res, 415, { error: 'UNSUPPORTED_MEDIA_TYPE' });
      return;
    }
    let body: Record<string, unknown>;
    try {
      body = await parseBoundedJsonBody(req, MAX_JSON_BYTES);
    } catch {
      sendJson(res, 400, { error: 'INVALID_BODY' });
      return;
    }

    const cookies = parseCookies(req);
    const pendingToken =
      cookies[LINUXDO_PENDING_COOKIE] ||
      (typeof body.pendingToken === 'string' ? body.pendingToken : '');
    const inviteCode = typeof body.inviteCode === 'string' ? body.inviteCode.trim() : '';

    try {
      const created = await completePendingLinuxDoRegistration({
        store,
        pendingToken,
        inviteCode,
        sessionSecret,
      });
      appendSetCookie(res, buildCookieString(req, LINUXDO_PENDING_COOKIE, '', 0));
      const sessionToken = signWebSessionToken(
        {
          accountId: created.id,
          sessionVersion: created.sessionVersion,
          expiresAt: Date.now() + SESSION_MAX_AGE_SEC * 1000,
        },
        sessionSecret,
      );
      appendSetCookie(
        res,
        buildCookieString(req, USER_SESSION_COOKIE, sessionToken, SESSION_MAX_AGE_SEC),
      );
      sendJson(res, 201, {
        success: true,
        account: await buildAccountProfile(store, created),
      });
      return;
    } catch (err) {
      const code = (err as Error).message || 'COMPLETE_FAILED';
      sendJson(res, 400, { error: code, message: code });
      return;
    }
  }

  // POST /api/auth/logout
  if (method === 'POST' && subPath === 'logout') {
    if (!hasJsonContentType(req)) {
      sendJson(res, 415, { error: 'UNSUPPORTED_MEDIA_TYPE' });
      return;
    }
    appendSetCookie(res, buildCookieString(req, USER_SESSION_COOKIE, '', 0));
    sendJson(res, 200, { success: true });
    return;
  }

  // All remaining /api/auth/* routes require an authenticated account
  const authed = await resolveAuthenticatedWebOrBearerAccount(req, store);
  if (!authed) {
    sendJson(res, 401, { error: 'UNAUTHORIZED', message: 'Authentication required' });
    return;
  }
  if (authed.authMode === 'cookie' && method !== 'GET' && !hasJsonContentType(req)) {
    sendJson(res, 415, {
      error: 'UNSUPPORTED_MEDIA_TYPE',
      message: 'Content-Type: application/json is required',
    });
    return;
  }

  const { account } = authed;

  // GET /api/auth/me
  if (method === 'GET' && subPath === 'me') {
    sendJson(res, 200, {
      authenticated: true,
      account: await buildAccountProfile(store, account),
    });
    return;
  }

  // POST /api/auth/send-otp & POST /api/auth/verify-email
  if (method === 'POST' && subPath === 'send-otp') {
    if (!account.email) {
      sendJson(res, 400, { error: 'NO_EMAIL_ON_ACCOUNT' });
      return;
    }
    const rl = await enforceActionRateLimit(account.id, 'otp', 5, 60);
    if (!rl.allowed) {
      sendJson(res, 429, { error: 'RATE_LIMIT_EXCEEDED' });
      return;
    }
    const issued = await issueEmailVerificationOtp(store, account.email);
    sendJson(res, 200, { success: true, delivered: issued.delivered, expiresAt: issued.expiresAt });
    return;
  }

  if (method === 'POST' && subPath === 'verify-email') {
    if (!account.email) {
      sendJson(res, 400, { error: 'NO_EMAIL_ON_ACCOUNT' });
      return;
    }
    const body = await parseBoundedJsonBody(req, MAX_JSON_BYTES).catch(
      () => ({}) as Record<string, unknown>,
    );
    const code = typeof body.code === 'string' ? body.code : '';
    const ok = await verifyEmailOtpCode(store, account.email, code);
    if (!ok) {
      sendJson(res, 400, { error: 'INVALID_OR_EXPIRED_OTP' });
      return;
    }
    const updated = (await store.getAccountById(account.id)) ?? account;
    sendJson(res, 200, {
      success: true,
      account: await buildAccountProfile(store, updated),
    });
    return;
  }

  // POST /api/auth/redeem-cdk
  if (method === 'POST' && subPath === 'redeem-cdk') {
    const rl = await enforceActionRateLimit(account.id, 'cdk', 10, 60);
    if (!rl.allowed) {
      res.setHeader('Retry-After', String(rl.retryAfterSeconds));
      sendJson(res, 429, { error: 'RATE_LIMIT_EXCEEDED' });
      return;
    }

    let body: Record<string, unknown>;
    try {
      body = await parseBoundedJsonBody(req, MAX_JSON_BYTES);
    } catch {
      sendJson(res, 400, { error: 'INVALID_BODY' });
      return;
    }

    const code = typeof body.code === 'string' ? body.code.trim() : '';
    if (!code || code.length > 64) {
      sendJson(res, 400, { error: 'INVALID_CDK_CODE' });
      return;
    }

    const result = await redeemCdkForAccount(store, account.id, code);
    await writeSecurityAuditEvent({
      surface: 'auth_api',
      action: 'cdk_redeem',
      outcome: result.ok ? 'success' : 'denied',
      reason: result.ok ? 'authentication_succeeded' : 'missing_or_invalid_credential',
      actorId: account.id,
    });

    if (!result.ok || !result.updatedAccount) {
      sendJson(res, 400, {
        error: result.reason || 'CDK_REDEEM_FAILED',
        message: result.reason || 'CDK redemption failed',
      });
      return;
    }

    sendJson(res, 200, {
      success: true,
      granted: {
        projects: result.cdk?.grantProjects ?? 0,
        apiTokens: result.cdk?.grantApiTokens ?? 0,
        credits: result.cdk?.grantCredits ?? 0,
      },
      account: await buildAccountProfile(store, result.updatedAccount),
    });
    return;
  }

  // GET /api/auth/projects & DELETE /api/auth/projects/:slug
  if (method === 'GET' && subPath === 'projects') {
    const projects = await store.listAccountProjects(account.id);
    sendJson(res, 200, {
      success: true,
      projects,
      maxProjects: account.maxProjects,
    });
    return;
  }

  if (method === 'DELETE' && subPath.startsWith('projects/')) {
    const slug = decodeURIComponent(subPath.slice('projects/'.length));
    if (!slug) {
      sendJson(res, 400, { error: 'MISSING_PROJECT_SLUG' });
      return;
    }
    const removed = await store.deleteAccountProject(account.id, slug);
    if (!removed) {
      sendJson(res, 404, { error: 'PROJECT_NOT_FOUND' });
      return;
    }

    // 云端模式下同步清理该租户命名空间下的向量块与记忆数据
    const sbCfg = getSupabaseConfig();
    if (sbCfg && /^https?:\/\//i.test(sbCfg.url)) {
      const sb = new SupabaseClient(sbCfg);
      await Promise.allSettled([
        sb.delete(sbCfg.tableName || 'code_chunks', {
          project_id: `eq.${removed.storageProjectId}`,
        }),
        sb.delete('agent_memories', {
          project_id: `eq.${removed.storageProjectId}`,
        }),
      ]);
    }

    sendJson(res, 200, {
      success: true,
      removedProject: removed.projectSlug,
      account: await buildAccountProfile(store, account),
    });
    return;
  }

  // GET / POST / DELETE /api/auth/tokens (User Portal API key management)
  if (method === 'GET' && subPath === 'tokens') {
    const tokens = await store.listApiTokens(account.id);
    sendJson(res, 200, {
      success: true,
      tokens: tokens.map((t) => ({
        id: t.id,
        tokenPrefix: t.tokenPrefix,
        description: t.description,
        createdAt: t.createdAt,
        expiresAt: t.expiresAt,
        lastUsedAt: t.lastUsedAt,
      })),
    });
    return;
  }

  if (method === 'POST' && subPath === 'tokens') {
    let body: Record<string, unknown>;
    try {
      body = await parseBoundedJsonBody(req, MAX_JSON_BYTES);
    } catch {
      sendJson(res, 400, { error: 'INVALID_BODY' });
      return;
    }

    const description =
      typeof body.description === 'string' ? body.description.trim().slice(0, 200) : undefined;
    const expiresInDays = body.expiresInDays !== undefined ? Number(body.expiresInDays) : undefined;
    if (
      expiresInDays !== undefined &&
      (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 365)
    ) {
      sendJson(res, 400, { error: 'INVALID_EXPIRATION' });
      return;
    }

    try {
      const issued = await issueAccountApiToken(store, {
        accountId: account.id,
        description,
        expiresInDays,
      });
      sendJson(res, 201, {
        success: true,
        token: issued.token,
        tokenId: issued.id,
        tokenPrefix: issued.tokenPrefix,
        createdAt: issued.createdAt,
        expiresAt: issued.expiresAt,
      });
      return;
    } catch (err) {
      if (isMissingAccountSchemaError(err)) throw err;
      if (err instanceof QuotaExceededError) {
        sendJson(res, err.statusCode, {
          error: err.code,
          message: err.message,
          ...(err.details ?? {}),
        });
        return;
      }
      sendJson(res, 500, { error: 'TOKEN_CREATION_FAILED' });
      return;
    }
  }

  if (method === 'DELETE' && subPath.startsWith('tokens/')) {
    const tokenId = subPath.slice('tokens/'.length).trim();
    if (!/^[a-f0-9]{32}$/i.test(tokenId)) {
      sendJson(res, 400, { error: 'INVALID_TOKEN_ID' });
      return;
    }
    const revoked = await store.revokeApiToken(tokenId, account.id);
    sendJson(res, 200, { success: revoked });
    return;
  }

  sendJson(res, 404, { error: 'NOT_FOUND' });
}

/**
 * 处理 /api/admin/* 管理后台接口（系统策略、每账户项目/Token/额度分配、Linux.do CDK 批次生成与导出）
 */
export async function handleAdminHttpRequest(
  req: IncomingMessage & { body?: unknown },
  res: ServerResponse,
): Promise<void> {
  try {
    await handleAdminHttpRequestInner(req, res);
  } catch (err) {
    handleUnexpectedAccountHttpError(res, err);
  }
}

async function handleAdminHttpRequestInner(
  req: IncomingMessage & { body?: unknown },
  res: ServerResponse,
): Promise<void> {
  if (
    !applyApiSecurityHeaders(req, res, {
      methods: 'GET, POST, PATCH, DELETE, OPTIONS',
      headers: 'Content-Type, Authorization',
    })
  ) {
    return;
  }

  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }

  const method = (req.method || 'GET').toUpperCase();
  const rawUrl =
    (req as IncomingMessage & { originalUrl?: string }).originalUrl || req.url || '/api/admin';
  const url = new URL(rawUrl, 'http://localhost');
  const subPath = url.pathname.replace(/^\/api\/admin\/?/, '').replace(/\/+$/, '');
  const store = getAccountStore();

  // POST /api/admin/login
  if (method === 'POST' && subPath === 'login') {
    if (!hasJsonContentType(req)) {
      sendJson(res, 415, { error: 'UNSUPPORTED_MEDIA_TYPE' });
      return;
    }
    const rl = await enforceActionRateLimit(getClientIp(req), 'admin_login', 8, 60);
    if (!rl.allowed) {
      res.setHeader('Retry-After', String(rl.retryAfterSeconds));
      sendJson(res, 429, { error: 'RATE_LIMIT_EXCEEDED' });
      return;
    }

    let body: Record<string, unknown>;
    try {
      body = await parseBoundedJsonBody(req, MAX_JSON_BYTES);
    } catch {
      sendJson(res, 400, { error: 'INVALID_BODY' });
      return;
    }

    const password = typeof body.password === 'string' ? body.password : '';
    const adminCfg = getAdminAuthConfig();
    if (!password || !adminCfg.password || !verifyAdminPassword(password, adminCfg.password)) {
      await writeSecurityAuditEvent({
        surface: 'admin_api',
        action: 'authentication',
        outcome: 'denied',
        reason: 'missing_or_invalid_credential',
      });
      sendJson(res, 401, { error: 'INVALID_ADMIN_CREDENTIALS' });
      return;
    }

    const token = generateSessionToken(adminCfg.password);
    appendSetCookie(res, buildCookieString(req, ADMIN_SESSION_COOKIE, token, 86_400));
    await writeSecurityAuditEvent({
      surface: 'admin_api',
      action: 'authentication',
      outcome: 'success',
      reason: 'authentication_succeeded',
      actorId: 'admin',
    });
    sendJson(res, 200, { success: true });
    return;
  }

  // POST /api/admin/logout
  if (method === 'POST' && subPath === 'logout') {
    if (!hasJsonContentType(req)) {
      sendJson(res, 415, { error: 'UNSUPPORTED_MEDIA_TYPE' });
      return;
    }
    appendSetCookie(res, buildCookieString(req, ADMIN_SESSION_COOKIE, '', 0));
    sendJson(res, 200, { success: true });
    return;
  }

  const adminAuth = await resolveAdminAuthorization(req, store);
  if (!adminAuth.authorized) {
    sendJson(res, 401, { error: 'ADMIN_UNAUTHORIZED', message: 'Admin privileges required' });
    return;
  }
  if (adminAuth.viaCookie && method !== 'GET' && !hasJsonContentType(req)) {
    sendJson(res, 415, { error: 'UNSUPPORTED_MEDIA_TYPE' });
    return;
  }

  // GET /api/admin/overview
  if (method === 'GET' && (subPath === 'overview' || subPath === '')) {
    const [stats, settings] = await Promise.all([
      store.getOverviewStats(),
      store.getSystemSettings(),
    ]);
    sendJson(res, 200, {
      success: true,
      stats,
      settings,
      linuxdoConfigured: Boolean(getLinuxDoOAuthConfig()),
    });
    return;
  }

  // PATCH /api/admin/settings
  if (method === 'PATCH' && subPath === 'settings') {
    let body: Record<string, unknown>;
    try {
      body = await parseBoundedJsonBody(req, MAX_JSON_BYTES);
    } catch {
      sendJson(res, 400, { error: 'INVALID_BODY' });
      return;
    }

    const patch: Record<string, unknown> = {};
    if (typeof body.registrationEnabled === 'boolean') {
      patch.registrationEnabled = body.registrationEnabled;
    }
    if (typeof body.inviteRequired === 'boolean') {
      patch.inviteRequired = body.inviteRequired;
    }
    if (typeof body.emailVerificationRequired === 'boolean') {
      patch.emailVerificationRequired = body.emailVerificationRequired;
    }
    for (const key of [
      'defaultMaxProjects',
      'defaultMaxApiTokens',
      'defaultQueryCredits',
    ] as const) {
      if (body[key] !== undefined) {
        const val = Number(body[key]);
        if (!Number.isInteger(val) || val < -1 || val > 100_000_000) {
          sendJson(res, 400, { error: `INVALID_${key.toUpperCase()}` });
          return;
        }
        patch[key] = val;
      }
    }

    const settings = await store.updateSystemSettings(patch);
    sendJson(res, 200, { success: true, settings });
    return;
  }

  // GET /api/admin/users
  if (method === 'GET' && subPath === 'users') {
    const query = url.searchParams.get('q') || undefined;
    const limit = Number.parseInt(url.searchParams.get('limit') || '50', 10) || 50;
    const offset = Number.parseInt(url.searchParams.get('offset') || '0', 10) || 0;

    const { accounts, total } = await store.listAccounts({ query, limit, offset });
    const users = await Promise.all(accounts.map((a) => buildAccountProfile(store, a)));
    sendJson(res, 200, { success: true, users, total });
    return;
  }

  // PATCH /api/admin/users/:id
  if (method === 'PATCH' && subPath.startsWith('users/')) {
    const targetId = subPath.slice('users/'.length).trim();
    if (!targetId) {
      sendJson(res, 400, { error: 'MISSING_USER_ID' });
      return;
    }

    let body: Record<string, unknown>;
    try {
      body = await parseBoundedJsonBody(req, MAX_JSON_BYTES);
    } catch {
      sendJson(res, 400, { error: 'INVALID_BODY' });
      return;
    }

    const patch: Parameters<AccountStore['updateAccount']>[1] = {};
    for (const field of ['maxProjects', 'maxApiTokens', 'queryCredits'] as const) {
      if (body[field] !== undefined) {
        const val = Number(body[field]);
        if (!Number.isInteger(val) || val < -1 || val > 100_000_000) {
          sendJson(res, 400, { error: `INVALID_${field.toUpperCase()}` });
          return;
        }
        patch[field] = val;
      }
    }
    if (body.role !== undefined) {
      if (body.role !== 'user' && body.role !== 'admin') {
        sendJson(res, 400, { error: 'INVALID_ROLE' });
        return;
      }
      patch.role = body.role;
      patch.bumpSessionVersion = true;
    }
    if (body.status !== undefined) {
      if (body.status !== 'active' && body.status !== 'disabled') {
        sendJson(res, 400, { error: 'INVALID_STATUS' });
        return;
      }
      patch.status = body.status;
      if (body.status === 'disabled') patch.bumpSessionVersion = true;
    }

    const updated = await store.updateAccount(targetId, patch);
    if (!updated) {
      sendJson(res, 404, { error: 'USER_NOT_FOUND' });
      return;
    }

    await writeSecurityAuditEvent({
      surface: 'admin_api',
      action: 'quota_update',
      outcome: 'success',
      reason: 'authentication_succeeded',
      actorId: adminAuth.actorId,
    });

    sendJson(res, 200, {
      success: true,
      account: await buildAccountProfile(store, updated),
    });
    return;
  }

  // POST /api/admin/cdks/generate
  if (method === 'POST' && subPath === 'cdks/generate') {
    let body: Record<string, unknown>;
    try {
      body = await parseBoundedJsonBody(req, MAX_JSON_BYTES);
    } catch {
      sendJson(res, 400, { error: 'INVALID_BODY' });
      return;
    }

    const count = Number(body.count ?? 10);
    if (!Number.isInteger(count) || count < 1 || count > 500) {
      sendJson(res, 400, { error: 'INVALID_COUNT', message: 'count must be 1..500' });
      return;
    }
    const codeType = (body.codeType ?? 'both') as CdkCodeType;
    if (!['invite', 'quota', 'both'].includes(codeType)) {
      sendJson(res, 400, { error: 'INVALID_CODE_TYPE' });
      return;
    }

    const generated = await generateCdkBatch(store, {
      batchName: typeof body.batchName === 'string' ? body.batchName : 'Linux.do CDK Drop',
      count,
      prefix: typeof body.prefix === 'string' ? body.prefix : 'ACE',
      codeType,
      grantProjects: Number(body.grantProjects ?? 0),
      grantApiTokens: Number(body.grantApiTokens ?? 0),
      grantCredits: Number(body.grantCredits ?? 0),
      maxUses: Number(body.maxUses ?? 1),
      requireLinuxdo: Boolean(body.requireLinuxdo),
      minTrustLevel: Number(body.minTrustLevel ?? 0),
      onePerBatchPerUser: body.onePerBatchPerUser !== false,
      expiresInDays:
        body.expiresInDays !== undefined && body.expiresInDays !== null
          ? Number(body.expiresInDays)
          : null,
    });

    sendJson(res, 201, {
      success: true,
      batchId: generated.batchId,
      batchName: generated.batchName,
      count: generated.codes.length,
      codes: generated.codes,
    });
    return;
  }

  // GET /api/admin/cdks/export
  if (method === 'GET' && subPath === 'cdks/export') {
    const batchId = url.searchParams.get('batchId') || undefined;
    const format = url.searchParams.get('format') === 'csv' ? 'csv' : 'txt';
    const content = await exportCdkBatch(store, batchId, format);
    const filename = `${batchId || 'ace-cdks'}.${format}`;
    res.statusCode = 200;
    res.setHeader(
      'Content-Type',
      format === 'csv' ? 'text/csv; charset=utf-8' : 'text/plain; charset=utf-8',
    );
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.end(content);
    return;
  }

  // GET /api/admin/cdks
  if (method === 'GET' && subPath === 'cdks') {
    const batchId = url.searchParams.get('batchId') || undefined;
    if (batchId) {
      const codes = await store.listCdkCodes({ batchId });
      sendJson(res, 200, { success: true, codes });
      return;
    }
    const batches = await store.listCdkBatches();
    sendJson(res, 200, { success: true, batches });
    return;
  }

  // PATCH /api/admin/cdks/:code (or ?batchId=...)
  if (method === 'PATCH' && (subPath === 'cdks' || subPath.startsWith('cdks/'))) {
    const body = await parseBoundedJsonBody(req, MAX_JSON_BYTES).catch(
      () => ({}) as Record<string, unknown>,
    );
    const isActive = Boolean(body.isActive);
    const codeParam = subPath.startsWith('cdks/')
      ? decodeURIComponent(subPath.slice(5))
      : undefined;
    const batchId = url.searchParams.get('batchId') || undefined;
    if (!codeParam && !batchId) {
      sendJson(res, 400, { error: 'MISSING_CDK_FILTER' });
      return;
    }
    const updated = await store.setCdkActive({ code: codeParam, batchId }, isActive);
    sendJson(res, 200, { success: true, updated });
    return;
  }

  sendJson(res, 404, { error: 'NOT_FOUND' });
}
