/**
 * 密码哈希（scrypt）与无状态 HMAC Web 会话 / OAuth 状态令牌原语
 */

import {
  createHash,
  createHmac,
  randomBytes,
  scrypt as scryptCallback,
  timingSafeEqual,
} from 'node:crypto';

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

function runScrypt(
  password: string,
  salt: Buffer,
  n: number,
  r: number,
  p: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(
      password,
      salt,
      SCRYPT_KEYLEN,
      { N: n, r, p, maxmem: SCRYPT_MAXMEM },
      (err, derivedKey) => {
        if (err) reject(err);
        else resolve(derivedKey);
      },
    );
  });
}

/**
 * 使用 node:crypto scrypt 对用户密码进行加盐哈希（格式：scrypt$N$r$p$saltHex$hashHex）
 */
export async function hashScryptPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = await runScrypt(password, salt, SCRYPT_N, SCRYPT_R, SCRYPT_P);
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('hex')}$${derived.toString('hex')}`;
}

/**
 * 常量时间校验 scrypt 密码哈希
 */
export async function verifyScryptPassword(password: string, storedHash: string): Promise<boolean> {
  try {
    if (!storedHash || !storedHash.startsWith('scrypt$')) return false;
    const parts = storedHash.split('$');
    if (parts.length !== 6) return false;

    const n = Number.parseInt(parts[1], 10);
    const r = Number.parseInt(parts[2], 10);
    const p = Number.parseInt(parts[3], 10);
    if (!Number.isFinite(n) || !Number.isFinite(r) || !Number.isFinite(p)) return false;
    if (n < 1024 || n > 65536 || r < 1 || r > 32 || p < 1 || p > 16) return false;

    const salt = Buffer.from(parts[4], 'hex');
    const expected = Buffer.from(parts[5], 'hex');
    if (salt.length < 8 || expected.length !== SCRYPT_KEYLEN) return false;

    const derived = await runScrypt(password, salt, n, r, p);
    return derived.length === expected.length && timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function deriveDomainKey(secret: string, domain: string): Buffer {
  return createHmac('sha256', domain).update(secret, 'utf8').digest();
}

export interface WebSessionClaims {
  accountId: string;
  sessionVersion: number;
  expiresAt: number;
}

/**
 * 签发跨 Serverless 实例可验证的无状态 Web 会话 Cookie 令牌
 */
export function signWebSessionToken(claims: WebSessionClaims, secret: string): string {
  const payloadB64 = Buffer.from(
    JSON.stringify({
      v: 1,
      aid: claims.accountId,
      sv: claims.sessionVersion,
      exp: claims.expiresAt,
    }),
    'utf8',
  ).toString('base64url');
  const sigB64 = createHmac('sha256', deriveDomainKey(secret, 'ace-web-session-v1'))
    .update(payloadB64, 'utf8')
    .digest('base64url');
  return `v1.${payloadB64}.${sigB64}`;
}

/**
 * 校验 Web 会话令牌签名与有效期
 */
export function verifyWebSessionToken(token: string, secret: string): WebSessionClaims | null {
  try {
    if (!token || !secret || !token.startsWith('v1.')) return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;

    const [, payloadB64, providedSigB64] = parts;
    const expectedSig = createHmac('sha256', deriveDomainKey(secret, 'ace-web-session-v1'))
      .update(payloadB64, 'utf8')
      .digest();
    const providedSig = Buffer.from(providedSigB64, 'base64url');
    if (providedSig.length !== expectedSig.length || !timingSafeEqual(providedSig, expectedSig)) {
      return null;
    }

    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
      v?: unknown;
      aid?: unknown;
      sv?: unknown;
      exp?: unknown;
    };
    if (
      parsed.v !== 1 ||
      typeof parsed.aid !== 'string' ||
      !parsed.aid ||
      typeof parsed.sv !== 'number' ||
      !Number.isInteger(parsed.sv) ||
      typeof parsed.exp !== 'number' ||
      !Number.isFinite(parsed.exp)
    ) {
      return null;
    }
    if (Date.now() > parsed.exp) return null;

    return {
      accountId: parsed.aid,
      sessionVersion: parsed.sv,
      expiresAt: parsed.exp,
    };
  } catch {
    return null;
  }
}

/**
 * 签发短周期 OAuth2 state / 待补填邀请码过渡令牌
 */
export function signShortLivedState<T extends { exp: number }>(payload: T, secret: string): string {
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sigB64 = createHmac('sha256', deriveDomainKey(secret, 'ace-oauth-state-v1'))
    .update(payloadB64, 'utf8')
    .digest('base64url');
  return `st1.${payloadB64}.${sigB64}`;
}

/**
 * 校验短周期 OAuth2 state / 待补填邀请码过渡令牌
 */
export function verifyShortLivedState<T extends { exp: number }>(
  token: string,
  secret: string,
): T | null {
  try {
    if (!token || !secret || !token.startsWith('st1.')) return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;

    const [, payloadB64, providedSigB64] = parts;
    const expectedSig = createHmac('sha256', deriveDomainKey(secret, 'ace-oauth-state-v1'))
      .update(payloadB64, 'utf8')
      .digest();
    const providedSig = Buffer.from(providedSigB64, 'base64url');
    if (providedSig.length !== expectedSig.length || !timingSafeEqual(providedSig, expectedSig)) {
      return null;
    }

    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as T;
    if (!parsed || typeof parsed.exp !== 'number' || Date.now() > parsed.exp) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * 生成 OAuth2 PKCE S256 校验对
 */
export function generatePkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
  return { codeVerifier, codeChallenge };
}
