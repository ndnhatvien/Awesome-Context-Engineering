/**
 * 账户配额守卫（默认 5 项目上限、API Key 数量上限、查询额度扣减与云端多租户项目空间隔离）
 */

import { createHash, randomBytes } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { Request } from 'express';
import { verifyHeaderAuth } from '../mcp/sseAuth.js';
import { type AccountStore, getAccountStore } from './storage.js';
import type { Account } from './types.js';

export type QuotaErrorCode =
  | 'PROJECT_QUOTA_EXCEEDED'
  | 'TOKEN_QUOTA_EXCEEDED'
  | 'CREDIT_QUOTA_EXCEEDED';

export class QuotaExceededError extends Error {
  readonly code: QuotaErrorCode;
  readonly statusCode: number;
  readonly details?: Record<string, unknown>;

  constructor(
    code: QuotaErrorCode,
    statusCode: number,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'QuotaExceededError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export function hashRawApiToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/**
 * 为指定账户签发受 max_api_tokens 配额约束的 API Key（ace_...）
 */
export async function issueAccountApiToken(
  store: AccountStore,
  options: {
    accountId: string;
    description?: string;
    expiresInDays?: number;
  },
): Promise<{
  id: string;
  token: string;
  tokenPrefix: string;
  createdAt: number;
  expiresAt: number | null;
}> {
  const id = randomBytes(16).toString('hex');
  const rawToken = `ace_${randomBytes(32).toString('hex')}`;
  const tokenHash = hashRawApiToken(rawToken);
  const tokenPrefix = `${rawToken.slice(0, 10)}...`;
  const now = Date.now();
  const expiresAt =
    options.expiresInDays && options.expiresInDays > 0
      ? now + options.expiresInDays * 86_400_000
      : null;

  const created = await store.createApiToken({
    id,
    tokenHash,
    tokenPrefix,
    accountId: options.accountId,
    description: options.description ?? null,
    expiresAt,
  });

  if (!created.allowed || !created.record) {
    throw new QuotaExceededError(
      'TOKEN_QUOTA_EXCEEDED',
      403,
      `API token limit reached (${created.currentCount}/${created.maxApiTokens}). Revoke an unused token or redeem a CDK to increase your limit.`,
      {
        currentCount: created.currentCount,
        maxApiTokens: created.maxApiTokens,
      },
    );
  }

  return {
    id: created.record.id,
    token: rawToken,
    tokenPrefix,
    createdAt: created.record.createdAt,
    expiresAt: created.record.expiresAt,
  };
}

export interface ResolvedBearerIdentity {
  userId: string;
  tokenId: string;
  account?: Account;
  isBootstrap: boolean;
}

/**
 * 异步校验 Authorization: Bearer 凭证：
 * 1) 优先从 AccountStore（Supabase / 本地账本）解析账户级 API Key，若账户被禁用则立即拒绝
 * 2) 回退至现有 Bootstrap / 无状态 HMAC（ace_s1_）/ 本地旧版 TokenManager，保持向后兼容
 */
export async function resolveBearerIdentityAsync(
  authorizationHeader: string | undefined,
  store: AccountStore = getAccountStore(),
): Promise<ResolvedBearerIdentity | null> {
  if (!authorizationHeader || !/^Bearer\s+\S+$/i.test(authorizationHeader)) {
    return null;
  }
  const rawToken = authorizationHeader.replace(/^Bearer\s+/i, '').trim();
  if (!rawToken) return null;

  // 1) 优先检查本地同步凭证（ACE_API_TOKEN Bootstrap / 无状态 HMAC ace_s1_），避免不必要的远端数据库往返
  const legacy = verifyHeaderAuth({
    headers: { authorization: authorizationHeader },
  } as unknown as Request);

  if (legacy) {
    try {
      const linkedAccount = await store.getAccountById(legacy.userId);
      if (linkedAccount) {
        if (linkedAccount.status !== 'active') return null;
        return {
          userId: linkedAccount.id,
          tokenId: legacy.tokenId,
          account: linkedAccount,
          isBootstrap: false,
        };
      }
    } catch {
      // 若尚未执行多账户 SQL 迁移或仅使用纯向量云存储，回退为 Bootstrap 兼容身份
    }
    return {
      userId: legacy.userId,
      tokenId: legacy.tokenId,
      isBootstrap: true,
    };
  }

  // 2) 从 AccountStore（Supabase / 本地账本）解析多账户 API Key（ace_...）
  try {
    const tokenHash = hashRawApiToken(rawToken);
    const verifiedAccountToken = await store.verifyApiTokenHash(tokenHash);
    if (verifiedAccountToken) {
      return {
        userId: verifiedAccountToken.account.id,
        tokenId: verifiedAccountToken.token.id,
        account: verifiedAccountToken.account,
        isBootstrap: false,
      };
    }
  } catch {
    return null;
  }

  return null;
}

/**
 * 检测请求是否携带用户自带的 BYOK Embedding API Key（自带 Key 不扣减服务端查询点数）
 */
export function detectByokRequest(
  headers: IncomingHttpHeaders,
  payload?: Record<string, unknown>,
): boolean {
  const headerKey = headers['x-embeddings-api-key'];
  if (typeof headerKey === 'string' && headerKey.trim().length > 0) return true;
  if (Array.isArray(headerKey) && headerKey.some((v) => v.trim().length > 0)) return true;

  const bodyKey = payload?.embeddings_api_key ?? payload?.embeddingsApiKey;
  return typeof bodyKey === 'string' && bodyKey.trim().length > 0;
}

/**
 * 校验并占用账户项目槽位（默认上限 5），返回多租户隔离的存储级 project_id（acct_<accountId>::<slug>）
 */
export async function ensureProjectSlotAndResolveStorageId(
  store: AccountStore,
  params: {
    accountId: string;
    projectSlug: string;
    displayName?: string;
    cloudNamespace: boolean;
  },
): Promise<string> {
  const cleanSlug = params.projectSlug.trim() || 'default';
  const storageProjectId = params.cloudNamespace
    ? `acct_${params.accountId}::${cleanSlug}`
    : cleanSlug;

  const slot = await store.ensureAccountProjectSlot({
    accountId: params.accountId,
    projectSlug: cleanSlug,
    storageProjectId,
    displayName: params.displayName?.trim() || cleanSlug,
  });

  if (!slot.allowed) {
    throw new QuotaExceededError(
      'PROJECT_QUOTA_EXCEEDED',
      403,
      `Project quota exceeded (${slot.currentCount}/${slot.maxProjects}). Delete an unused project in your dashboard or redeem a CDK to unlock more project slots.`,
      {
        currentCount: slot.currentCount,
        maxProjects: slot.maxProjects,
        projectSlug: cleanSlug,
      },
    );
  }

  return storageProjectId;
}

/**
 * 扣减账户查询额度（BYOK 自带 Key 或 queryCredits === -1 无限额度时不扣减剩余点数）
 */
export async function consumeQueryCreditIfRequired(
  store: AccountStore,
  accountId: string,
  options?: { isByok?: boolean },
): Promise<{ remainingCredits: number; usedQueries: number }> {
  const consumed = await store.consumeQueryCredit(accountId, {
    exempt: Boolean(options?.isByok),
  });
  if (!consumed.allowed) {
    throw new QuotaExceededError(
      'CREDIT_QUOTA_EXCEEDED',
      402,
      'Query credit quota exhausted (0 remaining). Redeem a CDK code, supply your own BYOK x-embeddings-api-key header, or contact an administrator.',
      {
        remainingCredits: consumed.remainingCredits,
        usedQueries: consumed.usedQueries,
      },
    );
  }
  return {
    remainingCredits: consumed.remainingCredits,
    usedQueries: consumed.usedQueries,
  };
}
