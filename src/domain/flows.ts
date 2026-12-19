/**
 * Verified Business Flows (.ace/flows/*.json)
 *
 * 借鉴 RemGraph 的 Business Flows 机制：
 * 用 Git 托管的 JSON 文件声明跨事件/队列/UI/测试边界的端到端业务流程与护栏提示 (note)，
 * 在检索结果前优先展示护栏，并支持基于 git diff 的影响流程识别 (flows touched) 与 CI 漂移检查 (flows check)。
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { crawl } from '../scanner/crawler.js';
import { initFilter } from '../scanner/filter.js';
import { matchesWholePhrase, normalizeDomainPhrase } from './terms.js';

export interface BusinessFlowStep {
  role: string;
  symbol?: string;
  file?: string;
  via?: string;
  note?: string;
}

export interface BusinessFlow {
  id: string;
  title: string;
  description?: string;
  phrases: string[];
  steps: BusinessFlowStep[];
  sourceFile: string;
}

export interface MatchedBusinessFlow {
  flow: BusinessFlow;
  matchReason: 'phrase' | 'file' | 'both';
  matchedPhrases: string[];
  matchedFiles: string[];
}

export interface FlowVerificationIssue {
  flowId: string;
  sourceFile: string;
  stepIndex: number;
  reason: string;
}

export interface FlowVerificationReport {
  flowsDir: string;
  exists: boolean;
  valid: boolean;
  totalFlows: number;
  totalSteps: number;
  issues: FlowVerificationIssue[];
}

export interface TouchedFlowsReport {
  baseRef: string;
  changedFiles: string[];
  touchedFlows: Array<{
    flow: BusinessFlow;
    matchedFiles: string[];
  }>;
}

const FLOWS_RELATIVE_DIR = path.join('.ace', 'flows');

function normalizeSlashPath(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\.\//, '');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isSafeRepoRelativePath(repoRoot: string, candidate: string): string | null {
  const resolved = path.resolve(repoRoot, candidate);
  const rel = path.relative(repoRoot, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return null;
  }
  return resolved;
}

function symbolExistsInContent(content: string, symbol: string): boolean {
  const parts = symbol
    .split('.')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return false;
  if (parts.length === 1) {
    return new RegExp(`\\b${escapeRegExp(parts[0])}\\b`).test(content);
  }
  if (new RegExp(`\\b${escapeRegExp(symbol)}\\b`).test(content)) {
    return true;
  }
  return parts.every((part) => new RegExp(`\\b${escapeRegExp(part)}\\b`).test(content));
}

/**
 * 加载仓库 .ace/flows/*.json 中声明的全部业务流程（按 id 确定性排序）
 */
export function loadBusinessFlows(repoPath: string): BusinessFlow[] {
  const normalizedRepo = path.resolve(repoPath);
  const flowsDir = path.join(normalizedRepo, FLOWS_RELATIVE_DIR);

  if (!fs.existsSync(flowsDir) || !fs.statSync(flowsDir).isDirectory()) {
    return [];
  }

  const fileNames = fs
    .readdirSync(flowsDir)
    .filter((name) => name.endsWith('.json'))
    .sort((a, b) => a.localeCompare(b));

  const flows: BusinessFlow[] = [];
  for (const name of fileNames) {
    const fullPath = path.join(flowsDir, name);
    const relSource = normalizeSlashPath(path.relative(normalizedRepo, fullPath));
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(fullPath, 'utf-8'));
    } catch (err) {
      throw new Error(`Invalid JSON in ${relSource}: ${(err as Error).message}`);
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`${relSource} must be a JSON object`);
    }

    const raw = parsed as Record<string, unknown>;
    const id =
      typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : name.replace(/\.json$/i, '');
    const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : id;
    const description =
      typeof raw.description === 'string' && raw.description.trim()
        ? raw.description.trim()
        : undefined;
    const phrases = Array.isArray(raw.phrases)
      ? raw.phrases
          .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          .map((item) => item.trim())
      : [];

    if (!Array.isArray(raw.steps) || raw.steps.length === 0) {
      throw new Error(`${relSource} must contain a non-empty "steps" array`);
    }

    const steps: BusinessFlowStep[] = raw.steps.map((stepRaw, idx) => {
      if (!stepRaw || typeof stepRaw !== 'object' || Array.isArray(stepRaw)) {
        throw new Error(`${relSource} step[${idx}] must be an object`);
      }
      const step = stepRaw as Record<string, unknown>;
      const role = typeof step.role === 'string' && step.role.trim() ? step.role.trim() : 'step';
      const symbol =
        typeof step.symbol === 'string' && step.symbol.trim() ? step.symbol.trim() : undefined;
      const file =
        typeof step.file === 'string' && step.file.trim()
          ? normalizeSlashPath(step.file.trim())
          : undefined;
      const via = typeof step.via === 'string' && step.via.trim() ? step.via.trim() : undefined;
      const note = typeof step.note === 'string' && step.note.trim() ? step.note.trim() : undefined;
      return { role, symbol, file, via, note };
    });

    flows.push({
      id,
      title,
      description,
      phrases,
      steps,
      sourceFile: relSource,
    });
  }

  flows.sort((a, b) => a.id.localeCompare(b.id));
  return flows;
}

/**
 * 按查询短语或命中的文件路径匹配关联业务流程
 */
export function matchBusinessFlows(
  repoPath: string,
  query: string,
  retrievedFiles: readonly string[] = [],
): MatchedBusinessFlow[] {
  const flows = loadBusinessFlows(repoPath);
  if (flows.length === 0) {
    return [];
  }

  const normalizedQuery = normalizeDomainPhrase(query, true);
  const normalizedRetrieved = new Set(retrievedFiles.map((f) => normalizeSlashPath(f)));

  const matched: MatchedBusinessFlow[] = [];
  for (const flow of flows) {
    const matchedPhrases: string[] = [];
    for (const phrase of flow.phrases) {
      if (matchesWholePhrase(normalizedQuery, normalizeDomainPhrase(phrase, true))) {
        matchedPhrases.push(phrase);
      }
    }

    const matchedFiles: string[] = [];
    for (const step of flow.steps) {
      if (step.file && normalizedRetrieved.has(step.file)) {
        if (!matchedFiles.includes(step.file)) {
          matchedFiles.push(step.file);
        }
      }
    }

    if (matchedPhrases.length > 0 || matchedFiles.length > 0) {
      const matchReason =
        matchedPhrases.length > 0 && matchedFiles.length > 0
          ? 'both'
          : matchedPhrases.length > 0
            ? 'phrase'
            : 'file';
      matched.push({
        flow,
        matchReason,
        matchedPhrases,
        matchedFiles,
      });
    }
  }

  // 短语+文件双命中优先，其次短语命中，最后文件命中
  const rank = (reason: MatchedBusinessFlow['matchReason']): number =>
    reason === 'both' ? 0 : reason === 'phrase' ? 1 : 2;
  matched.sort(
    (a, b) => rank(a.matchReason) - rank(b.matchReason) || a.flow.id.localeCompare(b.flow.id),
  );

  return matched;
}

/**
 * 将命中的业务流程格式化为置于代码片段之前的紧凑护栏摘要
 */
export function formatBusinessFlowsForContext(
  matchedFlows: readonly MatchedBusinessFlow[],
): string {
  if (matchedFlows.length === 0) {
    return '';
  }

  const lines: string[] = ['### Business Flows & Guardrails'];
  for (const { flow } of matchedFlows) {
    lines.push(
      `- **${flow.title}** (\`${flow.id}\`)${flow.description ? `: ${flow.description}` : ''}`,
    );
    for (const step of flow.steps) {
      const location = [step.symbol, step.file].filter(Boolean).join(' @ ');
      const via = step.via ? ` _(via ${step.via})_` : '';
      const note = step.note ? ` — **Guardrail:** ${step.note}` : '';
      lines.push(`  - \`[${step.role}]\` ${location || '(unspecified)'}${via}${note}`);
    }
  }
  return lines.join('\n');
}

/**
 * 校验 .ace/flows/*.json 中的文件与符号是否存在（用于 CI 漂移门禁）
 */
export async function verifyBusinessFlows(repoPath: string): Promise<FlowVerificationReport> {
  const normalizedRepo = path.resolve(repoPath);
  const flowsDir = path.join(normalizedRepo, FLOWS_RELATIVE_DIR);

  if (!fs.existsSync(flowsDir) || !fs.statSync(flowsDir).isDirectory()) {
    return {
      flowsDir,
      exists: false,
      valid: true,
      totalFlows: 0,
      totalSteps: 0,
      issues: [],
    };
  }

  const flows = loadBusinessFlows(normalizedRepo);
  const issues: FlowVerificationIssue[] = [];
  let totalSteps = 0;

  let repoContents: string[] | null = null;
  const loadRepoContents = async (): Promise<string[]> => {
    if (repoContents !== null) return repoContents;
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
    repoContents = contents;
    return contents;
  };

  for (const flow of flows) {
    for (let i = 0; i < flow.steps.length; i++) {
      totalSteps += 1;
      const step = flow.steps[i];

      if (!step.file && !step.symbol) {
        issues.push({
          flowId: flow.id,
          sourceFile: flow.sourceFile,
          stepIndex: i,
          reason: 'Step must declare at least "file" or "symbol"',
        });
        continue;
      }

      if (step.file) {
        const resolved = isSafeRepoRelativePath(normalizedRepo, step.file);
        if (!resolved) {
          issues.push({
            flowId: flow.id,
            sourceFile: flow.sourceFile,
            stepIndex: i,
            reason: `File path escapes repository root: ${step.file}`,
          });
          continue;
        }
        if (!fs.existsSync(resolved)) {
          issues.push({
            flowId: flow.id,
            sourceFile: flow.sourceFile,
            stepIndex: i,
            reason: `Referenced file does not exist: ${step.file}`,
          });
          continue;
        }
        if (step.symbol) {
          const content = fs.readFileSync(resolved, 'utf-8');
          if (!symbolExistsInContent(content, step.symbol)) {
            issues.push({
              flowId: flow.id,
              sourceFile: flow.sourceFile,
              stepIndex: i,
              reason: `Symbol "${step.symbol}" not found in ${step.file}`,
            });
          }
        }
      } else if (step.symbol) {
        const contents = await loadRepoContents();
        if (!contents.some((text) => symbolExistsInContent(text, step.symbol as string))) {
          issues.push({
            flowId: flow.id,
            sourceFile: flow.sourceFile,
            stepIndex: i,
            reason: `Symbol "${step.symbol}" not found in repository source files`,
          });
        }
      }
    }
  }

  return {
    flowsDir,
    exists: true,
    valid: issues.length === 0,
    totalFlows: flows.length,
    totalSteps,
    issues,
  };
}

/**
 * 基于 git diff 检测当前变更触及了哪些已声明的业务流程
 */
export function findTouchedBusinessFlows(repoPath: string, baseRef = 'HEAD'): TouchedFlowsReport {
  const normalizedRepo = path.resolve(repoPath);
  const flows = loadBusinessFlows(normalizedRepo);

  const changedSet = new Set<string>();
  const diffRes = spawnSync('git', ['diff', '--name-only', baseRef], {
    cwd: normalizedRepo,
    encoding: 'utf-8',
    timeout: 5000,
    windowsHide: true,
  });

  if (diffRes.status === 0 && diffRes.stdout) {
    for (const line of diffRes.stdout.split(/\r?\n/)) {
      const trimmed = normalizeSlashPath(line.trim());
      if (trimmed) changedSet.add(trimmed);
    }
  }

  // 当与 HEAD 对比时，一并纳入未追踪文件以便本地开发阶段也能即时识别
  if (baseRef === 'HEAD') {
    const statusRes = spawnSync('git', ['status', '--porcelain'], {
      cwd: normalizedRepo,
      encoding: 'utf-8',
      timeout: 5000,
      windowsHide: true,
    });
    if (statusRes.status === 0 && statusRes.stdout) {
      for (const line of statusRes.stdout.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const rawPath = line.slice(3).trim();
        const arrowIdx = rawPath.indexOf(' -> ');
        const effective = normalizeSlashPath(arrowIdx >= 0 ? rawPath.slice(arrowIdx + 4) : rawPath);
        if (effective) changedSet.add(effective);
      }
    }
  }

  const changedFiles = Array.from(changedSet).sort((a, b) => a.localeCompare(b));
  const touchedFlows: Array<{ flow: BusinessFlow; matchedFiles: string[] }> = [];

  for (const flow of flows) {
    const matchedFiles = Array.from(
      new Set(
        flow.steps.map((s) => s.file).filter((f): f is string => Boolean(f && changedSet.has(f))),
      ),
    ).sort((a, b) => a.localeCompare(b));

    if (matchedFiles.length > 0) {
      touchedFlows.push({ flow, matchedFiles });
    }
  }

  return {
    baseRef,
    changedFiles,
    touchedFlows,
  };
}
