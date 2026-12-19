/**
 * Domain Terms Gate (.ace/terms.json)
 *
 * 借鉴 RemGraph 的 Terms Gate 机制：
 * 将团队业务术语/产品短语（支持中英文及越南语去重音匹配）确定性映射到精确的代码符号或文件路径。
 * 仅在查询命中已声明术语时注入符号，对未映射查询保持零干扰；并提供 CI 漂移校验。
 */

import fs from 'node:fs';
import path from 'node:path';
import { crawl } from '../scanner/crawler.js';
import { initFilter } from '../scanner/filter.js';

export interface DomainTermsFile {
  ignore_diacritics?: boolean;
  terms: Record<string, string | string[]>;
}

export interface DomainTermEntry {
  phrase: string;
  targets: string[];
}

export interface LoadedDomainTerms {
  filePath: string;
  ignoreDiacritics: boolean;
  entries: DomainTermEntry[];
}

export interface MatchedDomainTerm {
  phrase: string;
  targets: string[];
}

export interface DomainTermMatchResult {
  matchedTerms: MatchedDomainTerm[];
  injectedSymbols: string[];
}

export interface DomainTermVerificationIssue {
  phrase: string;
  target: string;
  reason: string;
}

export interface DomainTermVerificationReport {
  configPath: string;
  exists: boolean;
  valid: boolean;
  totalTerms: number;
  totalTargets: number;
  issues: DomainTermVerificationIssue[];
}

const TERMS_RELATIVE_PATH = path.join('.ace', 'terms.json');

/**
 * 归一化短语：小写、压缩空白，并按需去除变音符号（含越南语 đ/Đ -> d）
 */
export function normalizeDomainPhrase(text: string, ignoreDiacritics = true): string {
  let normalized = text.trim().toLowerCase();
  if (ignoreDiacritics) {
    normalized = normalized
      .replace(/đ/g, 'd')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
  }
  return normalized.replace(/\s+/g, ' ');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 检查归一化后的查询文本是否按完整词边界包含目标短语
 */
export function matchesWholePhrase(normalizedQuery: string, normalizedPhrase: string): boolean {
  if (!normalizedQuery || !normalizedPhrase) {
    return false;
  }
  const pattern = new RegExp(
    `(?:^|[^\\p{L}\\p{N}_])${escapeRegExp(normalizedPhrase)}(?:$|[^\\p{L}\\p{N}_])`,
    'u',
  );
  return pattern.test(normalizedQuery);
}

/**
 * 读取并解析仓库根目录下的 .ace/terms.json
 */
export function loadDomainTerms(repoPath: string): LoadedDomainTerms | null {
  const normalizedRepo = path.resolve(repoPath);
  const filePath = path.join(normalizedRepo, TERMS_RELATIVE_PATH);

  if (!fs.existsSync(filePath)) {
    return null;
  }

  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch (err) {
    throw new Error(`Invalid JSON in ${TERMS_RELATIVE_PATH}: ${(err as Error).message}`);
  }

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${TERMS_RELATIVE_PATH} must be a JSON object`);
  }

  const obj = raw as Partial<DomainTermsFile>;
  const ignoreDiacritics = obj.ignore_diacritics !== false;
  const termsMap = obj.terms;

  if (!termsMap || typeof termsMap !== 'object' || Array.isArray(termsMap)) {
    throw new Error(`${TERMS_RELATIVE_PATH} must contain a "terms" object`);
  }

  const entries: DomainTermEntry[] = [];
  for (const [phrase, value] of Object.entries(termsMap)) {
    const cleanPhrase = phrase.trim();
    if (!cleanPhrase) continue;

    const rawTargets = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
    const targets = Array.from(
      new Set(
        rawTargets.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean),
      ),
    );
    if (targets.length > 0) {
      entries.push({ phrase: cleanPhrase, targets });
    }
  }

  // 按短语长度降序排列，确保更具体的多词短语优先命中
  entries.sort((a, b) => b.phrase.length - a.phrase.length || a.phrase.localeCompare(b.phrase));

  return {
    filePath,
    ignoreDiacritics,
    entries,
  };
}

/**
 * 将自然语言查询与 .ace/terms.json 匹配，返回需要注入检索通道的精确符号
 */
export function matchDomainTerms(repoPath: string, query: string): DomainTermMatchResult {
  const loaded = loadDomainTerms(repoPath);
  if (!loaded || loaded.entries.length === 0 || !query.trim()) {
    return { matchedTerms: [], injectedSymbols: [] };
  }

  const normalizedQuery = normalizeDomainPhrase(query, loaded.ignoreDiacritics);
  const matchedTerms: MatchedDomainTerm[] = [];
  const injectedSet = new Set<string>();

  for (const entry of loaded.entries) {
    const normalizedPhrase = normalizeDomainPhrase(entry.phrase, loaded.ignoreDiacritics);
    if (matchesWholePhrase(normalizedQuery, normalizedPhrase)) {
      matchedTerms.push({ phrase: entry.phrase, targets: entry.targets });
      for (const target of entry.targets) {
        injectedSet.add(target);
      }
    }
  }

  return {
    matchedTerms,
    injectedSymbols: Array.from(injectedSet),
  };
}

function isSafeRepoRelativePath(repoRoot: string, candidate: string): string | null {
  const resolved = path.resolve(repoRoot, candidate);
  const rel = path.relative(repoRoot, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return null;
  }
  return resolved;
}

function looksLikeFilePath(target: string): boolean {
  return target.includes('/') || target.includes('\\');
}

function symbolExistsInText(content: string, symbol: string): boolean {
  const parts = symbol
    .split('.')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return false;
  if (parts.length === 1) {
    const pattern = new RegExp(`\\b${escapeRegExp(parts[0])}\\b`);
    return pattern.test(content);
  }
  // 如 ClassName.methodName：同时匹配完整写法，或同一文件中同时包含 ClassName 与 methodName
  const exactPattern = new RegExp(`\\b${escapeRegExp(symbol)}\\b`);
  if (exactPattern.test(content)) {
    return true;
  }
  return parts.every((part) => new RegExp(`\\b${escapeRegExp(part)}\\b`).test(content));
}

/**
 * 校验 .ace/terms.json 中所有声明的目标文件与符号是否在仓库中真实存在（用于 CI 漂移检测）
 */
export async function verifyDomainTerms(repoPath: string): Promise<DomainTermVerificationReport> {
  const normalizedRepo = path.resolve(repoPath);
  const configPath = path.join(normalizedRepo, TERMS_RELATIVE_PATH);

  const loaded = loadDomainTerms(normalizedRepo);
  if (!loaded) {
    return {
      configPath,
      exists: false,
      valid: true,
      totalTerms: 0,
      totalTargets: 0,
      issues: [],
    };
  }

  const issues: DomainTermVerificationIssue[] = [];
  let totalTargets = 0;

  // 延迟加载仓库源码文本缓存，仅当存在符号目标时扫描
  let fileContents: string[] | null = null;
  const loadRepoContents = async (): Promise<string[]> => {
    if (fileContents !== null) {
      return fileContents;
    }
    await initFilter(normalizedRepo);
    const fullPaths = await crawl(normalizedRepo);
    const contents: string[] = [];
    for (const fullPath of fullPaths) {
      const rel = path.relative(normalizedRepo, fullPath).replace(/\\/g, '/');
      if (rel === '.ace' || rel.startsWith('.ace/')) {
        continue;
      }
      try {
        const stat = fs.statSync(fullPath);
        if (stat.isFile() && stat.size <= 1024 * 1024) {
          contents.push(fs.readFileSync(fullPath, 'utf-8'));
        }
      } catch {
        // ignore unreadable files
      }
    }
    fileContents = contents;
    return contents;
  };

  for (const entry of loaded.entries) {
    for (const target of entry.targets) {
      totalTargets += 1;

      if (looksLikeFilePath(target)) {
        const resolved = isSafeRepoRelativePath(normalizedRepo, target);
        if (!resolved) {
          issues.push({
            phrase: entry.phrase,
            target,
            reason: 'Path escapes repository root',
          });
          continue;
        }
        if (!fs.existsSync(resolved)) {
          issues.push({
            phrase: entry.phrase,
            target,
            reason: 'Referenced file does not exist',
          });
        }
        continue;
      }

      const contents = await loadRepoContents();
      const found = contents.some((text) => symbolExistsInText(text, target));
      if (!found) {
        issues.push({
          phrase: entry.phrase,
          target,
          reason: 'Symbol not found in indexed repository source files',
        });
      }
    }
  }

  return {
    configPath,
    exists: true,
    valid: issues.length === 0,
    totalTerms: loaded.entries.length,
    totalTargets,
    issues,
  };
}
