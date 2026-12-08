/**
 * Token Manager for User Access
 *
 * Manages API tokens for users to access ACE services.
 * Supports SQLite (better-sqlite3) with seamless JSON file/memory fallback
 * when native SQLite bindings are unavailable (e.g. Node 22 on Windows or serverless).
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path, { dirname } from 'node:path';
import Database from 'better-sqlite3';
import {
  getBootstrapApiTokens,
  getBootstrapApiUserId,
  getStatelessTokenSigningSecret,
} from '../config.js';
import { getDataBaseDir } from '../utils/paths.js';

export interface Token {
  id: string;
  token: string;
  tokenHash: string;
  userId: string;
  description?: string;
  createdAt: number;
  expiresAt?: number;
  lastUsedAt?: number;
}

export interface CreateTokenOptions {
  userId: string;
  description?: string;
  expiresInDays?: number;
}

interface StoredToken {
  id: string;
  token_hash: string;
  user_id: string;
  description?: string | null;
  created_at: number;
  expires_at?: number | null;
  last_used_at?: number | null;
  is_active: number;
}

// In-memory fallback cache
const memoryTokens: Map<string, StoredToken> = new Map();
let sqliteAvailable: boolean | null = null;

function getFallbackTokensPath(): string {
  return path.join(getDataBaseDir(), 'tokens.json');
}

function readFallbackTokens(): StoredToken[] {
  try {
    const filePath = getFallbackTokensPath();
    if (existsSync(filePath)) {
      const data = JSON.parse(readFileSync(filePath, 'utf8'));
      if (Array.isArray(data)) {
        return data;
      }
    }
  } catch {
    // ignore
  }
  return Array.from(memoryTokens.values());
}

function writeFallbackTokens(tokens: StoredToken[]): void {
  try {
    for (const t of tokens) {
      memoryTokens.set(t.id, t);
    }
    const filePath = getFallbackTokensPath();
    const dir = dirname(filePath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(filePath, JSON.stringify(tokens, null, 2), 'utf8');
  } catch {
    // Memory cache persists even if filesystem is read-only
  }
}

/**
 * Initialize tokens database
 */
function initTokensDb(): Database.Database {
  const dbPath = path.join(getDataBaseDir(), 'tokens.db');
  const dbDir = dirname(dbPath);

  if (!existsSync(dbDir)) {
    mkdirSync(dbDir, { recursive: true });
  }

  const db = new Database(dbPath);

  // Create tokens table
  db.exec(`
    CREATE TABLE IF NOT EXISTS tokens (
      id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      user_id TEXT NOT NULL,
      description TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER,
      last_used_at INTEGER,
      is_active INTEGER DEFAULT 1
    );
    
    CREATE INDEX IF NOT EXISTS idx_tokens_user ON tokens(user_id);
    CREATE INDEX IF NOT EXISTS idx_tokens_hash ON tokens(token_hash);
    CREATE INDEX IF NOT EXISTS idx_tokens_active ON tokens(is_active);
  `);

  return db;
}

function isSqliteUsable(): boolean {
  if (sqliteAvailable !== null) return sqliteAvailable;
  try {
    const db = initTokensDb();
    db.close();
    sqliteAvailable = true;
    return true;
  } catch {
    sqliteAvailable = false;
    return false;
  }
}

const STATELESS_TOKEN_PREFIX = 'ace_s1_';

interface StatelessTokenPayload {
  v: 1;
  id: string;
  u: string;
  iat: number;
  exp: number | null;
}

/**
 * 基于共享密钥派生无状态 Token HMAC 密钥
 */
function deriveStatelessKey(secret: string): Buffer {
  return createHmac('sha256', 'ace-stateless-token-v1').update(secret, 'utf8').digest();
}

/**
 * 签发跨 Serverless 实例可校验的无状态 HMAC Token（格式：ace_s1_<payload>.<sig>）
 */
function signStatelessToken(payload: StatelessTokenPayload, secret: string): string {
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sigB64 = createHmac('sha256', deriveStatelessKey(secret))
    .update(payloadB64, 'utf8')
    .digest('base64url');
  return `${STATELESS_TOKEN_PREFIX}${payloadB64}.${sigB64}`;
}

/**
 * 校验无状态 HMAC Token 签名与过期时间
 */
function verifyStatelessTokenSignature(
  token: string,
  secret: string,
): { valid: boolean; userId?: string; tokenId?: string } {
  if (!token.startsWith(STATELESS_TOKEN_PREFIX)) {
    return { valid: false };
  }
  const raw = token.slice(STATELESS_TOKEN_PREFIX.length);
  const dotIdx = raw.indexOf('.');
  if (dotIdx <= 0 || dotIdx !== raw.lastIndexOf('.') || dotIdx >= raw.length - 1) {
    return { valid: false };
  }
  const payloadB64 = raw.slice(0, dotIdx);
  const providedSigB64 = raw.slice(dotIdx + 1);

  const expectedSig = createHmac('sha256', deriveStatelessKey(secret))
    .update(payloadB64, 'utf8')
    .digest();
  let providedSig: Buffer;
  try {
    providedSig = Buffer.from(providedSigB64, 'base64url');
  } catch {
    return { valid: false };
  }

  if (providedSig.length !== expectedSig.length || !timingSafeEqual(providedSig, expectedSig)) {
    return { valid: false };
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(payloadB64, 'base64url').toString('utf8'),
    ) as Partial<StatelessTokenPayload>;
    if (
      parsed.v !== 1 ||
      typeof parsed.id !== 'string' ||
      !/^[a-f0-9]{32}$/i.test(parsed.id) ||
      typeof parsed.u !== 'string' ||
      !parsed.u.trim()
    ) {
      return { valid: false };
    }
    if (typeof parsed.exp === 'number' && Date.now() > parsed.exp) {
      return { valid: false };
    }
    return {
      valid: true,
      userId: parsed.u,
      tokenId: parsed.id,
    };
  } catch {
    return { valid: false };
  }
}

/**
 * 常量时间校验环境变量预置的 Bootstrap API Token
 */
function verifyBootstrapToken(tokenHashHex: string): {
  valid: boolean;
  userId?: string;
  tokenId?: string;
} {
  const candidates = getBootstrapApiTokens();
  if (candidates.length === 0) {
    return { valid: false };
  }
  const providedBuf = Buffer.from(tokenHashHex, 'hex');
  for (const candidate of candidates) {
    const candidateBuf = Buffer.from(hashToken(candidate), 'hex');
    if (providedBuf.length === candidateBuf.length && timingSafeEqual(providedBuf, candidateBuf)) {
      return {
        valid: true,
        userId: getBootstrapApiUserId(),
        tokenId: `boot_${tokenHashHex.slice(0, 27)}`,
      };
    }
  }
  return { valid: false };
}

/**
 * Generate a secure random token
 */
export function generateToken(): string {
  return `ace_${randomBytes(32).toString('base64url')}`;
}

/**
 * Hash token for storage
 */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Create a new token
 */
export function createToken(options: CreateTokenOptions): { token: string; id: string } {
  const id = randomBytes(16).toString('hex');
  const createdAt = Date.now();
  const expiresAt = options.expiresInDays
    ? createdAt + options.expiresInDays * 24 * 60 * 60 * 1000
    : null;
  const signingSecret = getStatelessTokenSigningSecret();
  const token = signingSecret
    ? signStatelessToken(
        {
          v: 1,
          id,
          u: options.userId,
          iat: createdAt,
          exp: expiresAt,
        },
        signingSecret,
      )
    : generateToken();
  const tokenHash = hashToken(token);

  if (isSqliteUsable()) {
    try {
      const db = initTokensDb();
      const stmt = db.prepare(`
        INSERT INTO tokens (id, token_hash, user_id, description, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      stmt.run(id, tokenHash, options.userId, options.description || null, createdAt, expiresAt);
      db.close();
      return { token, id };
    } catch {
      sqliteAvailable = false;
    }
  }

  // Fallback to JSON/memory store
  const allTokens = readFallbackTokens();
  allTokens.push({
    id,
    token_hash: tokenHash,
    user_id: options.userId,
    description: options.description || null,
    created_at: createdAt,
    expires_at: expiresAt,
    last_used_at: null,
    is_active: 1,
  });
  writeFallbackTokens(allTokens);

  return { token, id };
}

/**
 * Verify a token and return user info
 */
export function verifyToken(token: string): { valid: boolean; userId?: string; tokenId?: string } {
  const tokenHash = hashToken(token);

  // 1. 优先校验环境变量预置的 Bootstrap Token
  const bootstrapAuth = verifyBootstrapToken(tokenHash);
  if (bootstrapAuth.valid) {
    return bootstrapAuth;
  }

  // 2. 查询本地存储（支持同实例吊销状态拦截）
  if (isSqliteUsable()) {
    try {
      const db = initTokensDb();
      const stmt = db.prepare(`
        SELECT id, user_id, expires_at, is_active 
        FROM tokens 
        WHERE token_hash = ?
      `);

      const row = stmt.get(tokenHash) as
        | Pick<StoredToken, 'id' | 'user_id' | 'expires_at' | 'is_active'>
        | undefined;

      if (row) {
        if (!row.is_active) {
          db.close();
          return { valid: false };
        }

        if (row.expires_at && Date.now() > row.expires_at) {
          db.close();
          return { valid: false };
        }

        const updateStmt = db.prepare(`
          UPDATE tokens SET last_used_at = ? WHERE id = ?
        `);
        updateStmt.run(Date.now(), row.id);
        db.close();

        return {
          valid: true,
          userId: row.user_id,
          tokenId: row.id,
        };
      }
      db.close();
    } catch {
      sqliteAvailable = false;
    }
  } else {
    // Fallback verification
    const tokens = readFallbackTokens();
    const matched = tokens.find((t) => t.token_hash === tokenHash);
    if (matched) {
      if (matched.is_active !== 1) {
        return { valid: false };
      }
      if (matched.expires_at && Date.now() > matched.expires_at) {
        return { valid: false };
      }
      matched.last_used_at = Date.now();
      writeFallbackTokens(tokens);
      return {
        valid: true,
        userId: matched.user_id,
        tokenId: matched.id,
      };
    }
  }

  // 3. 本地未命中时（如 Vercel Serverless 跨实例冷启动），校验无状态 HMAC 签名
  const signingSecret = getStatelessTokenSigningSecret();
  if (signingSecret && token.startsWith(STATELESS_TOKEN_PREFIX)) {
    return verifyStatelessTokenSignature(token, signingSecret);
  }

  return { valid: false };
}

/**
 * 仅供测试模拟 Serverless 冷启动清空本地 Token 存储
 */
export function __clearLocalTokensForTest(): void {
  memoryTokens.clear();
  try {
    const fallbackPath = getFallbackTokensPath();
    if (existsSync(fallbackPath)) {
      unlinkSync(fallbackPath);
    }
  } catch {
    // ignore
  }
  if (isSqliteUsable()) {
    try {
      const db = initTokensDb();
      db.prepare('DELETE FROM tokens').run();
      db.close();
    } catch {
      // ignore
    }
  }
}

/**
 * List all tokens for a user
 */
export function listTokens(userId: string): Token[] {
  if (isSqliteUsable()) {
    try {
      const db = initTokensDb();
      const stmt = db.prepare(`
        SELECT id, user_id, description, created_at, expires_at, last_used_at
        FROM tokens
        WHERE user_id = ? AND is_active = 1
        ORDER BY created_at DESC
      `);

      const rows = stmt.all(userId) as Array<
        Pick<
          StoredToken,
          'id' | 'user_id' | 'description' | 'created_at' | 'expires_at' | 'last_used_at'
        >
      >;
      db.close();

      return rows.map((row) => ({
        id: row.id,
        token: '***',
        tokenHash: '***',
        userId: row.user_id,
        description: row.description ?? undefined,
        createdAt: row.created_at,
        expiresAt: row.expires_at ?? undefined,
        lastUsedAt: row.last_used_at ?? undefined,
      }));
    } catch {
      sqliteAvailable = false;
    }
  }

  // Fallback listing
  const tokens = readFallbackTokens();
  return tokens
    .filter((t) => t.user_id === userId && t.is_active === 1)
    .sort((a, b) => b.created_at - a.created_at)
    .map((row) => ({
      id: row.id,
      token: '***',
      tokenHash: '***',
      userId: row.user_id,
      description: row.description || undefined,
      createdAt: row.created_at,
      expiresAt: row.expires_at || undefined,
      lastUsedAt: row.last_used_at || undefined,
    }));
}

/**
 * Revoke a token
 */
export function revokeToken(tokenId: string, ownerUserId?: string): boolean {
  if (isSqliteUsable()) {
    let db: Database.Database | undefined;
    try {
      db = initTokensDb();
      const stmt = db.prepare(
        ownerUserId
          ? 'UPDATE tokens SET is_active = 0 WHERE id = ? AND user_id = ?'
          : 'UPDATE tokens SET is_active = 0 WHERE id = ?',
      );
      const result = ownerUserId ? stmt.run(tokenId, ownerUserId) : stmt.run(tokenId);
      return result.changes > 0;
    } catch {
      sqliteAvailable = false;
    } finally {
      db?.close();
    }
  }

  // Fallback revoking; enforce ownership when called from user-facing APIs.
  const tokens = readFallbackTokens();
  let changed = false;
  for (const token of tokens) {
    if (
      token.id === tokenId &&
      token.is_active === 1 &&
      (!ownerUserId || token.user_id === ownerUserId)
    ) {
      token.is_active = 0;
      changed = true;
    }
  }
  if (changed) {
    writeFallbackTokens(tokens);
  }
  return changed;
}

/**
 * Clean up expired tokens
 */
export function cleanupExpiredTokens(): number {
  if (isSqliteUsable()) {
    try {
      const db = initTokensDb();
      const stmt = db.prepare(`
        DELETE FROM tokens 
        WHERE expires_at IS NOT NULL AND expires_at < ?
      `);
      const result = stmt.run(Date.now());
      db.close();
      return result.changes;
    } catch {
      sqliteAvailable = false;
    }
  }

  // Fallback cleanup
  const tokens = readFallbackTokens();
  const now = Date.now();
  const initialLength = tokens.length;
  const filtered = tokens.filter((t) => !t.expires_at || t.expires_at >= now);
  if (filtered.length !== initialLength) {
    writeFallbackTokens(filtered);
  }
  return initialLength - filtered.length;
}
