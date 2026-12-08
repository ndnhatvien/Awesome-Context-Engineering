/**
 * Linux.do CDK（cdk.linux.do）批次生成、纯文本一行一码导出与原子核销服务
 */

import { randomBytes } from 'node:crypto';
import type { AccountStore, CreateAccountInput, RedeemCdkAtomicResult } from './storage.js';
import type { Account, CdkCode, CdkCodeType } from './types.js';

// 排除易混淆字符 0/O/1/I 的 32 进制字母表，便于人工核对与 cdk.linux.do 批量导入
const CDK_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

function generateRandomSegment(length: number): string {
  const bytes = randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += CDK_ALPHABET[bytes[i] & 31];
  }
  return out;
}

export function generateSingleCdkString(prefix = 'ACE'): string {
  const cleanPrefix =
    prefix
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '')
      .slice(0, 8) || 'ACE';
  return `${cleanPrefix}-${generateRandomSegment(4)}-${generateRandomSegment(4)}-${generateRandomSegment(4)}`;
}

export interface GenerateCdkBatchOptions {
  batchName: string;
  count: number;
  prefix?: string;
  codeType?: CdkCodeType;
  grantProjects?: number;
  grantApiTokens?: number;
  grantCredits?: number;
  maxUses?: number;
  requireLinuxdo?: boolean;
  minTrustLevel?: number;
  onePerBatchPerUser?: boolean;
  expiresInDays?: number | null;
}

/**
 * 批量生成 CDK / 邀请码并持久化，默认 codeType='both' 兼容注册与登录后兑换双场景
 */
export async function generateCdkBatch(
  store: AccountStore,
  options: GenerateCdkBatchOptions,
): Promise<{ batchId: string; batchName: string; codes: string[]; records: CdkCode[] }> {
  const count = Math.min(Math.max(1, Math.trunc(options.count)), 500);
  const batchName = options.batchName.trim() || 'CDK Batch';
  const slug =
    batchName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 24) || 'batch';
  const batchId = `${slug}-${Date.now().toString(36)}-${generateRandomSegment(4).toLowerCase()}`;

  const now = Date.now();
  const expiresAt =
    options.expiresInDays && options.expiresInDays > 0
      ? now + Math.trunc(options.expiresInDays) * 86_400_000
      : null;

  const codeSet = new Set<string>();
  while (codeSet.size < count) {
    codeSet.add(generateSingleCdkString(options.prefix || 'ACE'));
  }

  const records: CdkCode[] = Array.from(codeSet).map((code) => ({
    code,
    batchId,
    batchName,
    codeType: options.codeType ?? 'both',
    grantProjects: Math.max(0, Math.trunc(options.grantProjects ?? 0)),
    grantApiTokens: Math.max(0, Math.trunc(options.grantApiTokens ?? 0)),
    grantCredits: Math.max(0, Math.trunc(options.grantCredits ?? 0)),
    maxUses: Math.max(1, Math.trunc(options.maxUses ?? 1)),
    usedCount: 0,
    requireLinuxdo: Boolean(options.requireLinuxdo),
    minTrustLevel: Math.min(4, Math.max(0, Math.trunc(options.minTrustLevel ?? 0))),
    onePerBatchPerUser: options.onePerBatchPerUser ?? true,
    isActive: true,
    expiresAt,
    createdAt: now,
  }));

  await store.insertCdkCodes(records);
  return {
    batchId,
    batchName,
    codes: records.map((r) => r.code),
    records,
  };
}

/**
 * 导出批次中尚未核销的有效兑换码：
 * - txt: 一行一码（可直接粘贴至 https://cdk.linux.do 项目的批量导入框）
 * - csv: 含批次与配额元数据，便于归档对账
 */
export async function exportCdkBatch(
  store: AccountStore,
  batchId: string | undefined,
  format: 'txt' | 'csv' = 'txt',
): Promise<string> {
  const codes = await store.listCdkCodes({ batchId, onlyUnused: true });
  if (format === 'txt') {
    return codes.map((c) => c.code).join('\n');
  }

  const header =
    'code,batch_id,batch_name,code_type,grant_projects,grant_api_tokens,grant_credits,max_uses,used_count,require_linuxdo,min_trust_level,expires_at';
  const lines = codes.map((c) =>
    [
      c.code,
      c.batchId,
      `"${c.batchName.replace(/"/g, '""')}"`,
      c.codeType,
      c.grantProjects,
      c.grantApiTokens,
      c.grantCredits,
      c.maxUses,
      c.usedCount,
      c.requireLinuxdo,
      c.minTrustLevel,
      c.expiresAt ?? '',
    ].join(','),
  );
  return [header, ...lines].join('\n');
}

// 进程内单码串行锁，配合数据库乐观锁杜绝并发重入双花
const inFlightRedemptions = new Map<string, Promise<unknown>>();

async function withCodeLock<T>(code: string, fn: () => Promise<T>): Promise<T> {
  const key = code.trim().toUpperCase();
  const prev = inFlightRedemptions.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  inFlightRedemptions.set(
    key,
    next.then(
      () => undefined,
      () => undefined,
    ),
  );
  return next;
}

/**
 * 已登录账户核销 CDK 兑换码并原子累加项目/API Key/查询额度
 */
export async function redeemCdkForAccount(
  store: AccountStore,
  accountId: string,
  rawCode: string,
): Promise<RedeemCdkAtomicResult> {
  const code = rawCode.trim().toUpperCase();
  if (!code) {
    return { ok: false, reason: 'CDK_NOT_FOUND' };
  }
  return withCodeLock(code, () =>
    store.redeemCdkAtomic({
      code,
      accountId,
      forRegistration: false,
    }),
  );
}

export interface RegisterWithInviteInput extends CreateAccountInput {
  inviteCode?: string | null;
}

/**
 * 注册新账户（根据系统配置决定是否强制要求邀请码，并将邀请码奖励叠加到默认 5 项目配额之上）
 */
export async function registerAccountWithOptionalInvite(
  store: AccountStore,
  input: RegisterWithInviteInput,
): Promise<Account> {
  const settings = await store.getSystemSettings();
  if (!settings.registrationEnabled) {
    throw new Error('REGISTRATION_DISABLED');
  }

  const inviteCode = input.inviteCode?.trim().toUpperCase() || null;
  if (settings.inviteRequired && !inviteCode) {
    throw new Error('INVITE_CODE_REQUIRED');
  }

  // 先预检邮箱 / Linux.do ID 唯一性，避免因账号重复误消耗单次邀请码
  if (input.email) {
    const existing = await store.getAccountByEmail(input.email);
    if (existing) throw new Error('EMAIL_ALREADY_EXISTS');
  }
  if (input.linuxdoId) {
    const existingLd = await store.getAccountByLinuxDoId(input.linuxdoId);
    if (existingLd) throw new Error('LINUXDO_ID_ALREADY_EXISTS');
  }

  if (!inviteCode) {
    return store.createAccount({
      ...input,
      maxProjects: input.maxProjects ?? settings.defaultMaxProjects,
      maxApiTokens: input.maxApiTokens ?? settings.defaultMaxApiTokens,
      queryCredits: input.queryCredits ?? settings.defaultQueryCredits,
    });
  }

  return withCodeLock(inviteCode, async () => {
    const redeemed = await store.redeemCdkAtomic({
      code: inviteCode,
      forRegistration: true,
      linuxdoId: input.linuxdoId ?? null,
      linuxdoTrustLevel: input.linuxdoTrustLevel ?? 0,
    });
    if (!redeemed.ok || !redeemed.cdk) {
      throw new Error(redeemed.reason || 'CDK_INVALID');
    }

    const cdk = redeemed.cdk;
    const baseProjects = input.maxProjects ?? settings.defaultMaxProjects;
    const baseTokens = input.maxApiTokens ?? settings.defaultMaxApiTokens;
    const baseCredits = input.queryCredits ?? settings.defaultQueryCredits;

    const created = await store.createAccount({
      ...input,
      invitedByCode: cdk.code,
      maxProjects: baseProjects === -1 ? -1 : baseProjects + cdk.grantProjects,
      maxApiTokens: baseTokens === -1 ? -1 : baseTokens + cdk.grantApiTokens,
      queryCredits: baseCredits === -1 ? -1 : baseCredits + cdk.grantCredits,
    });

    await store.recordRegistrationRedemption({
      code: cdk.code,
      batchId: cdk.batchId,
      accountId: created.id,
      linuxdoId: created.linuxdoId,
    });

    return created;
  });
}
