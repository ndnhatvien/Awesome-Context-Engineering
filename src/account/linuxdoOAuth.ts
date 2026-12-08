/**
 * Linux.do Connect（https://connect.linux.do）OAuth2 + PKCE 登录、账号绑定与邀请码补填服务
 */

import { randomBytes } from 'node:crypto';
import type { LinuxDoOAuthEnvConfig } from '../config.js';
import { fetchPinnedHttps } from '../security/pinnedFetch.js';
import { registerAccountWithOptionalInvite } from './cdkService.js';
import { generatePkcePair, signShortLivedState, verifyShortLivedState } from './password.js';
import type { AccountStore } from './storage.js';
import type { Account } from './types.js';

export interface LinuxDoOAuthCookieState {
  nonce: string;
  codeVerifier: string;
  redirectUri: string;
  inviteCode?: string;
  bindAccountId?: string;
  exp: number;
}

export interface LinuxDoUserProfile {
  linuxdoId: string;
  username: string;
  name: string | null;
  email: string | null;
  trustLevel: number;
  active: boolean;
  silenced: boolean;
  avatarUrl: string | null;
}

export interface PendingLinuxDoRegistrationClaims {
  linuxdoId: string;
  username: string;
  name: string | null;
  email: string | null;
  trustLevel: number;
  avatarUrl: string | null;
  exp: number;
}

/**
 * 构建 connect.linux.do 授权跳转 URL 及防 CSRF / PKCE Cookie 载荷（10 分钟有效）
 */
export function buildLinuxDoAuthorizationStart(params: {
  config: LinuxDoOAuthEnvConfig;
  redirectUri: string;
  sessionSecret: string;
  inviteCode?: string;
  bindAccountId?: string;
}): {
  authorizationUrl: string;
  stateCookieValue: string;
  nonce: string;
  codeVerifier: string;
} {
  const nonce = randomBytes(18).toString('base64url');
  const usePkce = params.config.usePkce === true;
  const pkce = usePkce ? generatePkcePair() : null;
  const codeVerifier = pkce ? pkce.codeVerifier : '';
  const statePayload: LinuxDoOAuthCookieState = {
    nonce,
    codeVerifier,
    redirectUri: params.redirectUri,
    ...(params.inviteCode ? { inviteCode: params.inviteCode.trim().toUpperCase() } : {}),
    ...(params.bindAccountId ? { bindAccountId: params.bindAccountId } : {}),
    exp: Date.now() + 10 * 60 * 1000,
  };
  const stateCookieValue = signShortLivedState(statePayload, params.sessionSecret);

  const authUrl = new URL(params.config.authorizeUrl);
  authUrl.searchParams.set('client_id', params.config.clientId);
  authUrl.searchParams.set('redirect_uri', params.redirectUri);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('scope', 'user');
  authUrl.searchParams.set('state', nonce);
  // connect.linux.do 默认采用带 client_secret 的机密客户端授权码模式；仅在显式开启 LINUXDO_USE_PKCE=true 时附带 PKCE
  if (pkce) {
    authUrl.searchParams.set('code_challenge', pkce.codeChallenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
  }

  return {
    authorizationUrl: authUrl.toString(),
    stateCookieValue,
    nonce,
    codeVerifier,
  };
}

function resolveLinuxDoAvatarUrl(raw?: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const replaced = raw.trim().replace('{size}', '120');
  if (replaced.startsWith('https://')) return replaced;
  if (replaced.startsWith('/')) return `https://linux.do${replaced}`;
  return null;
}

/**
 * 通过 DNS 固定安全传输向 connect.linux.do 换取 access_token 并拉取社区用户信息与信任等级
 */
export async function exchangeLinuxDoCodeAndFetchUser(params: {
  config: LinuxDoOAuthEnvConfig;
  code: string;
  redirectUri: string;
  codeVerifier?: string;
}): Promise<LinuxDoUserProfile> {
  const form = new URLSearchParams();
  form.set('grant_type', 'authorization_code');
  form.set('client_id', params.config.clientId);
  form.set('client_secret', params.config.clientSecret);
  form.set('code', params.code);
  form.set('redirect_uri', params.redirectUri);
  if (params.codeVerifier) {
    form.set('code_verifier', params.codeVerifier);
  }

  const tokenHost = new URL(params.config.tokenUrl).hostname;
  const userInfoHost = new URL(params.config.userInfoUrl).hostname;
  const oauthAllowedHosts = [...new Set(['connect.linux.do', tokenHost, userInfoHost])];
  const ua = 'ACE-OAuth2-Client/0.2.0';

  // 默认使用标准 client_secret_post（避免同时携带 Basic 头与表单凭据触发 RFC 6749 §2.3 冲突），401 时自动回退 Basic
  let tokenRes = await fetchPinnedHttps(
    params.config.tokenUrl,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        'User-Agent': ua,
      },
      body: form.toString(),
      signal: AbortSignal.timeout(15_000),
      redirect: 'error',
    },
    { allowQuery: true, allowedHosts: oauthAllowedHosts },
  );

  if (tokenRes.status === 401) {
    const basicForm = new URLSearchParams();
    basicForm.set('grant_type', 'authorization_code');
    basicForm.set('code', params.code);
    basicForm.set('redirect_uri', params.redirectUri);
    if (params.codeVerifier) {
      basicForm.set('code_verifier', params.codeVerifier);
    }
    const basicCreds = Buffer.from(
      `${params.config.clientId}:${params.config.clientSecret}`,
      'utf8',
    ).toString('base64');
    tokenRes = await fetchPinnedHttps(
      params.config.tokenUrl,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
          Authorization: `Basic ${basicCreds}`,
          'User-Agent': ua,
        },
        body: basicForm.toString(),
        signal: AbortSignal.timeout(15_000),
        redirect: 'error',
      },
      { allowQuery: true, allowedHosts: oauthAllowedHosts },
    );
  }

  if (!tokenRes.ok) {
    const detail = await tokenRes.text().catch(() => '');
    throw new Error(`LINUXDO_TOKEN_EXCHANGE_FAILED (${tokenRes.status}): ${detail.slice(0, 200)}`);
  }

  const tokenText = await tokenRes.text();
  let tokenJson: { access_token?: unknown };
  try {
    tokenJson = JSON.parse(tokenText) as { access_token?: unknown };
  } catch {
    tokenJson = Object.fromEntries(new URLSearchParams(tokenText));
  }
  if (typeof tokenJson.access_token !== 'string' || !tokenJson.access_token.trim()) {
    throw new Error('LINUXDO_TOKEN_MISSING');
  }

  const userRes = await fetchPinnedHttps(
    params.config.userInfoUrl,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${tokenJson.access_token}`,
        Accept: 'application/json',
        'User-Agent': ua,
      },
      signal: AbortSignal.timeout(15_000),
      redirect: 'error',
    },
    { allowQuery: true, allowedHosts: oauthAllowedHosts },
  );

  if (!userRes.ok) {
    throw new Error(`LINUXDO_USERINFO_FAILED (${userRes.status})`);
  }

  const rawUser = (await userRes.json()) as Record<string, unknown>;
  const idRaw = rawUser.id ?? rawUser.sub;
  if (idRaw === undefined || idRaw === null || String(idRaw).trim() === '') {
    throw new Error('LINUXDO_USER_ID_MISSING');
  }
  const username =
    typeof rawUser.username === 'string' && rawUser.username.trim()
      ? rawUser.username.trim()
      : `linuxdo_${String(idRaw)}`;
  const trustRaw = Number(rawUser.trust_level ?? 0);
  const trustLevel = Number.isFinite(trustRaw) ? Math.min(4, Math.max(0, Math.trunc(trustRaw))) : 0;

  return {
    linuxdoId: String(idRaw).trim(),
    username,
    name: typeof rawUser.name === 'string' && rawUser.name.trim() ? rawUser.name.trim() : null,
    email: typeof rawUser.email === 'string' && rawUser.email.trim() ? rawUser.email.trim() : null,
    trustLevel,
    active: rawUser.active !== false,
    silenced: rawUser.silenced === true,
    avatarUrl: resolveLinuxDoAvatarUrl(rawUser.avatar_template ?? rawUser.avatar_url),
  };
}

export type LinuxDoProcessOutcome =
  | { kind: 'authenticated'; account: Account; created: boolean }
  | { kind: 'pending_invite'; pendingToken: string; profile: LinuxDoUserProfile };

/**
 * 处理已通过 connect.linux.do 验证的用户档案：
 * 1) 校验非禁言/活跃状态
 * 2) 若处于绑定模式则绑定到当前已登录邮箱账户
 * 3) 若已存在 linuxdo_id 则刷新信任等级并登录
 * 4) 若为新用户且开启强制邀请码但未携带邀请码，则签发 10 分钟待补填令牌
 */
export async function processLinuxDoAuthenticatedProfile(params: {
  store: AccountStore;
  profile: LinuxDoUserProfile;
  sessionSecret: string;
  inviteCode?: string;
  bindAccountId?: string;
}): Promise<LinuxDoProcessOutcome> {
  const { store, profile } = params;
  if (!profile.active || profile.silenced) {
    throw new Error('LINUXDO_ACCOUNT_RESTRICTED');
  }

  const existingByLd = await store.getAccountByLinuxDoId(profile.linuxdoId);

  if (params.bindAccountId) {
    if (existingByLd && existingByLd.id !== params.bindAccountId) {
      throw new Error('LINUXDO_ID_ALREADY_BOUND');
    }
    const target = await store.getAccountById(params.bindAccountId);
    if (!target || target.status !== 'active') {
      throw new Error('ACCOUNT_NOT_AVAILABLE');
    }
    const updated = await store.updateAccount(target.id, {
      linuxdoId: profile.linuxdoId,
      linuxdoUsername: profile.username,
      linuxdoName: profile.name,
      linuxdoTrustLevel: profile.trustLevel,
      avatarUrl: profile.avatarUrl ?? target.avatarUrl,
      lastLoginAt: Date.now(),
    });
    if (!updated) throw new Error('ACCOUNT_UPDATE_FAILED');
    return { kind: 'authenticated', account: updated, created: false };
  }

  if (existingByLd) {
    if (existingByLd.status !== 'active') {
      throw new Error('ACCOUNT_DISABLED');
    }
    const refreshed = await store.updateAccount(existingByLd.id, {
      linuxdoUsername: profile.username,
      linuxdoName: profile.name,
      linuxdoTrustLevel: profile.trustLevel,
      avatarUrl: profile.avatarUrl ?? existingByLd.avatarUrl,
      lastLoginAt: Date.now(),
    });
    return {
      kind: 'authenticated',
      account: refreshed ?? existingByLd,
      created: false,
    };
  }

  const settings = await store.getSystemSettings();
  if (!settings.registrationEnabled) {
    throw new Error('REGISTRATION_DISABLED');
  }

  if (settings.inviteRequired && !params.inviteCode) {
    const pendingClaims: PendingLinuxDoRegistrationClaims = {
      linuxdoId: profile.linuxdoId,
      username: profile.username,
      name: profile.name,
      email: profile.email,
      trustLevel: profile.trustLevel,
      avatarUrl: profile.avatarUrl,
      exp: Date.now() + 10 * 60 * 1000,
    };
    return {
      kind: 'pending_invite',
      pendingToken: signShortLivedState(pendingClaims, params.sessionSecret),
      profile,
    };
  }

  // 若 Linux.do 返回的邮箱已被占用，避免唯一键冲突，优先以无邮箱 Linux.do 身份建号并允许后续手动绑定
  let candidateEmail = profile.email;
  if (candidateEmail) {
    const conflict = await store.getAccountByEmail(candidateEmail);
    if (conflict) candidateEmail = null;
  }

  const created = await registerAccountWithOptionalInvite(store, {
    email: candidateEmail,
    emailVerified: Boolean(candidateEmail),
    linuxdoId: profile.linuxdoId,
    linuxdoUsername: profile.username,
    linuxdoName: profile.name,
    linuxdoTrustLevel: profile.trustLevel,
    avatarUrl: profile.avatarUrl,
    inviteCode: params.inviteCode ?? null,
  });

  return { kind: 'authenticated', account: created, created: true };
}

/**
 * 在开启强制邀请码时，使用 cdk.linux.do 领取的邀请码完成 Linux.do 新用户激活（无需重新走 OAuth2）
 */
export async function completePendingLinuxDoRegistration(params: {
  store: AccountStore;
  pendingToken: string;
  inviteCode: string;
  sessionSecret: string;
}): Promise<Account> {
  const claims = verifyShortLivedState<PendingLinuxDoRegistrationClaims>(
    params.pendingToken,
    params.sessionSecret,
  );
  if (!claims || !claims.linuxdoId) {
    throw new Error('PENDING_LINUXDO_SESSION_EXPIRED');
  }
  const code = params.inviteCode.trim().toUpperCase();
  if (!code) {
    throw new Error('INVITE_CODE_REQUIRED');
  }

  let candidateEmail = claims.email;
  if (candidateEmail) {
    const conflict = await params.store.getAccountByEmail(candidateEmail);
    if (conflict) candidateEmail = null;
  }

  return registerAccountWithOptionalInvite(params.store, {
    email: candidateEmail,
    emailVerified: Boolean(candidateEmail),
    linuxdoId: claims.linuxdoId,
    linuxdoUsername: claims.username,
    linuxdoName: claims.name,
    linuxdoTrustLevel: claims.trustLevel,
    avatarUrl: claims.avatarUrl,
    inviteCode: code,
  });
}
