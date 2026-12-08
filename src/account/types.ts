/**
 * 多账户认证（Email + Linux.do）、CDK 兑换与配额治理核心领域模型
 */

export type AccountRole = 'user' | 'admin';
export type AccountStatus = 'active' | 'disabled';
export type CdkCodeType = 'invite' | 'quota' | 'both';

export interface SystemSettings {
  id: 'global';
  registrationEnabled: boolean;
  inviteRequired: boolean;
  emailVerificationRequired: boolean;
  defaultMaxProjects: number;
  defaultMaxApiTokens: number;
  defaultQueryCredits: number;
  updatedAt: number;
}

export interface Account {
  id: string;
  email: string | null;
  passwordHash: string | null;
  emailVerified: boolean;
  linuxdoId: string | null;
  linuxdoUsername: string | null;
  linuxdoName: string | null;
  linuxdoTrustLevel: number;
  avatarUrl: string | null;
  role: AccountRole;
  status: AccountStatus;
  sessionVersion: number;
  maxProjects: number;
  maxApiTokens: number;
  queryCredits: number;
  usedQueries: number;
  invitedByCode: string | null;
  createdAt: number;
  updatedAt: number;
  lastLoginAt: number | null;
}

export interface PublicAccountProfile {
  id: string;
  email: string | null;
  emailVerified: boolean;
  hasPassword: boolean;
  linuxdoId: string | null;
  linuxdoUsername: string | null;
  linuxdoName: string | null;
  linuxdoTrustLevel: number;
  avatarUrl: string | null;
  role: AccountRole;
  status: AccountStatus;
  quotas: {
    maxProjects: number;
    usedProjects: number;
    maxApiTokens: number;
    usedApiTokens: number;
    queryCredits: number;
    usedQueries: number;
  };
  invitedByCode: string | null;
  createdAt: number;
  lastLoginAt: number | null;
}

export interface AccountProject {
  accountId: string;
  projectSlug: string;
  storageProjectId: string;
  displayName: string;
  createdAt: number;
  lastAccessedAt: number;
}

export interface AccountApiToken {
  id: string;
  tokenHash: string;
  tokenPrefix: string;
  accountId: string;
  description: string | null;
  createdAt: number;
  expiresAt: number | null;
  lastUsedAt: number | null;
  isActive: boolean;
}

export interface CdkCode {
  code: string;
  batchId: string;
  batchName: string;
  codeType: CdkCodeType;
  grantProjects: number;
  grantApiTokens: number;
  grantCredits: number;
  maxUses: number;
  usedCount: number;
  requireLinuxdo: boolean;
  minTrustLevel: number;
  onePerBatchPerUser: boolean;
  isActive: boolean;
  expiresAt: number | null;
  createdAt: number;
}

export interface CdkRedemption {
  id: string;
  code: string;
  batchId: string;
  accountId: string;
  linuxdoId: string | null;
  redeemedAt: number;
}

export interface CdkBatchSummary {
  batchId: string;
  batchName: string;
  codeType: CdkCodeType;
  totalCodes: number;
  unusedCodes: number;
  totalRedemptions: number;
  grantProjects: number;
  grantApiTokens: number;
  grantCredits: number;
  requireLinuxdo: boolean;
  minTrustLevel: number;
  onePerBatchPerUser: boolean;
  expiresAt: number | null;
  createdAt: number;
}

export interface EmailOtpRecord {
  email: string;
  otpHash: string;
  expiresAt: number;
  attempts: number;
  createdAt: number;
}

export interface RequestAccountContext {
  accountId: string;
  tokenId?: string;
  role: AccountRole;
  isByok: boolean;
  isBootstrap: boolean;
  quotaPrechecked?: boolean;
  resolvedStorageProjectId?: string;
}

export function toPublicAccountProfile(
  account: Account,
  usage: { usedProjects: number; usedApiTokens: number },
): PublicAccountProfile {
  return {
    id: account.id,
    email: account.email,
    emailVerified: account.emailVerified,
    hasPassword: Boolean(account.passwordHash),
    linuxdoId: account.linuxdoId,
    linuxdoUsername: account.linuxdoUsername,
    linuxdoName: account.linuxdoName,
    linuxdoTrustLevel: account.linuxdoTrustLevel,
    avatarUrl: account.avatarUrl,
    role: account.role,
    status: account.status,
    quotas: {
      maxProjects: account.maxProjects,
      usedProjects: usage.usedProjects,
      maxApiTokens: account.maxApiTokens,
      usedApiTokens: usage.usedApiTokens,
      queryCredits: account.queryCredits,
      usedQueries: account.usedQueries,
    },
    invitedByCode: account.invitedByCode,
    createdAt: account.createdAt,
    lastLoginAt: account.lastLoginAt,
  };
}
