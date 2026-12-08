/**
 * 邮箱 6 位数字验证码（OTP）签发、哈希校验与 Resend HTTPS 邮件投递服务
 */

import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import { getResendEmailConfig } from '../config.js';
import { fetchPinnedHttps } from '../security/pinnedFetch.js';
import type { AccountStore } from './storage.js';

const OTP_TTL_MS = 15 * 60 * 1000;
const MAX_OTP_ATTEMPTS = 5;

function hashOtp(email: string, code: string): string {
  return createHash('sha256')
    .update(`ace-email-otp:${email.trim().toLowerCase()}:${code.trim()}`)
    .digest('hex');
}

/**
 * 为指定邮箱生成 6 位数字验证码；若已配置 Resend API Key 则通过安全固定连接发送邮件
 */
export async function issueEmailVerificationOtp(
  store: AccountStore,
  rawEmail: string,
  options?: {
    resendConfig?: { apiKey: string; from: string; apiUrl: string } | null;
  },
): Promise<{ code: string; expiresAt: number; delivered: boolean }> {
  const email = rawEmail.trim().toLowerCase();
  const code = String(randomInt(100000, 1000000));
  const now = Date.now();
  const expiresAt = now + OTP_TTL_MS;

  await store.upsertEmailOtp({
    email,
    otpHash: hashOtp(email, code),
    expiresAt,
    attempts: 0,
    createdAt: now,
  });

  const resend =
    options?.resendConfig !== undefined ? options.resendConfig : getResendEmailConfig();
  let delivered = false;
  if (resend) {
    const res = await fetchPinnedHttps(
      resend.apiUrl,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resend.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: resend.from,
          to: [email],
          subject: 'ACE Verification Code',
          text: `Your ACE verification code is: ${code} (valid for 15 minutes).`,
        }),
        signal: AbortSignal.timeout(10_000),
        redirect: 'error',
      },
      {
        allowQuery: false,
        allowedHosts: ['api.resend.com', new URL(resend.apiUrl).hostname],
      },
    );
    if (!res.ok) {
      throw new Error(`EMAIL_DELIVERY_FAILED (${res.status})`);
    }
    delivered = true;
  }

  return { code, expiresAt, delivered };
}

/**
 * 校验 6 位邮箱验证码并在成功后标记对应账户 emailVerified = true
 */
export async function verifyEmailOtpCode(
  store: AccountStore,
  rawEmail: string,
  rawCode: string,
): Promise<boolean> {
  const email = rawEmail.trim().toLowerCase();
  const code = rawCode.trim();
  if (!email || !/^\d{6}$/.test(code)) return false;

  const record = await store.getEmailOtp(email);
  if (!record) return false;

  if (Date.now() > record.expiresAt || record.attempts >= MAX_OTP_ATTEMPTS) {
    await store.deleteEmailOtp(email);
    return false;
  }

  const expected = Buffer.from(record.otpHash, 'hex');
  const provided = Buffer.from(hashOtp(email, code), 'hex');
  const matched = expected.length === provided.length && timingSafeEqual(expected, provided);

  if (!matched) {
    const attempts = await store.incrementEmailOtpAttempts(email);
    if (attempts >= MAX_OTP_ATTEMPTS) {
      await store.deleteEmailOtp(email);
    }
    return false;
  }

  await store.deleteEmailOtp(email);
  const account = await store.getAccountByEmail(email);
  if (account) {
    await store.updateAccount(account.id, { emailVerified: true });
  }
  return true;
}
