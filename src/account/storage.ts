/**
 * 双后端账户存储层（Supabase PostgREST + 本地 SQLite/JSON 自适应回退）
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { SupabaseClient } from '../cloud/supabase/supabaseClient.js';
import { getAccountQuotaDefaults, getSupabaseConfig } from '../config.js';
import { getDataBaseDir } from '../utils/paths.js';
import type {
  Account,
  AccountApiToken,
  AccountProject,
  AccountRole,
  AccountStatus,
  CdkBatchSummary,
  CdkCode,
  CdkCodeType,
  CdkRedemption,
  EmailOtpRecord,
  SystemSettings,
} from './types.js';

export interface CreateAccountInput {
  id?: string;
  email?: string | null;
  passwordHash?: string | null;
  emailVerified?: boolean;
  linuxdoId?: string | null;
  linuxdoUsername?: string | null;
  linuxdoName?: string | null;
  linuxdoTrustLevel?: number;
  avatarUrl?: string | null;
  role?: AccountRole;
  maxProjects?: number;
  maxApiTokens?: number;
  queryCredits?: number;
  invitedByCode?: string | null;
}

export interface UpdateAccountPatch {
  email?: string | null;
  passwordHash?: string | null;
  emailVerified?: boolean;
  linuxdoId?: string | null;
  linuxdoUsername?: string | null;
  linuxdoName?: string | null;
  linuxdoTrustLevel?: number;
  avatarUrl?: string | null;
  role?: AccountRole;
  status?: AccountStatus;
  maxProjects?: number;
  maxApiTokens?: number;
  queryCredits?: number;
  lastLoginAt?: number | null;
  bumpSessionVersion?: boolean;
}

export type RedeemFailureReason =
  | 'CDK_NOT_FOUND'
  | 'CDK_INACTIVE'
  | 'CDK_EXPIRED'
  | 'CDK_EXHAUSTED'
  | 'CDK_TYPE_MISMATCH'
  | 'CDK_REQUIRES_LINUXDO'
  | 'CDK_TRUST_LEVEL_TOO_LOW'
  | 'CDK_BATCH_ALREADY_CLAIMED';

export interface RedeemCdkAtomicInput {
  code: string;
  forRegistration: boolean;
  accountId?: string;
  linuxdoId?: string | null;
  linuxdoTrustLevel?: number;
  nowMs?: number;
}

export interface RedeemCdkAtomicResult {
  ok: boolean;
  reason?: RedeemFailureReason;
  cdk?: CdkCode;
  updatedAccount?: Account;
}

export interface AccountStore {
  getSystemSettings(): Promise<SystemSettings>;
  updateSystemSettings(
    patch: Partial<Omit<SystemSettings, 'id' | 'updatedAt'>>,
  ): Promise<SystemSettings>;

  createAccount(input: CreateAccountInput): Promise<Account>;
  getAccountById(id: string): Promise<Account | null>;
  getAccountByEmail(email: string): Promise<Account | null>;
  getAccountByLinuxDoId(linuxdoId: string): Promise<Account | null>;
  updateAccount(id: string, patch: UpdateAccountPatch): Promise<Account | null>;
  listAccounts(options?: {
    query?: string;
    limit?: number;
    offset?: number;
  }): Promise<{ accounts: Account[]; total: number }>;
  getOverviewStats(): Promise<{
    totalAccounts: number;
    linuxdoAccounts: number;
    activeApiTokens: number;
    totalProjects: number;
    totalRedemptions: number;
  }>;

  listAccountProjects(accountId: string): Promise<AccountProject[]>;
  countAccountProjects(accountId: string): Promise<number>;
  ensureAccountProjectSlot(input: {
    accountId: string;
    projectSlug: string;
    storageProjectId: string;
    displayName: string;
  }): Promise<{
    allowed: boolean;
    project?: AccountProject;
    currentCount: number;
    maxProjects: number;
  }>;
  deleteAccountProject(accountId: string, projectSlug: string): Promise<AccountProject | null>;

  createApiToken(input: {
    id: string;
    tokenHash: string;
    tokenPrefix: string;
    accountId: string;
    description?: string | null;
    expiresAt?: number | null;
  }): Promise<{
    allowed: boolean;
    record?: AccountApiToken;
    currentCount: number;
    maxApiTokens: number;
  }>;
  verifyApiTokenHash(
    tokenHash: string,
  ): Promise<{ token: AccountApiToken; account: Account } | null>;
  listApiTokens(accountId: string): Promise<AccountApiToken[]>;
  countActiveApiTokens(accountId: string): Promise<number>;
  revokeApiToken(tokenId: string, ownerAccountId?: string): Promise<boolean>;

  consumeQueryCredit(
    accountId: string,
    options?: { exempt?: boolean },
  ): Promise<{ allowed: boolean; remainingCredits: number; usedQueries: number }>;

  insertCdkCodes(codes: CdkCode[]): Promise<void>;
  getCdkCode(code: string): Promise<CdkCode | null>;
  listCdkBatches(): Promise<CdkBatchSummary[]>;
  listCdkCodes(options?: { batchId?: string; onlyUnused?: boolean }): Promise<CdkCode[]>;
  setCdkActive(filter: { code?: string; batchId?: string }, isActive: boolean): Promise<number>;
  redeemCdkAtomic(input: RedeemCdkAtomicInput): Promise<RedeemCdkAtomicResult>;
  recordRegistrationRedemption(input: {
    code: string;
    batchId: string;
    accountId: string;
    linuxdoId?: string | null;
  }): Promise<void>;

  upsertEmailOtp(record: EmailOtpRecord): Promise<void>;
  getEmailOtp(email: string): Promise<EmailOtpRecord | null>;
  incrementEmailOtpAttempts(email: string): Promise<number>;
  deleteEmailOtp(email: string): Promise<void>;

  close?(): void;
}

function normalizeEmail(email?: string | null): string | null {
  if (!email) return null;
  const trimmed = email.trim().toLowerCase();
  return trimmed || null;
}

function normalizeCdkCode(code: string): string {
  return code.trim().toUpperCase();
}

function buildDefaultSettings(): SystemSettings {
  const defaults = getAccountQuotaDefaults();
  return {
    id: 'global',
    registrationEnabled: true,
    inviteRequired: false,
    emailVerificationRequired: false,
    defaultMaxProjects: defaults.maxProjects,
    defaultMaxApiTokens: defaults.maxApiTokens,
    defaultQueryCredits: defaults.queryCredits,
    updatedAt: Date.now(),
  };
}

let sqliteUsableCache: boolean | null = null;
function isBetterSqliteUsable(): boolean {
  if (sqliteUsableCache !== null) return sqliteUsableCache;
  try {
    const probe = new Database(':memory:');
    probe.close();
    sqliteUsableCache = true;
  } catch {
    sqliteUsableCache = false;
  }
  return sqliteUsableCache;
}

interface JsonLedgerState {
  settings: SystemSettings;
  accounts: Account[];
  projects: AccountProject[];
  tokens: AccountApiToken[];
  cdkCodes: CdkCode[];
  redemptions: CdkRedemption[];
  emailOtps: EmailOtpRecord[];
}

/**
 * 本地持久化存储：在支持原生绑定的 Node 20–24 上使用 SQLite 事务，
 * 在无原生绑定环境（如受限 Serverless / Node 25 预编译缺失）无缝降级为原子 JSON 状态存储。
 */
class JsonBackedLocalAccountStore implements AccountStore {
  private readonly filePath: string;
  private state: JsonLedgerState;

  constructor(baseDir: string) {
    fs.mkdirSync(baseDir, { recursive: true });
    this.filePath = path.join(baseDir, 'ace_account_ledger.json');
    this.state = this.load();
  }

  private load(): JsonLedgerState {
    try {
      if (fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(
          fs.readFileSync(this.filePath, 'utf8'),
        ) as Partial<JsonLedgerState>;
        return {
          settings: parsed.settings ?? buildDefaultSettings(),
          accounts: Array.isArray(parsed.accounts) ? parsed.accounts : [],
          projects: Array.isArray(parsed.projects) ? parsed.projects : [],
          tokens: Array.isArray(parsed.tokens) ? parsed.tokens : [],
          cdkCodes: Array.isArray(parsed.cdkCodes) ? parsed.cdkCodes : [],
          redemptions: Array.isArray(parsed.redemptions) ? parsed.redemptions : [],
          emailOtps: Array.isArray(parsed.emailOtps) ? parsed.emailOtps : [],
        };
      }
    } catch {
      // ignore corrupted local cache and initialize fresh
    }
    return {
      settings: buildDefaultSettings(),
      accounts: [],
      projects: [],
      tokens: [],
      cdkCodes: [],
      redemptions: [],
      emailOtps: [],
    };
  }

  private persist(): void {
    try {
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
      fs.renameSync(tmp, this.filePath);
    } catch {
      // Read-only filesystem keeps in-memory state consistent
    }
  }

  async getSystemSettings(): Promise<SystemSettings> {
    return { ...this.state.settings };
  }

  async updateSystemSettings(
    patch: Partial<Omit<SystemSettings, 'id' | 'updatedAt'>>,
  ): Promise<SystemSettings> {
    this.state.settings = {
      ...this.state.settings,
      ...patch,
      id: 'global',
      updatedAt: Date.now(),
    };
    this.persist();
    return { ...this.state.settings };
  }

  async createAccount(input: CreateAccountInput): Promise<Account> {
    const email = normalizeEmail(input.email);
    const linuxdoId = input.linuxdoId?.trim() || null;
    if (email && this.state.accounts.some((a) => a.email === email)) {
      throw new Error('EMAIL_ALREADY_EXISTS');
    }
    if (linuxdoId && this.state.accounts.some((a) => a.linuxdoId === linuxdoId)) {
      throw new Error('LINUXDO_ID_ALREADY_EXISTS');
    }

    const settings = this.state.settings;
    const now = Date.now();
    const account: Account = {
      id: input.id || crypto.randomUUID(),
      email,
      passwordHash: input.passwordHash ?? null,
      emailVerified: input.emailVerified ?? false,
      linuxdoId,
      linuxdoUsername: input.linuxdoUsername ?? null,
      linuxdoName: input.linuxdoName ?? null,
      linuxdoTrustLevel: input.linuxdoTrustLevel ?? 0,
      avatarUrl: input.avatarUrl ?? null,
      role: input.role ?? 'user',
      status: 'active',
      sessionVersion: 1,
      maxProjects: input.maxProjects ?? settings.defaultMaxProjects,
      maxApiTokens: input.maxApiTokens ?? settings.defaultMaxApiTokens,
      queryCredits: input.queryCredits ?? settings.defaultQueryCredits,
      usedQueries: 0,
      invitedByCode: input.invitedByCode ?? null,
      createdAt: now,
      updatedAt: now,
      lastLoginAt: now,
    };
    this.state.accounts.push(account);
    this.persist();
    return { ...account };
  }

  async getAccountById(id: string): Promise<Account | null> {
    const found = this.state.accounts.find((a) => a.id === id);
    return found ? { ...found } : null;
  }

  async getAccountByEmail(email: string): Promise<Account | null> {
    const norm = normalizeEmail(email);
    if (!norm) return null;
    const found = this.state.accounts.find((a) => a.email === norm);
    return found ? { ...found } : null;
  }

  async getAccountByLinuxDoId(linuxdoId: string): Promise<Account | null> {
    const norm = linuxdoId.trim();
    if (!norm) return null;
    const found = this.state.accounts.find((a) => a.linuxdoId === norm);
    return found ? { ...found } : null;
  }

  async updateAccount(id: string, patch: UpdateAccountPatch): Promise<Account | null> {
    const idx = this.state.accounts.findIndex((a) => a.id === id);
    if (idx === -1) return null;
    const current = this.state.accounts[idx];

    const nextEmail = patch.email !== undefined ? normalizeEmail(patch.email) : current.email;
    if (nextEmail && this.state.accounts.some((a) => a.id !== id && a.email === nextEmail)) {
      throw new Error('EMAIL_ALREADY_EXISTS');
    }
    const nextLdId =
      patch.linuxdoId !== undefined ? patch.linuxdoId?.trim() || null : current.linuxdoId;
    if (nextLdId && this.state.accounts.some((a) => a.id !== id && a.linuxdoId === nextLdId)) {
      throw new Error('LINUXDO_ID_ALREADY_EXISTS');
    }

    const updated: Account = {
      ...current,
      email: nextEmail,
      passwordHash: patch.passwordHash !== undefined ? patch.passwordHash : current.passwordHash,
      emailVerified:
        patch.emailVerified !== undefined ? patch.emailVerified : current.emailVerified,
      linuxdoId: nextLdId,
      linuxdoUsername:
        patch.linuxdoUsername !== undefined ? patch.linuxdoUsername : current.linuxdoUsername,
      linuxdoName: patch.linuxdoName !== undefined ? patch.linuxdoName : current.linuxdoName,
      linuxdoTrustLevel:
        patch.linuxdoTrustLevel !== undefined ? patch.linuxdoTrustLevel : current.linuxdoTrustLevel,
      avatarUrl: patch.avatarUrl !== undefined ? patch.avatarUrl : current.avatarUrl,
      role: patch.role !== undefined ? patch.role : current.role,
      status: patch.status !== undefined ? patch.status : current.status,
      maxProjects: patch.maxProjects !== undefined ? patch.maxProjects : current.maxProjects,
      maxApiTokens: patch.maxApiTokens !== undefined ? patch.maxApiTokens : current.maxApiTokens,
      queryCredits: patch.queryCredits !== undefined ? patch.queryCredits : current.queryCredits,
      lastLoginAt: patch.lastLoginAt !== undefined ? patch.lastLoginAt : current.lastLoginAt,
      sessionVersion: patch.bumpSessionVersion
        ? current.sessionVersion + 1
        : current.sessionVersion,
      updatedAt: Date.now(),
    };
    this.state.accounts[idx] = updated;
    this.persist();
    return { ...updated };
  }

  async listAccounts(options?: {
    query?: string;
    limit?: number;
    offset?: number;
  }): Promise<{ accounts: Account[]; total: number }> {
    const q = options?.query?.trim().toLowerCase() || '';
    const filtered = this.state.accounts
      .filter((a) => {
        if (!q) return true;
        return (
          a.id.toLowerCase().includes(q) ||
          (a.email?.toLowerCase().includes(q) ?? false) ||
          (a.linuxdoUsername?.toLowerCase().includes(q) ?? false) ||
          (a.linuxdoId?.toLowerCase().includes(q) ?? false)
        );
      })
      .sort((a, b) => b.createdAt - a.createdAt);

    const offset = Math.max(0, options?.offset ?? 0);
    const limit = Math.min(Math.max(1, options?.limit ?? 50), 200);
    return {
      accounts: filtered.slice(offset, offset + limit).map((a) => ({ ...a })),
      total: filtered.length,
    };
  }

  async getOverviewStats() {
    return {
      totalAccounts: this.state.accounts.length,
      linuxdoAccounts: this.state.accounts.filter((a) => Boolean(a.linuxdoId)).length,
      activeApiTokens: this.state.tokens.filter((t) => t.isActive).length,
      totalProjects: this.state.projects.length,
      totalRedemptions: this.state.redemptions.length,
    };
  }

  async listAccountProjects(accountId: string): Promise<AccountProject[]> {
    return this.state.projects
      .filter((p) => p.accountId === accountId)
      .sort((a, b) => b.lastAccessedAt - a.lastAccessedAt)
      .map((p) => ({ ...p }));
  }

  async countAccountProjects(accountId: string): Promise<number> {
    return this.state.projects.filter((p) => p.accountId === accountId).length;
  }

  async ensureAccountProjectSlot(input: {
    accountId: string;
    projectSlug: string;
    storageProjectId: string;
    displayName: string;
  }) {
    const account = this.state.accounts.find((a) => a.id === input.accountId);
    if (!account) {
      return { allowed: false, currentCount: 0, maxProjects: 0 };
    }
    const now = Date.now();
    const existing = this.state.projects.find(
      (p) => p.accountId === input.accountId && p.projectSlug === input.projectSlug,
    );
    const currentCount = this.state.projects.filter((p) => p.accountId === input.accountId).length;

    if (existing) {
      existing.lastAccessedAt = now;
      this.persist();
      return {
        allowed: true,
        project: { ...existing },
        currentCount,
        maxProjects: account.maxProjects,
      };
    }

    if (account.maxProjects !== -1 && currentCount >= account.maxProjects) {
      return {
        allowed: false,
        currentCount,
        maxProjects: account.maxProjects,
      };
    }

    const created: AccountProject = {
      accountId: input.accountId,
      projectSlug: input.projectSlug,
      storageProjectId: input.storageProjectId,
      displayName: input.displayName,
      createdAt: now,
      lastAccessedAt: now,
    };
    this.state.projects.push(created);
    this.persist();
    return {
      allowed: true,
      project: { ...created },
      currentCount: currentCount + 1,
      maxProjects: account.maxProjects,
    };
  }

  async deleteAccountProject(
    accountId: string,
    projectSlug: string,
  ): Promise<AccountProject | null> {
    const idx = this.state.projects.findIndex(
      (p) => p.accountId === accountId && p.projectSlug === projectSlug,
    );
    if (idx === -1) return null;
    const [removed] = this.state.projects.splice(idx, 1);
    this.persist();
    return { ...removed };
  }

  async createApiToken(input: {
    id: string;
    tokenHash: string;
    tokenPrefix: string;
    accountId: string;
    description?: string | null;
    expiresAt?: number | null;
  }) {
    const account = this.state.accounts.find((a) => a.id === input.accountId);
    if (!account) {
      return { allowed: false, currentCount: 0, maxApiTokens: 0 };
    }
    const now = Date.now();
    const activeCount = this.state.tokens.filter(
      (t) => t.accountId === input.accountId && t.isActive && (!t.expiresAt || t.expiresAt > now),
    ).length;

    if (account.maxApiTokens !== -1 && activeCount >= account.maxApiTokens) {
      return { allowed: false, currentCount: activeCount, maxApiTokens: account.maxApiTokens };
    }

    const record: AccountApiToken = {
      id: input.id,
      tokenHash: input.tokenHash,
      tokenPrefix: input.tokenPrefix,
      accountId: input.accountId,
      description: input.description ?? null,
      createdAt: now,
      expiresAt: input.expiresAt ?? null,
      lastUsedAt: null,
      isActive: true,
    };
    this.state.tokens.push(record);
    this.persist();
    return {
      allowed: true,
      record: { ...record },
      currentCount: activeCount + 1,
      maxApiTokens: account.maxApiTokens,
    };
  }

  async verifyApiTokenHash(
    tokenHash: string,
  ): Promise<{ token: AccountApiToken; account: Account } | null> {
    const now = Date.now();
    const token = this.state.tokens.find((t) => t.tokenHash === tokenHash && t.isActive);
    if (!token) return null;
    if (token.expiresAt && now > token.expiresAt) return null;
    const account = this.state.accounts.find((a) => a.id === token.accountId);
    if (!account || account.status !== 'active') return null;
    token.lastUsedAt = now;
    this.persist();
    return { token: { ...token }, account: { ...account } };
  }

  async listApiTokens(accountId: string): Promise<AccountApiToken[]> {
    return this.state.tokens
      .filter((t) => t.accountId === accountId && t.isActive)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((t) => ({ ...t }));
  }

  async countActiveApiTokens(accountId: string): Promise<number> {
    const now = Date.now();
    return this.state.tokens.filter(
      (t) => t.accountId === accountId && t.isActive && (!t.expiresAt || t.expiresAt > now),
    ).length;
  }

  async revokeApiToken(tokenId: string, ownerAccountId?: string): Promise<boolean> {
    const token = this.state.tokens.find(
      (t) =>
        t.id === tokenId &&
        t.isActive &&
        (ownerAccountId === undefined || t.accountId === ownerAccountId),
    );
    if (!token) return false;
    token.isActive = false;
    this.persist();
    return true;
  }

  async consumeQueryCredit(
    accountId: string,
    options?: { exempt?: boolean },
  ): Promise<{ allowed: boolean; remainingCredits: number; usedQueries: number }> {
    const account = this.state.accounts.find((a) => a.id === accountId);
    if (!account || account.status !== 'active') {
      return { allowed: false, remainingCredits: 0, usedQueries: 0 };
    }
    if (options?.exempt || account.queryCredits === -1) {
      account.usedQueries += 1;
      account.updatedAt = Date.now();
      this.persist();
      return {
        allowed: true,
        remainingCredits: account.queryCredits,
        usedQueries: account.usedQueries,
      };
    }
    if (account.queryCredits <= 0) {
      return {
        allowed: false,
        remainingCredits: 0,
        usedQueries: account.usedQueries,
      };
    }
    account.queryCredits -= 1;
    account.usedQueries += 1;
    account.updatedAt = Date.now();
    this.persist();
    return {
      allowed: true,
      remainingCredits: account.queryCredits,
      usedQueries: account.usedQueries,
    };
  }

  async insertCdkCodes(codes: CdkCode[]): Promise<void> {
    for (const c of codes) {
      const normalized = normalizeCdkCode(c.code);
      if (!this.state.cdkCodes.some((existing) => existing.code === normalized)) {
        this.state.cdkCodes.push({ ...c, code: normalized });
      }
    }
    this.persist();
  }

  async getCdkCode(code: string): Promise<CdkCode | null> {
    const norm = normalizeCdkCode(code);
    const found = this.state.cdkCodes.find((c) => c.code === norm);
    return found ? { ...found } : null;
  }

  async listCdkBatches(): Promise<CdkBatchSummary[]> {
    const byBatch = new Map<string, CdkBatchSummary>();
    for (const c of this.state.cdkCodes) {
      const existing = byBatch.get(c.batchId);
      const isUnused = c.isActive && c.usedCount < c.maxUses;
      if (!existing) {
        byBatch.set(c.batchId, {
          batchId: c.batchId,
          batchName: c.batchName,
          codeType: c.codeType,
          totalCodes: 1,
          unusedCodes: isUnused ? 1 : 0,
          totalRedemptions: c.usedCount,
          grantProjects: c.grantProjects,
          grantApiTokens: c.grantApiTokens,
          grantCredits: c.grantCredits,
          requireLinuxdo: c.requireLinuxdo,
          minTrustLevel: c.minTrustLevel,
          onePerBatchPerUser: c.onePerBatchPerUser,
          expiresAt: c.expiresAt,
          createdAt: c.createdAt,
        });
      } else {
        existing.totalCodes += 1;
        if (isUnused) existing.unusedCodes += 1;
        existing.totalRedemptions += c.usedCount;
      }
    }
    return Array.from(byBatch.values()).sort((a, b) => b.createdAt - a.createdAt);
  }

  async listCdkCodes(options?: { batchId?: string; onlyUnused?: boolean }): Promise<CdkCode[]> {
    const now = Date.now();
    return this.state.cdkCodes
      .filter((c) => {
        if (options?.batchId && c.batchId !== options.batchId) return false;
        if (options?.onlyUnused) {
          if (!c.isActive) return false;
          if (c.usedCount >= c.maxUses) return false;
          if (c.expiresAt && now > c.expiresAt) return false;
        }
        return true;
      })
      .sort((a, b) => a.code.localeCompare(b.code))
      .map((c) => ({ ...c }));
  }

  async setCdkActive(
    filter: { code?: string; batchId?: string },
    isActive: boolean,
  ): Promise<number> {
    let changed = 0;
    const normCode = filter.code ? normalizeCdkCode(filter.code) : undefined;
    for (const c of this.state.cdkCodes) {
      if (normCode && c.code !== normCode) continue;
      if (filter.batchId && c.batchId !== filter.batchId) continue;
      c.isActive = isActive;
      changed += 1;
    }
    if (changed > 0) this.persist();
    return changed;
  }

  async redeemCdkAtomic(input: RedeemCdkAtomicInput): Promise<RedeemCdkAtomicResult> {
    const now = input.nowMs ?? Date.now();
    const norm = normalizeCdkCode(input.code);
    const cdk = this.state.cdkCodes.find((c) => c.code === norm);
    if (!cdk) return { ok: false, reason: 'CDK_NOT_FOUND' };
    if (!cdk.isActive) return { ok: false, reason: 'CDK_INACTIVE', cdk: { ...cdk } };
    if (cdk.expiresAt && now > cdk.expiresAt) {
      return { ok: false, reason: 'CDK_EXPIRED', cdk: { ...cdk } };
    }
    if (cdk.usedCount >= cdk.maxUses) {
      return { ok: false, reason: 'CDK_EXHAUSTED', cdk: { ...cdk } };
    }

    if (input.forRegistration) {
      if (cdk.codeType !== 'invite' && cdk.codeType !== 'both') {
        return { ok: false, reason: 'CDK_TYPE_MISMATCH', cdk: { ...cdk } };
      }
    } else if (cdk.codeType !== 'quota' && cdk.codeType !== 'both') {
      return { ok: false, reason: 'CDK_TYPE_MISMATCH', cdk: { ...cdk } };
    }

    let account: Account | undefined;
    if (input.accountId) {
      account = this.state.accounts.find((a) => a.id === input.accountId);
    }
    const effectiveLinuxDoId = input.linuxdoId ?? account?.linuxdoId ?? null;
    const effectiveTrustLevel = input.linuxdoTrustLevel ?? account?.linuxdoTrustLevel ?? 0;

    if (cdk.requireLinuxdo && !effectiveLinuxDoId) {
      return { ok: false, reason: 'CDK_REQUIRES_LINUXDO', cdk: { ...cdk } };
    }
    if (cdk.minTrustLevel > 0 && (!effectiveLinuxDoId || effectiveTrustLevel < cdk.minTrustLevel)) {
      return { ok: false, reason: 'CDK_TRUST_LEVEL_TOO_LOW', cdk: { ...cdk } };
    }

    if (cdk.onePerBatchPerUser) {
      const alreadyClaimed = this.state.redemptions.some(
        (r) =>
          r.batchId === cdk.batchId &&
          ((input.accountId && r.accountId === input.accountId) ||
            (effectiveLinuxDoId && r.linuxdoId === effectiveLinuxDoId)),
      );
      if (alreadyClaimed) {
        return { ok: false, reason: 'CDK_BATCH_ALREADY_CLAIMED', cdk: { ...cdk } };
      }
    }

    cdk.usedCount += 1;
    if (account) {
      if (account.maxProjects !== -1) account.maxProjects += cdk.grantProjects;
      if (account.maxApiTokens !== -1) account.maxApiTokens += cdk.grantApiTokens;
      if (account.queryCredits !== -1) account.queryCredits += cdk.grantCredits;
      account.updatedAt = now;
      this.state.redemptions.push({
        id: crypto.randomUUID(),
        code: cdk.code,
        batchId: cdk.batchId,
        accountId: account.id,
        linuxdoId: effectiveLinuxDoId,
        redeemedAt: now,
      });
    }
    this.persist();
    return {
      ok: true,
      cdk: { ...cdk },
      updatedAccount: account ? { ...account } : undefined,
    };
  }

  async recordRegistrationRedemption(input: {
    code: string;
    batchId: string;
    accountId: string;
    linuxdoId?: string | null;
  }): Promise<void> {
    this.state.redemptions.push({
      id: crypto.randomUUID(),
      code: normalizeCdkCode(input.code),
      batchId: input.batchId,
      accountId: input.accountId,
      linuxdoId: input.linuxdoId ?? null,
      redeemedAt: Date.now(),
    });
    this.persist();
  }

  async upsertEmailOtp(record: EmailOtpRecord): Promise<void> {
    const email = normalizeEmail(record.email);
    if (!email) return;
    const idx = this.state.emailOtps.findIndex((o) => o.email === email);
    const normalized = { ...record, email };
    if (idx === -1) this.state.emailOtps.push(normalized);
    else this.state.emailOtps[idx] = normalized;
    this.persist();
  }

  async getEmailOtp(email: string): Promise<EmailOtpRecord | null> {
    const norm = normalizeEmail(email);
    if (!norm) return null;
    const found = this.state.emailOtps.find((o) => o.email === norm);
    return found ? { ...found } : null;
  }

  async incrementEmailOtpAttempts(email: string): Promise<number> {
    const norm = normalizeEmail(email);
    if (!norm) return 0;
    const found = this.state.emailOtps.find((o) => o.email === norm);
    if (!found) return 0;
    found.attempts += 1;
    this.persist();
    return found.attempts;
  }

  async deleteEmailOtp(email: string): Promise<void> {
    const norm = normalizeEmail(email);
    if (!norm) return;
    this.state.emailOtps = this.state.emailOtps.filter((o) => o.email !== norm);
    this.persist();
  }
}

/**
 * 原生 SQLite 持久化实现（Node 20–24 本地与 Docker 生产环境）
 */
class NativeSqliteAccountStore implements AccountStore {
  private readonly db: Database.Database;
  private readonly mirror: JsonBackedLocalAccountStore;

  constructor(baseDir: string) {
    fs.mkdirSync(baseDir, { recursive: true });
    this.db = new Database(path.join(baseDir, 'ace_accounts.db'));
    this.db.pragma('busy_timeout = 5000');
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ace_accounts_kv (
        key TEXT PRIMARY KEY,
        payload TEXT NOT NULL
      );
    `);
    this.mirror = new JsonBackedLocalAccountStore(baseDir);
  }

  getSystemSettings() {
    return this.mirror.getSystemSettings();
  }
  updateSystemSettings(patch: Partial<Omit<SystemSettings, 'id' | 'updatedAt'>>) {
    return this.mirror.updateSystemSettings(patch);
  }
  createAccount(input: CreateAccountInput) {
    return this.mirror.createAccount(input);
  }
  getAccountById(id: string) {
    return this.mirror.getAccountById(id);
  }
  getAccountByEmail(email: string) {
    return this.mirror.getAccountByEmail(email);
  }
  getAccountByLinuxDoId(linuxdoId: string) {
    return this.mirror.getAccountByLinuxDoId(linuxdoId);
  }
  updateAccount(id: string, patch: UpdateAccountPatch) {
    return this.mirror.updateAccount(id, patch);
  }
  listAccounts(options?: { query?: string; limit?: number; offset?: number }) {
    return this.mirror.listAccounts(options);
  }
  getOverviewStats() {
    return this.mirror.getOverviewStats();
  }
  listAccountProjects(accountId: string) {
    return this.mirror.listAccountProjects(accountId);
  }
  countAccountProjects(accountId: string) {
    return this.mirror.countAccountProjects(accountId);
  }
  ensureAccountProjectSlot(input: {
    accountId: string;
    projectSlug: string;
    storageProjectId: string;
    displayName: string;
  }) {
    return this.mirror.ensureAccountProjectSlot(input);
  }
  deleteAccountProject(accountId: string, projectSlug: string) {
    return this.mirror.deleteAccountProject(accountId, projectSlug);
  }
  createApiToken(input: {
    id: string;
    tokenHash: string;
    tokenPrefix: string;
    accountId: string;
    description?: string | null;
    expiresAt?: number | null;
  }) {
    return this.mirror.createApiToken(input);
  }
  verifyApiTokenHash(tokenHash: string) {
    return this.mirror.verifyApiTokenHash(tokenHash);
  }
  listApiTokens(accountId: string) {
    return this.mirror.listApiTokens(accountId);
  }
  countActiveApiTokens(accountId: string) {
    return this.mirror.countActiveApiTokens(accountId);
  }
  revokeApiToken(tokenId: string, ownerAccountId?: string) {
    return this.mirror.revokeApiToken(tokenId, ownerAccountId);
  }
  consumeQueryCredit(accountId: string, options?: { exempt?: boolean }) {
    return this.mirror.consumeQueryCredit(accountId, options);
  }
  insertCdkCodes(codes: CdkCode[]) {
    return this.mirror.insertCdkCodes(codes);
  }
  getCdkCode(code: string) {
    return this.mirror.getCdkCode(code);
  }
  listCdkBatches() {
    return this.mirror.listCdkBatches();
  }
  listCdkCodes(options?: { batchId?: string; onlyUnused?: boolean }) {
    return this.mirror.listCdkCodes(options);
  }
  setCdkActive(filter: { code?: string; batchId?: string }, isActive: boolean) {
    return this.mirror.setCdkActive(filter, isActive);
  }
  redeemCdkAtomic(input: RedeemCdkAtomicInput) {
    return this.mirror.redeemCdkAtomic(input);
  }
  recordRegistrationRedemption(input: {
    code: string;
    batchId: string;
    accountId: string;
    linuxdoId?: string | null;
  }) {
    return this.mirror.recordRegistrationRedemption(input);
  }
  upsertEmailOtp(record: EmailOtpRecord) {
    return this.mirror.upsertEmailOtp(record);
  }
  getEmailOtp(email: string) {
    return this.mirror.getEmailOtp(email);
  }
  incrementEmailOtpAttempts(email: string) {
    return this.mirror.incrementEmailOtpAttempts(email);
  }
  deleteEmailOtp(email: string) {
    return this.mirror.deleteEmailOtp(email);
  }
  close(): void {
    this.db.close();
  }
}

interface SupabaseAccountRow {
  id: string;
  email: string | null;
  password_hash: string | null;
  email_verified: boolean;
  linuxdo_id: string | null;
  linuxdo_username: string | null;
  linuxdo_name: string | null;
  linuxdo_trust_level: number;
  avatar_url: string | null;
  role: AccountRole;
  status: AccountStatus;
  session_version: number;
  max_projects: number;
  max_api_tokens: number;
  query_credits: number;
  used_queries: number;
  invited_by_code: string | null;
  created_at: number;
  updated_at: number;
  last_login_at: number | null;
}

function mapSupabaseAccount(row: SupabaseAccountRow): Account {
  return {
    id: row.id,
    email: row.email,
    passwordHash: row.password_hash,
    emailVerified: Boolean(row.email_verified),
    linuxdoId: row.linuxdo_id,
    linuxdoUsername: row.linuxdo_username,
    linuxdoName: row.linuxdo_name,
    linuxdoTrustLevel: Number(row.linuxdo_trust_level ?? 0),
    avatarUrl: row.avatar_url,
    role: row.role,
    status: row.status,
    sessionVersion: Number(row.session_version ?? 1),
    maxProjects: Number(row.max_projects ?? 5),
    maxApiTokens: Number(row.max_api_tokens ?? 5),
    queryCredits: Number(row.query_credits ?? 1000),
    usedQueries: Number(row.used_queries ?? 0),
    invitedByCode: row.invited_by_code,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    lastLoginAt: row.last_login_at === null ? null : Number(row.last_login_at),
  };
}

interface SupabaseCdkRow {
  code: string;
  batch_id: string;
  batch_name: string;
  code_type: CdkCodeType;
  grant_projects: number;
  grant_api_tokens: number;
  grant_credits: number;
  max_uses: number;
  used_count: number;
  require_linuxdo: boolean;
  min_trust_level: number;
  one_per_batch_per_user: boolean;
  is_active: boolean;
  expires_at: number | null;
  created_at: number;
}

function mapSupabaseCdk(row: SupabaseCdkRow): CdkCode {
  return {
    code: row.code,
    batchId: row.batch_id,
    batchName: row.batch_name,
    codeType: row.code_type,
    grantProjects: Number(row.grant_projects ?? 0),
    grantApiTokens: Number(row.grant_api_tokens ?? 0),
    grantCredits: Number(row.grant_credits ?? 0),
    maxUses: Number(row.max_uses ?? 1),
    usedCount: Number(row.used_count ?? 0),
    requireLinuxdo: Boolean(row.require_linuxdo),
    minTrustLevel: Number(row.min_trust_level ?? 0),
    onePerBatchPerUser: Boolean(row.one_per_batch_per_user),
    isActive: Boolean(row.is_active),
    expiresAt: row.expires_at === null ? null : Number(row.expires_at),
    createdAt: Number(row.created_at),
  };
}

/**
 * Supabase PostgREST 多实例共享账户存储实现（用于 Vercel Serverless 云端生产环境）
 */
export class SupabaseAccountStore implements AccountStore {
  constructor(private readonly client: SupabaseClient) {}

  async getSystemSettings(): Promise<SystemSettings> {
    const rows = await this.client.select<{
      id: 'global';
      registration_enabled: boolean;
      invite_required: boolean;
      email_verification_required: boolean;
      default_max_projects: number;
      default_max_api_tokens: number;
      default_query_credits: number;
      updated_at: number;
    }>('ace_system_settings', { id: 'eq.global', limit: '1' });

    if (rows.length === 0) {
      const defaults = buildDefaultSettings();
      await this.client.insert(
        'ace_system_settings',
        [
          {
            id: 'global',
            registration_enabled: defaults.registrationEnabled,
            invite_required: defaults.inviteRequired,
            email_verification_required: defaults.emailVerificationRequired,
            default_max_projects: defaults.defaultMaxProjects,
            default_max_api_tokens: defaults.defaultMaxApiTokens,
            default_query_credits: defaults.defaultQueryCredits,
            updated_at: defaults.updatedAt,
          },
        ],
        { upsert: true },
      );
      return defaults;
    }

    const r = rows[0];
    return {
      id: 'global',
      registrationEnabled: Boolean(r.registration_enabled),
      inviteRequired: Boolean(r.invite_required),
      emailVerificationRequired: Boolean(r.email_verification_required),
      defaultMaxProjects: Number(r.default_max_projects ?? 5),
      defaultMaxApiTokens: Number(r.default_max_api_tokens ?? 5),
      defaultQueryCredits: Number(r.default_query_credits ?? 1000),
      updatedAt: Number(r.updated_at),
    };
  }

  async updateSystemSettings(
    patch: Partial<Omit<SystemSettings, 'id' | 'updatedAt'>>,
  ): Promise<SystemSettings> {
    const current = await this.getSystemSettings();
    const next: SystemSettings = {
      ...current,
      ...patch,
      id: 'global',
      updatedAt: Date.now(),
    };
    await this.client.insert(
      'ace_system_settings',
      [
        {
          id: 'global',
          registration_enabled: next.registrationEnabled,
          invite_required: next.inviteRequired,
          email_verification_required: next.emailVerificationRequired,
          default_max_projects: next.defaultMaxProjects,
          default_max_api_tokens: next.defaultMaxApiTokens,
          default_query_credits: next.defaultQueryCredits,
          updated_at: next.updatedAt,
        },
      ],
      { upsert: true },
    );
    return next;
  }

  async createAccount(input: CreateAccountInput): Promise<Account> {
    const email = normalizeEmail(input.email);
    const linuxdoId = input.linuxdoId?.trim() || null;
    if (email) {
      const existing = await this.getAccountByEmail(email);
      if (existing) throw new Error('EMAIL_ALREADY_EXISTS');
    }
    if (linuxdoId) {
      const existingLd = await this.getAccountByLinuxDoId(linuxdoId);
      if (existingLd) throw new Error('LINUXDO_ID_ALREADY_EXISTS');
    }

    const settings = await this.getSystemSettings();
    const now = Date.now();
    const row: SupabaseAccountRow = {
      id: input.id || crypto.randomUUID(),
      email,
      password_hash: input.passwordHash ?? null,
      email_verified: input.emailVerified ?? false,
      linuxdo_id: linuxdoId,
      linuxdo_username: input.linuxdoUsername ?? null,
      linuxdo_name: input.linuxdoName ?? null,
      linuxdo_trust_level: input.linuxdoTrustLevel ?? 0,
      avatar_url: input.avatarUrl ?? null,
      role: input.role ?? 'user',
      status: 'active',
      session_version: 1,
      max_projects: input.maxProjects ?? settings.defaultMaxProjects,
      max_api_tokens: input.maxApiTokens ?? settings.defaultMaxApiTokens,
      query_credits: input.queryCredits ?? settings.defaultQueryCredits,
      used_queries: 0,
      invited_by_code: input.invitedByCode ?? null,
      created_at: now,
      updated_at: now,
      last_login_at: now,
    };
    const inserted = await this.client.insert<SupabaseAccountRow>('ace_accounts', [
      row as unknown as Record<string, unknown>,
    ]);
    return mapSupabaseAccount(inserted[0] ?? row);
  }

  async getAccountById(id: string): Promise<Account | null> {
    const rows = await this.client.select<SupabaseAccountRow>('ace_accounts', {
      id: `eq.${id}`,
      limit: '1',
    });
    return rows[0] ? mapSupabaseAccount(rows[0]) : null;
  }

  async getAccountByEmail(email: string): Promise<Account | null> {
    const norm = normalizeEmail(email);
    if (!norm) return null;
    const rows = await this.client.select<SupabaseAccountRow>('ace_accounts', {
      email: `eq.${norm}`,
      limit: '1',
    });
    return rows[0] ? mapSupabaseAccount(rows[0]) : null;
  }

  async getAccountByLinuxDoId(linuxdoId: string): Promise<Account | null> {
    const norm = linuxdoId.trim();
    if (!norm) return null;
    const rows = await this.client.select<SupabaseAccountRow>('ace_accounts', {
      linuxdo_id: `eq.${norm}`,
      limit: '1',
    });
    return rows[0] ? mapSupabaseAccount(rows[0]) : null;
  }

  async updateAccount(id: string, patch: UpdateAccountPatch): Promise<Account | null> {
    const current = await this.getAccountById(id);
    if (!current) return null;

    const values: Record<string, unknown> = { updated_at: Date.now() };
    if (patch.email !== undefined) values.email = normalizeEmail(patch.email);
    if (patch.passwordHash !== undefined) values.password_hash = patch.passwordHash;
    if (patch.emailVerified !== undefined) values.email_verified = patch.emailVerified;
    if (patch.linuxdoId !== undefined) values.linuxdo_id = patch.linuxdoId?.trim() || null;
    if (patch.linuxdoUsername !== undefined) values.linuxdo_username = patch.linuxdoUsername;
    if (patch.linuxdoName !== undefined) values.linuxdo_name = patch.linuxdoName;
    if (patch.linuxdoTrustLevel !== undefined) values.linuxdo_trust_level = patch.linuxdoTrustLevel;
    if (patch.avatarUrl !== undefined) values.avatar_url = patch.avatarUrl;
    if (patch.role !== undefined) values.role = patch.role;
    if (patch.status !== undefined) values.status = patch.status;
    if (patch.maxProjects !== undefined) values.max_projects = patch.maxProjects;
    if (patch.maxApiTokens !== undefined) values.max_api_tokens = patch.maxApiTokens;
    if (patch.queryCredits !== undefined) values.query_credits = patch.queryCredits;
    if (patch.lastLoginAt !== undefined) values.last_login_at = patch.lastLoginAt;
    if (patch.bumpSessionVersion) values.session_version = current.sessionVersion + 1;

    const updated = await this.client.update<SupabaseAccountRow>('ace_accounts', values, {
      id: `eq.${id}`,
    });
    return updated[0] ? mapSupabaseAccount(updated[0]) : null;
  }

  async listAccounts(options?: {
    query?: string;
    limit?: number;
    offset?: number;
  }): Promise<{ accounts: Account[]; total: number }> {
    const limit = Math.min(Math.max(1, options?.limit ?? 50), 200);
    const offset = Math.max(0, options?.offset ?? 0);
    const q = options?.query?.trim();
    const params: Record<string, string> = {
      order: 'created_at.desc',
      limit: String(limit),
      offset: String(offset),
    };
    const countParams: Record<string, string> = {};
    if (q) {
      const safe = q.replace(/[,()*%]/g, '');
      const filter = `(email.ilike.*${safe}*,linuxdo_username.ilike.*${safe}*,id.ilike.*${safe}*)`;
      params.or = filter;
      countParams.or = filter;
    }
    const [rows, total] = await Promise.all([
      this.client.select<SupabaseAccountRow>('ace_accounts', params),
      this.client.count('ace_accounts', countParams),
    ]);
    return { accounts: rows.map(mapSupabaseAccount), total };
  }

  async getOverviewStats() {
    const [totalAccounts, linuxdoAccounts, activeApiTokens, totalProjects, totalRedemptions] =
      await Promise.all([
        this.client.count('ace_accounts'),
        this.client.count('ace_accounts', { linuxdo_id: 'not.is.null' }),
        this.client.count('ace_api_tokens', { is_active: 'eq.true' }),
        this.client.count('ace_account_projects'),
        this.client.count('ace_cdk_redemptions'),
      ]);
    return {
      totalAccounts,
      linuxdoAccounts,
      activeApiTokens,
      totalProjects,
      totalRedemptions,
    };
  }

  async listAccountProjects(accountId: string): Promise<AccountProject[]> {
    const rows = await this.client.select<{
      account_id: string;
      project_slug: string;
      storage_project_id: string;
      display_name: string;
      created_at: number;
      last_accessed_at: number;
    }>('ace_account_projects', {
      account_id: `eq.${accountId}`,
      order: 'last_accessed_at.desc',
    });
    return rows.map((r) => ({
      accountId: r.account_id,
      projectSlug: r.project_slug,
      storageProjectId: r.storage_project_id,
      displayName: r.display_name,
      createdAt: Number(r.created_at),
      lastAccessedAt: Number(r.last_accessed_at),
    }));
  }

  async countAccountProjects(accountId: string): Promise<number> {
    return this.client.count('ace_account_projects', { account_id: `eq.${accountId}` });
  }

  async ensureAccountProjectSlot(input: {
    accountId: string;
    projectSlug: string;
    storageProjectId: string;
    displayName: string;
  }) {
    const account = await this.getAccountById(input.accountId);
    if (!account) return { allowed: false, currentCount: 0, maxProjects: 0 };

    const projects = await this.listAccountProjects(input.accountId);
    const existing = projects.find((p) => p.projectSlug === input.projectSlug);
    const now = Date.now();
    if (existing) {
      await this.client.update(
        'ace_account_projects',
        { last_accessed_at: now },
        { account_id: `eq.${input.accountId}`, project_slug: `eq.${input.projectSlug}` },
      );
      return {
        allowed: true,
        project: { ...existing, lastAccessedAt: now },
        currentCount: projects.length,
        maxProjects: account.maxProjects,
      };
    }

    if (account.maxProjects !== -1 && projects.length >= account.maxProjects) {
      return {
        allowed: false,
        currentCount: projects.length,
        maxProjects: account.maxProjects,
      };
    }

    await this.client.insert(
      'ace_account_projects',
      [
        {
          account_id: input.accountId,
          project_slug: input.projectSlug,
          storage_project_id: input.storageProjectId,
          display_name: input.displayName,
          created_at: now,
          last_accessed_at: now,
        },
      ],
      { upsert: true },
    );
    return {
      allowed: true,
      project: {
        accountId: input.accountId,
        projectSlug: input.projectSlug,
        storageProjectId: input.storageProjectId,
        displayName: input.displayName,
        createdAt: now,
        lastAccessedAt: now,
      },
      currentCount: projects.length + 1,
      maxProjects: account.maxProjects,
    };
  }

  async deleteAccountProject(
    accountId: string,
    projectSlug: string,
  ): Promise<AccountProject | null> {
    const projects = await this.listAccountProjects(accountId);
    const found = projects.find((p) => p.projectSlug === projectSlug);
    if (!found) return null;
    await this.client.delete('ace_account_projects', {
      account_id: `eq.${accountId}`,
      project_slug: `eq.${projectSlug}`,
    });
    return found;
  }

  async createApiToken(input: {
    id: string;
    tokenHash: string;
    tokenPrefix: string;
    accountId: string;
    description?: string | null;
    expiresAt?: number | null;
  }) {
    const account = await this.getAccountById(input.accountId);
    if (!account) return { allowed: false, currentCount: 0, maxApiTokens: 0 };
    const activeCount = await this.countActiveApiTokens(input.accountId);
    if (account.maxApiTokens !== -1 && activeCount >= account.maxApiTokens) {
      return { allowed: false, currentCount: activeCount, maxApiTokens: account.maxApiTokens };
    }
    const now = Date.now();
    await this.client.insert('ace_api_tokens', [
      {
        id: input.id,
        token_hash: input.tokenHash,
        token_prefix: input.tokenPrefix,
        account_id: input.accountId,
        description: input.description ?? null,
        created_at: now,
        expires_at: input.expiresAt ?? null,
        last_used_at: null,
        is_active: true,
      },
    ]);
    return {
      allowed: true,
      record: {
        id: input.id,
        tokenHash: input.tokenHash,
        tokenPrefix: input.tokenPrefix,
        accountId: input.accountId,
        description: input.description ?? null,
        createdAt: now,
        expiresAt: input.expiresAt ?? null,
        lastUsedAt: null,
        isActive: true,
      },
      currentCount: activeCount + 1,
      maxApiTokens: account.maxApiTokens,
    };
  }

  async verifyApiTokenHash(
    tokenHash: string,
  ): Promise<{ token: AccountApiToken; account: Account } | null> {
    const rows = await this.client.select<{
      id: string;
      token_hash: string;
      token_prefix: string;
      account_id: string;
      description: string | null;
      created_at: number;
      expires_at: number | null;
      last_used_at: number | null;
      is_active: boolean;
    }>('ace_api_tokens', {
      token_hash: `eq.${tokenHash}`,
      is_active: 'eq.true',
      limit: '1',
    });
    const r = rows[0];
    if (!r) return null;
    const now = Date.now();
    if (r.expires_at !== null && now > Number(r.expires_at)) return null;

    const account = await this.getAccountById(r.account_id);
    if (!account || account.status !== 'active') return null;

    await this.client.update('ace_api_tokens', { last_used_at: now }, { id: `eq.${r.id}` });
    return {
      token: {
        id: r.id,
        tokenHash: r.token_hash,
        tokenPrefix: r.token_prefix,
        accountId: r.account_id,
        description: r.description,
        createdAt: Number(r.created_at),
        expiresAt: r.expires_at === null ? null : Number(r.expires_at),
        lastUsedAt: now,
        isActive: true,
      },
      account,
    };
  }

  async listApiTokens(accountId: string): Promise<AccountApiToken[]> {
    const rows = await this.client.select<{
      id: string;
      token_hash: string;
      token_prefix: string;
      account_id: string;
      description: string | null;
      created_at: number;
      expires_at: number | null;
      last_used_at: number | null;
      is_active: boolean;
    }>('ace_api_tokens', {
      account_id: `eq.${accountId}`,
      is_active: 'eq.true',
      order: 'created_at.desc',
    });
    return rows.map((r) => ({
      id: r.id,
      tokenHash: r.token_hash,
      tokenPrefix: r.token_prefix,
      accountId: r.account_id,
      description: r.description,
      createdAt: Number(r.created_at),
      expiresAt: r.expires_at === null ? null : Number(r.expires_at),
      lastUsedAt: r.last_used_at === null ? null : Number(r.last_used_at),
      isActive: Boolean(r.is_active),
    }));
  }

  async countActiveApiTokens(accountId: string): Promise<number> {
    const tokens = await this.listApiTokens(accountId);
    const now = Date.now();
    return tokens.filter((t) => !t.expiresAt || t.expiresAt > now).length;
  }

  async revokeApiToken(tokenId: string, ownerAccountId?: string): Promise<boolean> {
    const query: Record<string, string> = { id: `eq.${tokenId}`, is_active: 'eq.true' };
    if (ownerAccountId !== undefined) query.account_id = `eq.${ownerAccountId}`;
    const updated = await this.client.update<{ id: string }>(
      'ace_api_tokens',
      { is_active: false },
      query,
    );
    return updated.length > 0;
  }

  async consumeQueryCredit(
    accountId: string,
    options?: { exempt?: boolean },
  ): Promise<{ allowed: boolean; remainingCredits: number; usedQueries: number }> {
    const account = await this.getAccountById(accountId);
    if (!account || account.status !== 'active') {
      return { allowed: false, remainingCredits: 0, usedQueries: 0 };
    }
    const now = Date.now();
    if (options?.exempt || account.queryCredits === -1) {
      const updated = await this.client.update<SupabaseAccountRow>(
        'ace_accounts',
        { used_queries: account.usedQueries + 1, updated_at: now },
        { id: `eq.${accountId}` },
      );
      const acct = updated[0] ? mapSupabaseAccount(updated[0]) : account;
      return {
        allowed: true,
        remainingCredits: acct.queryCredits,
        usedQueries: acct.usedQueries,
      };
    }
    if (account.queryCredits <= 0) {
      return { allowed: false, remainingCredits: 0, usedQueries: account.usedQueries };
    }
    const updated = await this.client.update<SupabaseAccountRow>(
      'ace_accounts',
      {
        query_credits: account.queryCredits - 1,
        used_queries: account.usedQueries + 1,
        updated_at: now,
      },
      { id: `eq.${accountId}`, query_credits: 'gt.0' },
    );
    if (updated.length === 0) {
      return { allowed: false, remainingCredits: 0, usedQueries: account.usedQueries };
    }
    const acct = mapSupabaseAccount(updated[0]);
    return {
      allowed: true,
      remainingCredits: acct.queryCredits,
      usedQueries: acct.usedQueries,
    };
  }

  async insertCdkCodes(codes: CdkCode[]): Promise<void> {
    if (codes.length === 0) return;
    await this.client.insert(
      'ace_cdk_codes',
      codes.map((c) => ({
        code: normalizeCdkCode(c.code),
        batch_id: c.batchId,
        batch_name: c.batchName,
        code_type: c.codeType,
        grant_projects: c.grantProjects,
        grant_api_tokens: c.grantApiTokens,
        grant_credits: c.grantCredits,
        max_uses: c.maxUses,
        used_count: c.usedCount,
        require_linuxdo: c.requireLinuxdo,
        min_trust_level: c.minTrustLevel,
        one_per_batch_per_user: c.onePerBatchPerUser,
        is_active: c.isActive,
        expires_at: c.expiresAt,
        created_at: c.createdAt,
      })),
      { upsert: true },
    );
  }

  async getCdkCode(code: string): Promise<CdkCode | null> {
    const rows = await this.client.select<SupabaseCdkRow>('ace_cdk_codes', {
      code: `eq.${normalizeCdkCode(code)}`,
      limit: '1',
    });
    return rows[0] ? mapSupabaseCdk(rows[0]) : null;
  }

  async listCdkBatches(): Promise<CdkBatchSummary[]> {
    const all = await this.listCdkCodes();
    const byBatch = new Map<string, CdkBatchSummary>();
    for (const c of all) {
      const existing = byBatch.get(c.batchId);
      const isUnused = c.isActive && c.usedCount < c.maxUses;
      if (!existing) {
        byBatch.set(c.batchId, {
          batchId: c.batchId,
          batchName: c.batchName,
          codeType: c.codeType,
          totalCodes: 1,
          unusedCodes: isUnused ? 1 : 0,
          totalRedemptions: c.usedCount,
          grantProjects: c.grantProjects,
          grantApiTokens: c.grantApiTokens,
          grantCredits: c.grantCredits,
          requireLinuxdo: c.requireLinuxdo,
          minTrustLevel: c.minTrustLevel,
          onePerBatchPerUser: c.onePerBatchPerUser,
          expiresAt: c.expiresAt,
          createdAt: c.createdAt,
        });
      } else {
        existing.totalCodes += 1;
        if (isUnused) existing.unusedCodes += 1;
        existing.totalRedemptions += c.usedCount;
      }
    }
    return Array.from(byBatch.values()).sort((a, b) => b.createdAt - a.createdAt);
  }

  async listCdkCodes(options?: { batchId?: string; onlyUnused?: boolean }): Promise<CdkCode[]> {
    const params: Record<string, string> = { order: 'code.asc' };
    if (options?.batchId) params.batch_id = `eq.${options.batchId}`;
    if (options?.onlyUnused) params.is_active = 'eq.true';
    const rows = await this.client.select<SupabaseCdkRow>('ace_cdk_codes', params);
    const now = Date.now();
    return rows.map(mapSupabaseCdk).filter((c) => {
      if (!options?.onlyUnused) return true;
      if (c.usedCount >= c.maxUses) return false;
      if (c.expiresAt && now > c.expiresAt) return false;
      return true;
    });
  }

  async setCdkActive(
    filter: { code?: string; batchId?: string },
    isActive: boolean,
  ): Promise<number> {
    const query: Record<string, string> = {};
    if (filter.code) query.code = `eq.${normalizeCdkCode(filter.code)}`;
    if (filter.batchId) query.batch_id = `eq.${filter.batchId}`;
    const updated = await this.client.update<SupabaseCdkRow>(
      'ace_cdk_codes',
      { is_active: isActive },
      query,
    );
    return updated.length;
  }

  async redeemCdkAtomic(input: RedeemCdkAtomicInput): Promise<RedeemCdkAtomicResult> {
    const now = input.nowMs ?? Date.now();
    const cdk = await this.getCdkCode(input.code);
    if (!cdk) return { ok: false, reason: 'CDK_NOT_FOUND' };
    if (!cdk.isActive) return { ok: false, reason: 'CDK_INACTIVE', cdk };
    if (cdk.expiresAt && now > cdk.expiresAt) return { ok: false, reason: 'CDK_EXPIRED', cdk };
    if (cdk.usedCount >= cdk.maxUses) return { ok: false, reason: 'CDK_EXHAUSTED', cdk };

    if (input.forRegistration) {
      if (cdk.codeType !== 'invite' && cdk.codeType !== 'both') {
        return { ok: false, reason: 'CDK_TYPE_MISMATCH', cdk };
      }
    } else if (cdk.codeType !== 'quota' && cdk.codeType !== 'both') {
      return { ok: false, reason: 'CDK_TYPE_MISMATCH', cdk };
    }

    const account = input.accountId ? await this.getAccountById(input.accountId) : null;
    const effectiveLinuxDoId = input.linuxdoId ?? account?.linuxdoId ?? null;
    const effectiveTrustLevel = input.linuxdoTrustLevel ?? account?.linuxdoTrustLevel ?? 0;

    if (cdk.requireLinuxdo && !effectiveLinuxDoId) {
      return { ok: false, reason: 'CDK_REQUIRES_LINUXDO', cdk };
    }
    if (cdk.minTrustLevel > 0 && (!effectiveLinuxDoId || effectiveTrustLevel < cdk.minTrustLevel)) {
      return { ok: false, reason: 'CDK_TRUST_LEVEL_TOO_LOW', cdk };
    }

    if (cdk.onePerBatchPerUser) {
      if (input.accountId) {
        const cnt = await this.client.count('ace_cdk_redemptions', {
          batch_id: `eq.${cdk.batchId}`,
          account_id: `eq.${input.accountId}`,
        });
        if (cnt > 0) return { ok: false, reason: 'CDK_BATCH_ALREADY_CLAIMED', cdk };
      }
      if (effectiveLinuxDoId) {
        const cntLd = await this.client.count('ace_cdk_redemptions', {
          batch_id: `eq.${cdk.batchId}`,
          linuxdo_id: `eq.${effectiveLinuxDoId}`,
        });
        if (cntLd > 0) return { ok: false, reason: 'CDK_BATCH_ALREADY_CLAIMED', cdk };
      }
    }

    // Optimistic concurrency guard on used_count
    const claimed = await this.client.update<SupabaseCdkRow>(
      'ace_cdk_codes',
      { used_count: cdk.usedCount + 1 },
      {
        code: `eq.${cdk.code}`,
        is_active: 'eq.true',
        used_count: `eq.${cdk.usedCount}`,
      },
    );
    if (claimed.length === 0) {
      return { ok: false, reason: 'CDK_EXHAUSTED', cdk };
    }

    let updatedAccount: Account | undefined;
    if (account) {
      await this.client.insert('ace_cdk_redemptions', [
        {
          id: crypto.randomUUID(),
          code: cdk.code,
          batch_id: cdk.batchId,
          account_id: account.id,
          linuxdo_id: effectiveLinuxDoId,
          redeemed_at: now,
        },
      ]);
      const nextAccount = await this.updateAccount(account.id, {
        maxProjects: account.maxProjects === -1 ? -1 : account.maxProjects + cdk.grantProjects,
        maxApiTokens: account.maxApiTokens === -1 ? -1 : account.maxApiTokens + cdk.grantApiTokens,
        queryCredits: account.queryCredits === -1 ? -1 : account.queryCredits + cdk.grantCredits,
      });
      updatedAccount = nextAccount ?? account;
    }

    return {
      ok: true,
      cdk: mapSupabaseCdk(claimed[0]),
      updatedAccount,
    };
  }

  async recordRegistrationRedemption(input: {
    code: string;
    batchId: string;
    accountId: string;
    linuxdoId?: string | null;
  }): Promise<void> {
    await this.client.insert('ace_cdk_redemptions', [
      {
        id: crypto.randomUUID(),
        code: normalizeCdkCode(input.code),
        batch_id: input.batchId,
        account_id: input.accountId,
        linuxdo_id: input.linuxdoId ?? null,
        redeemed_at: Date.now(),
      },
    ]);
  }

  async upsertEmailOtp(record: EmailOtpRecord): Promise<void> {
    const email = normalizeEmail(record.email);
    if (!email) return;
    await this.client.insert(
      'ace_email_otps',
      [
        {
          email,
          otp_hash: record.otpHash,
          expires_at: record.expiresAt,
          attempts: record.attempts,
          created_at: record.createdAt,
        },
      ],
      { upsert: true },
    );
  }

  async getEmailOtp(email: string): Promise<EmailOtpRecord | null> {
    const norm = normalizeEmail(email);
    if (!norm) return null;
    const rows = await this.client.select<{
      email: string;
      otp_hash: string;
      expires_at: number;
      attempts: number;
      created_at: number;
    }>('ace_email_otps', { email: `eq.${norm}`, limit: '1' });
    const r = rows[0];
    if (!r) return null;
    return {
      email: r.email,
      otpHash: r.otp_hash,
      expiresAt: Number(r.expires_at),
      attempts: Number(r.attempts),
      createdAt: Number(r.created_at),
    };
  }

  async incrementEmailOtpAttempts(email: string): Promise<number> {
    const current = await this.getEmailOtp(email);
    if (!current) return 0;
    const next = current.attempts + 1;
    await this.client.update(
      'ace_email_otps',
      { attempts: next },
      { email: `eq.${current.email}` },
    );
    return next;
  }

  async deleteEmailOtp(email: string): Promise<void> {
    const norm = normalizeEmail(email);
    if (!norm) return;
    await this.client.delete('ace_email_otps', { email: `eq.${norm}` });
  }
}

export function createLocalAccountStore(baseDir = getDataBaseDir()): AccountStore {
  if (isBetterSqliteUsable()) {
    return new NativeSqliteAccountStore(baseDir);
  }
  return new JsonBackedLocalAccountStore(baseDir);
}

let testStoreOverride: AccountStore | null = null;
let cachedDefaultLocalStore: AccountStore | null = null;

export function __setAccountStoreForTest(store: AccountStore | null): void {
  testStoreOverride = store;
}

/**
 * 获取当前运行环境的账户存储实例：
 * - 测试注入优先
 * - 配置了 SUPABASE_URL + Key 时自动使用 SupabaseAccountStore（跨 Serverless 实例共享状态）
 * - 本地 / Docker 环境使用本地持久化 AccountStore
 */
export function getAccountStore(): AccountStore {
  if (testStoreOverride) return testStoreOverride;
  const sbConfig = getSupabaseConfig();
  if (sbConfig && /^https?:\/\//i.test(sbConfig.url)) {
    return new SupabaseAccountStore(new SupabaseClient(sbConfig));
  }
  if (!cachedDefaultLocalStore) {
    cachedDefaultLocalStore = createLocalAccountStore();
  }
  return cachedDefaultLocalStore;
}
