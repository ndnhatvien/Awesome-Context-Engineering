/**
 * 可复现代码库检索评测引擎 (Reproducible Repo Benchmark)
 *
 * 在固定 Git Commit 快照（或指定工作目录）上运行真实查询，端到端对比：
 * 1. rg (ripgrep 多词项覆盖度基线，缺失 rg 二进制时回退到等价行扫描并显式标注)
 * 2. ace-lexical-packer (离线零 API Key：AST SemanticSplitter + FTS5 + PathRecall + RRF + ContextPacker)
 * 3. ace-skeleton (同上检索链路 + AST Skeleton 渐进式折叠)
 * 4. ace-hybrid (可选 --hybrid：完整 Vector + FTS + Path + Reranker + GraphExpander + ContextPacker)
 */

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { checkEmbeddingEnv, checkRerankerEnv } from '../../config.js';
import { batchUpsert, closeDb, type FileMeta, generateProjectId, initDb } from '../../db/index.js';
import { buildChunkFtsDoc } from '../../indexer/index.js';
import { SavingsLedger } from '../../ledger/SavingsLedger.js';
import { formatRetrievalMcpResponse } from '../../mcp/tools/codebaseRetrieval.js';
import { crawl } from '../../scanner/crawler.js';
import { initFilter } from '../../scanner/filter.js';
import { applyGeneratedFilePenalty } from '../../scanner/generatedFiles.js';
import { scan } from '../../scanner/index.js';
import { processFiles } from '../../scanner/processor.js';
import { getProjectDataDir } from '../../utils/paths.js';
import type { ChunkRecord } from '../../vectorStore/index.js';
import { closeVectorStore } from '../../vectorStore/index.js';
import { ContextPacker } from '../ContextPacker.js';
import { DEFAULT_CONFIG } from '../config.js';
import { batchUpsertChunkFts, type ChunkFtsDoc, searchChunksFts, searchFilesFts } from '../fts.js';
import { searchPaths } from '../PathRecall.js';
import { buildQueryChannels } from '../queryChannels.js';
import { buildRetrievalPlan } from '../RetrievalPlan.js';
import { applyPreRerankPerFileCap, SearchService } from '../SearchService.js';
import type { ContextPack, ScoredChunk, SearchConfig } from '../types.js';
import { evaluateBenchmarkCases } from './metrics.js';
import type { BenchmarkCase, BenchmarkSummary } from './types.js';

export type ReproTaskCategory = 'bug_localization' | 'architecture_intent' | 'multi_file_edit';

export interface ReproBenchmarkTask {
  id: string;
  category: ReproTaskCategory;
  query: string;
  technicalTerms?: string[];
  relevant: Record<string, number>;
  targetSymbols: string[];
}

export interface ReproBenchmarkDataset {
  datasetId: string;
  description?: string;
  pinnedCommit: string;
  tokenBudget: number;
  cases: ReproBenchmarkTask[];
}

export interface DistributionStats {
  mean: number;
  p50: number;
  p95: number;
}

export interface PerQueryEngineRecord {
  id: string;
  category: ReproTaskCategory;
  rankedFiles: string[];
  latencyMs: number;
  deliveredTokens: number;
  taskReadyWithinBudget: boolean;
  matchedSymbolsWithinBudget: number;
  totalTargetSymbols: number;
}

export interface EngineEvaluationReport {
  engine: string;
  backendNote?: string;
  indexTimeMs: number;
  ranking: BenchmarkSummary;
  taskReadyRate: number;
  taskReadyByCategory: Record<string, number>;
  latencyMs: DistributionStats;
  deliveredTokens: DistributionStats;
  perQuery: PerQueryEngineRecord[];
}

export interface ReproBenchmarkReport {
  datasetId: string;
  datasetPath: string;
  pinnedCommit: string;
  resolvedCommit: string;
  snapshotMode: 'git-worktree' | 'working-tree';
  commitMismatch: boolean;
  tokenBudget: number;
  kValues: number[];
  evaluatedAt: string;
  environment: {
    platform: string;
    arch: string;
    nodeVersion: string;
    rgBackend: 'ripgrep-binary' | 'node-line-grep-fallback';
  };
  corpusStats: {
    indexedFiles: number;
    totalChunks: number;
  };
  engines: EngineEvaluationReport[];
}

export interface RunReproBenchmarkOptions {
  datasetPath: string;
  repoPath?: string;
  kValues?: number[];
  tokenBudget?: number;
  useWorkingTree?: boolean;
  includeHybrid?: boolean;
  rgTopFilesToRead?: number;
}

const QUERY_STOP_WORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'against',
  'apply',
  'before',
  'between',
  'by',
  'can',
  'checked',
  'does',
  'do',
  'during',
  'enforce',
  'for',
  'from',
  'how',
  'if',
  'in',
  'into',
  'is',
  'it',
  'its',
  'making',
  'module',
  'not',
  'of',
  'on',
  'or',
  'out',
  'prevent',
  'so',
  'such',
  'that',
  'the',
  'their',
  'to',
  'used',
  'using',
  'when',
  'where',
  'which',
  'while',
  'with',
  'without',
]);

/**
 * 加载并校验可复现评测数据集 JSON
 */
export async function loadReproBenchmarkDataset(
  datasetPath: string,
): Promise<ReproBenchmarkDataset> {
  const absPath = path.resolve(datasetPath);
  const rawText = await fsp.readFile(absPath, 'utf-8');
  const parsed = JSON.parse(rawText) as Partial<ReproBenchmarkDataset>;

  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Benchmark dataset must be a JSON object');
  }
  if (!parsed.datasetId || typeof parsed.datasetId !== 'string') {
    throw new Error('datasetId must be a non-empty string');
  }
  if (!parsed.pinnedCommit || typeof parsed.pinnedCommit !== 'string') {
    throw new Error('pinnedCommit must be a non-empty string');
  }
  if (!Array.isArray(parsed.cases) || parsed.cases.length === 0) {
    throw new Error('cases must be a non-empty array');
  }

  const tokenBudget =
    typeof parsed.tokenBudget === 'number' && parsed.tokenBudget > 0 ? parsed.tokenBudget : 4000;

  const cases: ReproBenchmarkTask[] = parsed.cases.map((item, idx) => {
    if (!item || typeof item !== 'object') {
      throw new Error(`Case #${idx + 1} must be an object`);
    }
    if (!item.id || !item.query || !item.category) {
      throw new Error(`Case #${idx + 1} requires id, category, and query`);
    }
    if (!item.relevant || typeof item.relevant !== 'object') {
      throw new Error(`Case ${item.id} requires a relevant file relevance map`);
    }
    if (!Array.isArray(item.targetSymbols) || item.targetSymbols.length === 0) {
      throw new Error(`Case ${item.id} requires non-empty targetSymbols`);
    }
    return {
      id: item.id,
      category: item.category,
      query: item.query,
      ...(Array.isArray(item.technicalTerms) ? { technicalTerms: item.technicalTerms } : {}),
      relevant: item.relevant,
      targetSymbols: item.targetSymbols,
    };
  });

  return {
    datasetId: parsed.datasetId,
    description: parsed.description,
    pinnedCommit: parsed.pinnedCommit,
    tokenBudget,
    cases,
  };
}

function computePercentile(sortedValues: readonly number[], p: number): number {
  if (sortedValues.length === 0) return 0;
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1),
  );
  return sortedValues[idx];
}

export function computeDistributionStats(values: readonly number[]): DistributionStats {
  if (values.length === 0) {
    return { mean: 0, p50: 0, p95: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    mean: Math.round((sum / sorted.length) * 100) / 100,
    p50: Math.round(computePercentile(sorted, 50) * 100) / 100,
    p95: Math.round(computePercentile(sorted, 95) * 100) / 100,
  };
}

/**
 * 提取用于 rg 检索的有效词项（保留精确符号并剔除自然语言疑问停用词）
 */
export function extractRgQueryTerms(query: string, technicalTerms?: readonly string[]): string[] {
  const ordered: string[] = [];
  const seen = new Set<string>();

  const pushTerm = (raw: string) => {
    const cleaned = raw.trim();
    if (cleaned.length < 2) return;
    const lower = cleaned.toLowerCase();
    if (QUERY_STOP_WORDS.has(lower) || seen.has(lower)) return;
    seen.add(lower);
    ordered.push(cleaned);
  };

  for (const term of technicalTerms ?? []) {
    pushTerm(term);
  }

  const tokens = query.match(/[A-Za-z_][A-Za-z0-9_]*|[0-9]+/g) ?? [];
  for (const token of tokens) {
    pushTerm(token);
  }

  return ordered.slice(0, 24);
}

function escapeRegexLiteral(term: string): string {
  return term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function detectRipgrepBinary(): boolean {
  try {
    const probe = spawnSync('rg', ['--version'], {
      encoding: 'utf-8',
      timeout: 3000,
      windowsHide: true,
    });
    return probe.status === 0;
  } catch {
    return false;
  }
}

interface SnapshotHandle {
  snapshotDir: string;
  resolvedCommit: string;
  snapshotMode: 'git-worktree' | 'working-tree';
  commitMismatch: boolean;
  cleanup: () => void;
}

function resolveGitCommitShort(cwd: string, rev = 'HEAD'): string | null {
  try {
    const res = spawnSync('git', ['rev-parse', '--short=7', `${rev}^{commit}`], {
      cwd,
      encoding: 'utf-8',
      timeout: 5000,
      windowsHide: true,
    });
    if (res.status === 0 && res.stdout.trim()) {
      return res.stdout.trim();
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * 在可能时通过 git worktree 物化固定 commit 的只读临时快照，确保评测结果不受后续提交影响
 */
function prepareRepoSnapshot(
  repoPath: string,
  pinnedCommit: string,
  useWorkingTree: boolean,
): SnapshotHandle {
  const absRepo = path.resolve(repoPath);
  const headShort = resolveGitCommitShort(absRepo, 'HEAD') ?? 'unknown';
  const pinnedShort = resolveGitCommitShort(absRepo, pinnedCommit);

  if (useWorkingTree || !pinnedShort) {
    return {
      snapshotDir: absRepo,
      resolvedCommit: headShort,
      snapshotMode: 'working-tree',
      commitMismatch: !headShort.startsWith(pinnedCommit.slice(0, 7)),
      cleanup: () => {},
    };
  }

  const tempWorktreeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ace-repro-worktree-'));
  const addRes = spawnSync(
    'git',
    ['worktree', 'add', '--detach', '--quiet', tempWorktreeDir, pinnedCommit],
    {
      cwd: absRepo,
      encoding: 'utf-8',
      timeout: 30_000,
      windowsHide: true,
    },
  );

  if (addRes.status !== 0) {
    fs.rmSync(tempWorktreeDir, { recursive: true, force: true });
    return {
      snapshotDir: absRepo,
      resolvedCommit: headShort,
      snapshotMode: 'working-tree',
      commitMismatch: !headShort.startsWith(pinnedCommit.slice(0, 7)),
      cleanup: () => {},
    };
  }

  return {
    snapshotDir: tempWorktreeDir,
    resolvedCommit: pinnedShort,
    snapshotMode: 'git-worktree',
    commitMismatch: false,
    cleanup: () => {
      try {
        spawnSync('git', ['worktree', 'remove', '--force', tempWorktreeDir], {
          cwd: absRepo,
          encoding: 'utf-8',
          timeout: 15_000,
          windowsHide: true,
        });
      } finally {
        fs.rmSync(tempWorktreeDir, { recursive: true, force: true });
      }
    },
  };
}

/**
 * 检查预算窗口内的交付文本是否完整覆盖任务所需的全部目标符号
 */
export function evaluateTaskReadinessWithinBudget(
  deliveredText: string,
  targetSymbols: readonly string[],
  tokenBudget: number,
): { ready: boolean; matchedCount: number } {
  if (targetSymbols.length === 0) {
    return { ready: true, matchedCount: 0 };
  }
  const maxChars = Math.max(1, Math.floor(tokenBudget * 3.8));
  const budgetedWindow = deliveredText.slice(0, maxChars);

  let matchedCount = 0;
  for (const symbol of targetSymbols) {
    if (budgetedWindow.includes(symbol)) {
      matchedCount += 1;
    }
  }

  return {
    ready: matchedCount === targetSymbols.length,
    matchedCount,
  };
}

function summarizeEngineEvaluation(
  engine: string,
  indexTimeMs: number,
  tasks: readonly ReproBenchmarkTask[],
  records: PerQueryEngineRecord[],
  kValues: readonly number[],
  backendNote?: string,
): EngineEvaluationReport {
  const benchmarkCases: BenchmarkCase[] = tasks.map((task, idx) => ({
    id: task.id,
    query: task.query,
    retrieved: records[idx].rankedFiles,
    relevant: task.relevant,
  }));

  const ranking = evaluateBenchmarkCases(benchmarkCases, kValues);
  const readyCount = records.filter((r) => r.taskReadyWithinBudget).length;
  const taskReadyRate = tasks.length > 0 ? readyCount / tasks.length : 0;

  const categoryBuckets = new Map<string, { total: number; ready: number }>();
  for (const rec of records) {
    const bucket = categoryBuckets.get(rec.category) ?? { total: 0, ready: 0 };
    bucket.total += 1;
    if (rec.taskReadyWithinBudget) bucket.ready += 1;
    categoryBuckets.set(rec.category, bucket);
  }

  const taskReadyByCategory: Record<string, number> = {};
  for (const [cat, bucket] of categoryBuckets.entries()) {
    taskReadyByCategory[cat] = bucket.total > 0 ? bucket.ready / bucket.total : 0;
  }

  return {
    engine,
    ...(backendNote ? { backendNote } : {}),
    indexTimeMs: Math.round(indexTimeMs * 100) / 100,
    ranking,
    taskReadyRate,
    taskReadyByCategory,
    latencyMs: computeDistributionStats(records.map((r) => r.latencyMs)),
    deliveredTokens: computeDistributionStats(records.map((r) => r.deliveredTokens)),
    perQuery: records,
  };
}

/**
 * 运行 rg 多词项覆盖基线评测
 */
function evaluateRgBaseline(params: {
  snapshotDir: string;
  tasks: readonly ReproBenchmarkTask[];
  allowedFiles: Map<string, string>;
  hasRgBinary: boolean;
  kValues: readonly number[];
  tokenBudget: number;
  rgTopFilesToRead: number;
}): EngineEvaluationReport {
  const { snapshotDir, tasks, allowedFiles, hasRgBinary, kValues, tokenBudget, rgTopFilesToRead } =
    params;
  const records: PerQueryEngineRecord[] = [];

  for (const task of tasks) {
    const started = performance.now();
    const terms = extractRgQueryTerms(task.query, task.technicalTerms);
    const termLowers = terms.map((t) => t.toLowerCase());
    const fileStats = new Map<string, { distinct: Set<string>; lineHits: number }>();

    if (terms.length > 0) {
      const pattern = terms.map(escapeRegexLiteral).join('|');

      if (hasRgBinary) {
        const rgRes = spawnSync(
          'rg',
          [
            '--ignore-case',
            '--no-heading',
            '--with-filename',
            '--no-line-number',
            '--color',
            'never',
            '--no-messages',
            '-e',
            pattern,
            '.',
          ],
          {
            cwd: snapshotDir,
            encoding: 'utf-8',
            maxBuffer: 32 * 1024 * 1024,
            timeout: 15_000,
            windowsHide: true,
          },
        );

        const stdout = rgRes.stdout || '';
        for (const rawLine of stdout.split(/\r?\n/)) {
          if (!rawLine) continue;
          const sepIdx = rawLine.indexOf(':');
          if (sepIdx <= 0) continue;
          const relPath = rawLine.slice(0, sepIdx).replace(/\\/g, '/').replace(/^\.\//, '');
          if (!allowedFiles.has(relPath)) continue;

          const matchedText = rawLine.slice(sepIdx + 1).toLowerCase();
          const stat = fileStats.get(relPath) ?? { distinct: new Set<string>(), lineHits: 0 };
          stat.lineHits += 1;
          for (const term of termLowers) {
            if (matchedText.includes(term)) {
              stat.distinct.add(term);
            }
          }
          fileStats.set(relPath, stat);
        }
      } else {
        const lineRegex = new RegExp(pattern, 'i');
        for (const [relPath, content] of allowedFiles.entries()) {
          for (const line of content.split(/\r?\n/)) {
            if (!lineRegex.test(line)) continue;
            const lowerLine = line.toLowerCase();
            const stat = fileStats.get(relPath) ?? { distinct: new Set<string>(), lineHits: 0 };
            stat.lineHits += 1;
            for (const term of termLowers) {
              if (lowerLine.includes(term)) {
                stat.distinct.add(term);
              }
            }
            fileStats.set(relPath, stat);
          }
        }
      }
    }

    const rankedFiles = Array.from(fileStats.entries())
      .sort((left, right) => {
        // 按不同查询词覆盖数优先排序；相同覆盖度时偏向更聚焦的文件（词密度更高）
        const distinctDiff = right[1].distinct.size - left[1].distinct.size;
        if (distinctDiff !== 0) return distinctDiff;
        const leftSize = Math.max(200, allowedFiles.get(left[0])?.length ?? 1000);
        const rightSize = Math.max(200, allowedFiles.get(right[0])?.length ?? 1000);
        const leftDensity = left[1].lineHits / Math.log2(leftSize);
        const rightDensity = right[1].lineHits / Math.log2(rightSize);
        if (Math.abs(rightDensity - leftDensity) > 1e-6) return rightDensity - leftDensity;
        return left[0].localeCompare(right[0]);
      })
      .map(([filePath]) => filePath);

    // 无 ACE 的 Agent 在 rg 定位后需按序读取前 K 个完整文件
    const topFilesToRead = rankedFiles.slice(0, rgTopFilesToRead);
    const fullFilesPayload = topFilesToRead
      .map((filePath) => `## ${filePath}\n${allowedFiles.get(filePath) ?? ''}`)
      .join('\n\n---\n\n');

    const elapsedMs = performance.now() - started;
    const deliveredTokens = SavingsLedger.estimateTokens(fullFilesPayload);
    const readiness = evaluateTaskReadinessWithinBudget(
      fullFilesPayload,
      task.targetSymbols,
      tokenBudget,
    );

    records.push({
      id: task.id,
      category: task.category,
      rankedFiles,
      latencyMs: Math.round(elapsedMs * 100) / 100,
      deliveredTokens,
      taskReadyWithinBudget: readiness.ready,
      matchedSymbolsWithinBudget: readiness.matchedCount,
      totalTargetSymbols: task.targetSymbols.length,
    });
  }

  return summarizeEngineEvaluation(
    'rg-baseline',
    0,
    tasks,
    records,
    kValues,
    hasRgBinary
      ? `ripgrep binary (read top-${rgTopFilesToRead} full files)`
      : `node line-grep fallback (read top-${rgTopFilesToRead} full files)`,
  );
}

interface OfflineAceIndex {
  projectId: string;
  fileContents: Map<string, string>;
  chunksById: Map<string, ChunkRecord & { _distance: number }>;
  chunksByFile: Map<string, Array<ChunkRecord & { _distance: number }>>;
  indexTimeMs: number;
  totalChunks: number;
  cleanup: () => void;
}

/**
 * 构建完全离线的 ACE AST + SQLite FTS5 索引（无需远程/本地 Embedding 模型）
 */
async function buildOfflineAceIndex(snapshotDir: string): Promise<OfflineAceIndex> {
  const started = performance.now();
  const projectId = `bench_repro_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

  await initFilter(snapshotDir);
  const absPaths = await crawl(snapshotDir);
  const processed = await processFiles(snapshotDir, absPaths, new Map());

  const db = initDb(projectId);
  try {
    const fileContents = new Map<string, string>();
    const chunksById = new Map<string, ChunkRecord & { _distance: number }>();
    const chunksByFile = new Map<string, Array<ChunkRecord & { _distance: number }>>();
    const fileMetas: FileMeta[] = [];
    const ftsDocs: ChunkFtsDoc[] = [];

    for (const item of processed) {
      if ((item.status !== 'added' && item.status !== 'modified') || item.content === null) {
        continue;
      }
      fileContents.set(item.relPath, item.content);
      fileMetas.push({
        path: item.relPath,
        hash: item.hash,
        mtime: item.mtime,
        size: item.size,
        content: item.content,
        language: item.language,
        vectorIndexHash: null,
      });

      const fileRecords: Array<ChunkRecord & { _distance: number }> = [];
      for (let chunkIndex = 0; chunkIndex < item.chunks.length; chunkIndex++) {
        const chunk = item.chunks[chunkIndex];
        const chunkId = `${item.relPath}#${chunkIndex}`;
        const breadcrumb = chunk.metadata.contextPath.join(' > ');
        const record: ChunkRecord & { _distance: number } = {
          chunk_id: chunkId,
          file_path: item.relPath,
          file_hash: item.hash,
          chunk_index: chunkIndex,
          vector: [],
          display_code: chunk.displayCode,
          vector_text: chunk.vectorText,
          language: item.language,
          breadcrumb,
          start_index: chunk.metadata.startIndex,
          end_index: chunk.metadata.endIndex,
          raw_start: chunk.metadata.rawSpan.start,
          raw_end: chunk.metadata.rawSpan.end,
          vec_start: chunk.metadata.vectorSpan.start,
          vec_end: chunk.metadata.vectorSpan.end,
          _distance: 0,
        };
        chunksById.set(chunkId, record);
        fileRecords.push(record);
        ftsDocs.push(
          buildChunkFtsDoc({
            chunkId,
            filePath: item.relPath,
            chunkIndex,
            breadcrumb,
            displayCode: chunk.displayCode,
            language: item.language,
          }),
        );
      }
      if (fileRecords.length > 0) {
        fileRecords.sort((a, b) => a.chunk_index - b.chunk_index);
        chunksByFile.set(item.relPath, fileRecords);
      }
    }

    batchUpsert(db, fileMetas, { ftsMode: 'rebuild' });
    batchUpsertChunkFts(db, ftsDocs, { skipDelete: true });
    closeDb(db);

    const indexTimeMs = performance.now() - started;

    return {
      projectId,
      fileContents,
      chunksById,
      chunksByFile,
      indexTimeMs,
      totalChunks: ftsDocs.length,
      cleanup: () => {
        fs.rmSync(getProjectDataDir(projectId), { recursive: true, force: true });
      },
    };
  } catch (err) {
    try {
      closeDb(db);
    } catch {
      // ignore
    }
    fs.rmSync(getProjectDataDir(projectId), { recursive: true, force: true });
    throw err;
  }
}

/**
 * 在离线 ACE 索引上执行词法+路径 RRF 融合、同文件邻居/面包屑扩展与 ContextPacker 打包
 */
async function executeOfflineAceQuery(
  index: OfflineAceIndex,
  task: ReproBenchmarkTask,
  packConfig: SearchConfig,
): Promise<{ rankedFiles: string[]; pack: ContextPack }> {
  const db = initDb(index.projectId);
  try {
    const channels = buildQueryChannels({
      informationRequest: task.query,
      technicalTerms: task.technicalTerms,
    });
    const combinedQuery = task.technicalTerms?.length
      ? `${task.query} ${task.technicalTerms.join(' ')}`
      : task.query;
    const plan = buildRetrievalPlan(combinedQuery);

    const chunkHits = searchChunksFts(db, channels.lexicalQuery, 120);
    const fileHits = searchFilesFts(db, channels.lexicalQuery, 25);
    const pathHits = searchPaths(db, combinedQuery, 20);

    const queryTokens = extractRgQueryTerms(task.query, task.technicalTerms).map((t) =>
      t.toLowerCase(),
    );
    const scoreChunkTokenOverlap = (chunk: ChunkRecord): number => {
      const hay = `${chunk.breadcrumb}\n${chunk.display_code}`.toLowerCase();
      let hits = 0;
      for (const tok of queryTokens) {
        if (hay.includes(tok)) hits += 1;
      }
      return hits;
    };

    const pickBestFileChunks = (
      fileChunks: Array<ChunkRecord & { _distance: number }>,
      limit: number,
    ): Array<ChunkRecord & { _distance: number }> => {
      return [...fileChunks]
        .sort(
          (a, b) =>
            scoreChunkTokenOverlap(b) - scoreChunkTokenOverlap(a) || a.chunk_index - b.chunk_index,
        )
        .slice(0, limit);
    };

    const rrfK0 = packConfig.rrfK0;
    const wChunkLex = plan.useLexical ? Math.max(0.85, packConfig.wLex) : 0.65;
    const wFileLex = 0.45;
    const wPath = plan.usePath ? Math.max(0.45, packConfig.wPath) : 0.3;

    const scoreByChunkId = new Map<string, number>();

    // 对单文件施加每通道上限（与 DEFAULT_CONFIG.lexChunksPerFile 对齐），防止超大文件垄断召回列表
    const perFileChunkCounts = new Map<string, number>();
    let diverseLexRank = 0;
    for (const hit of chunkHits) {
      const seenInFile = perFileChunkCounts.get(hit.filePath) ?? 0;
      if (seenInFile >= packConfig.lexChunksPerFile) continue;
      perFileChunkCounts.set(hit.filePath, seenInFile + 1);
      const prev = scoreByChunkId.get(hit.chunkId) ?? 0;
      scoreByChunkId.set(hit.chunkId, prev + wChunkLex / (rrfK0 + diverseLexRank + 1));
      diverseLexRank += 1;
    }

    // 多文件精确符号逐词补充召回，确保跨文件修改任务中每个精确符号所在文件均能进候选池
    for (const term of task.technicalTerms ?? []) {
      const termHits = searchChunksFts(db, term, 10);
      termHits.forEach((hit, idx) => {
        const prev = scoreByChunkId.get(hit.chunkId) ?? 0;
        scoreByChunkId.set(hit.chunkId, prev + (wChunkLex * 0.8) / (rrfK0 + idx + 1));
      });
    }

    fileHits.forEach((hit, fileRank) => {
      const fileChunks = index.chunksByFile.get(hit.path);
      if (!fileChunks || fileChunks.length === 0) return;
      for (const chunk of pickBestFileChunks(fileChunks, 2)) {
        const prev = scoreByChunkId.get(chunk.chunk_id) ?? 0;
        scoreByChunkId.set(chunk.chunk_id, prev + wFileLex / (rrfK0 + fileRank + 1));
      }
    });

    pathHits.forEach((hit, pathRank) => {
      const fileChunks = index.chunksByFile.get(hit.filePath);
      if (!fileChunks || fileChunks.length === 0) return;
      for (const chunk of pickBestFileChunks(fileChunks, 2)) {
        const prev = scoreByChunkId.get(chunk.chunk_id) ?? 0;
        scoreByChunkId.set(chunk.chunk_id, prev + wPath / (rrfK0 + pathRank + 1));
      }
    });

    // 若携带精确技术术语，为命中术语的 chunk 提供精确匹配增益
    if (task.technicalTerms?.length) {
      for (const [chunkId, baseScore] of scoreByChunkId.entries()) {
        const rec = index.chunksById.get(chunkId);
        if (!rec) continue;
        let exactMatches = 0;
        for (const term of task.technicalTerms) {
          if (rec.display_code.includes(term) || rec.breadcrumb.includes(term)) {
            exactMatches += 1;
          }
        }
        if (exactMatches > 0) {
          scoreByChunkId.set(chunkId, baseScore * (1 + 0.35 * exactMatches));
        }
      }
    }

    const fusedCandidates: ScoredChunk[] = [];
    for (const [chunkId, rawScore] of scoreByChunkId.entries()) {
      const record = index.chunksById.get(chunkId);
      if (!record) continue;
      const penalizedScore = applyGeneratedFilePenalty(record.file_path, rawScore);
      fusedCandidates.push({
        filePath: record.file_path,
        chunkIndex: record.chunk_index,
        score: penalizedScore,
        source: 'lexical',
        record,
      });
    }

    fusedCandidates.sort((a, b) => b.score - a.score);

    // 完整文件排序列表（供 Recall@K / MRR / nDCG 公平对比）
    const rankedFiles: string[] = [];
    const seenFiles = new Set<string>();
    for (const cand of fusedCandidates) {
      if (!seenFiles.has(cand.filePath)) {
        seenFiles.add(cand.filePath);
        rankedFiles.push(cand.filePath);
      }
    }

    const maxSeeds = Math.max(8, plan.maxSeeds);
    const cappedSeeds = applyPreRerankPerFileCap(
      fusedCandidates,
      packConfig.preRerankPerFileCap,
    ).slice(0, maxSeeds);

    // E1 同文件邻居 (±1 hop) + E2 同面包屑前缀补全
    const expandedMap = new Map<string, ScoredChunk>();
    for (const seed of cappedSeeds) {
      expandedMap.set(seed.record.chunk_id, seed);
    }

    const additionalExpanded: ScoredChunk[] = [];
    for (const seed of cappedSeeds) {
      const siblings = index.chunksByFile.get(seed.filePath) ?? [];
      const bcParts = seed.record.breadcrumb
        .split('>')
        .map((p) => p.trim())
        .filter(Boolean);
      // contextPath[0] 是文件路径，至少包含二级作用域（如 Class / Namespace）时才做面包屑补全
      const scopePrefix = bcParts.length >= 2 ? `${bcParts[0]} > ${bcParts[1]}` : null;
      let bcAdded = 0;

      for (const sib of siblings) {
        if (expandedMap.has(sib.chunk_id)) continue;
        const dist = Math.abs(sib.chunk_index - seed.chunkIndex);
        if (dist <= 1 && plan.expandNeighbors) {
          const neighborChunk: ScoredChunk = {
            filePath: sib.file_path,
            chunkIndex: sib.chunk_index,
            score: seed.score * packConfig.decayNeighbor,
            source: 'neighbor',
            record: sib,
          };
          expandedMap.set(sib.chunk_id, neighborChunk);
          additionalExpanded.push(neighborChunk);
        } else if (
          scopePrefix &&
          bcAdded < packConfig.breadcrumbExpandLimit &&
          sib.breadcrumb.startsWith(scopePrefix)
        ) {
          const bcChunk: ScoredChunk = {
            filePath: sib.file_path,
            chunkIndex: sib.chunk_index,
            score: seed.score * packConfig.decayBreadcrumb,
            source: 'breadcrumb',
            record: sib,
          };
          expandedMap.set(sib.chunk_id, bcChunk);
          additionalExpanded.push(bcChunk);
          bcAdded += 1;
        }
      }
    }

    const packer = new ContextPacker(index.projectId, packConfig);
    const packedFiles = await packer.pack(Array.from(expandedMap.values()));

    return {
      rankedFiles,
      pack: {
        query: task.query,
        seeds: cappedSeeds,
        expanded: additionalExpanded,
        files: packedFiles,
      },
    };
  } finally {
    closeDb(db);
  }
}

async function evaluateOfflineAceModes(params: {
  index: OfflineAceIndex;
  tasks: readonly ReproBenchmarkTask[];
  kValues: readonly number[];
  tokenBudget: number;
}): Promise<[EngineEvaluationReport, EngineEvaluationReport]> {
  const { index, tasks, kValues, tokenBudget } = params;
  const packConfig: SearchConfig = {
    ...DEFAULT_CONFIG,
    maxTotalChars: Math.floor(tokenBudget * 3.8),
  };

  const overviewRecords: PerQueryEngineRecord[] = [];
  const skeletonRecords: PerQueryEngineRecord[] = [];

  for (const task of tasks) {
    const started = performance.now();
    const { rankedFiles, pack } = await executeOfflineAceQuery(index, task, packConfig);
    const retrievalElapsedMs = performance.now() - started;

    // 1. Overview Mode
    const overviewStart = performance.now();
    const overviewResp = formatRetrievalMcpResponse(pack, {
      responseMode: 'overview',
      rawTopN: 5,
      includeGlobs: [],
      excludeGlobs: [],
      rawCodeBlocks: [],
    });
    const overviewMs = retrievalElapsedMs + (performance.now() - overviewStart);
    const overviewText = overviewResp.content[0]?.text ?? '';
    const overviewReadiness = evaluateTaskReadinessWithinBudget(
      overviewText,
      task.targetSymbols,
      tokenBudget,
    );

    overviewRecords.push({
      id: task.id,
      category: task.category,
      rankedFiles,
      latencyMs: Math.round(overviewMs * 100) / 100,
      deliveredTokens: SavingsLedger.estimateTokens(overviewText),
      taskReadyWithinBudget: overviewReadiness.ready,
      matchedSymbolsWithinBudget: overviewReadiness.matchedCount,
      totalTargetSymbols: task.targetSymbols.length,
    });

    // 2. Skeleton Mode
    const skelStart = performance.now();
    const skelResp = formatRetrievalMcpResponse(pack, {
      responseMode: 'skeleton',
      rawTopN: 5,
      includeGlobs: [],
      excludeGlobs: [],
      rawCodeBlocks: [],
    });
    const skelMs = retrievalElapsedMs + (performance.now() - skelStart);
    const skelText = skelResp.content[0]?.text ?? '';
    const skelReadiness = evaluateTaskReadinessWithinBudget(
      skelText,
      task.targetSymbols,
      tokenBudget,
    );

    skeletonRecords.push({
      id: task.id,
      category: task.category,
      rankedFiles,
      latencyMs: Math.round(skelMs * 100) / 100,
      deliveredTokens: SavingsLedger.estimateTokens(skelText),
      taskReadyWithinBudget: skelReadiness.ready,
      matchedSymbolsWithinBudget: skelReadiness.matchedCount,
      totalTargetSymbols: task.targetSymbols.length,
    });
  }

  return [
    summarizeEngineEvaluation(
      'ace-lexical-packer',
      index.indexTimeMs,
      tasks,
      overviewRecords,
      kValues,
      'offline AST chunks + FTS5 + PathRecall + RRF + ContextPacker (overview)',
    ),
    summarizeEngineEvaluation(
      'ace-skeleton',
      index.indexTimeMs,
      tasks,
      skeletonRecords,
      kValues,
      'offline AST chunks + FTS5 + PathRecall + RRF + ContextPacker (AST skeleton)',
    ),
  ];
}

async function evaluateHybridAceMode(params: {
  snapshotDir: string;
  tasks: readonly ReproBenchmarkTask[];
  kValues: readonly number[];
  tokenBudget: number;
}): Promise<EngineEvaluationReport> {
  const { snapshotDir, tasks, kValues, tokenBudget } = params;
  const embCheck = checkEmbeddingEnv();
  const rerankCheck = checkRerankerEnv();
  const missing = [...embCheck.missingVars, ...rerankCheck.missingVars];
  if (missing.length > 0) {
    throw new Error(
      `--hybrid 模式需要完整 Embedding 与 Reranker 配置，当前缺失: ${missing.join(', ')}`,
    );
  }

  // 若已在 working-tree 模式，创建临时目录副本以免覆盖用户现有项目索引
  const isolatedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ace-hybrid-bench-'));
  fs.cpSync(snapshotDir, isolatedDir, {
    recursive: true,
    filter: (src) => {
      const base = path.basename(src);
      return base !== 'node_modules' && base !== '.git' && base !== 'dist';
    },
  });

  const projectId = generateProjectId(isolatedDir);

  try {
    const indexStart = performance.now();
    await scan(isolatedDir, { force: true, vectorIndex: true });
    const indexTimeMs = performance.now() - indexStart;

    const service = new SearchService(projectId, isolatedDir, {
      neighborHops: 2,
      breadcrumbExpandLimit: 3,
      importFilesPerSeed: 0,
      chunksPerImportFile: 0,
      maxTotalChars: Math.floor(tokenBudget * 3.8),
    });
    await service.init();

    const records: PerQueryEngineRecord[] = [];
    try {
      for (const task of tasks) {
        const started = performance.now();
        const channels = buildQueryChannels({
          informationRequest: task.query,
          technicalTerms: task.technicalTerms,
        });
        const pack = await service.buildContextPack(channels.rerankQuery, channels);
        const resp = formatRetrievalMcpResponse(pack, {
          responseMode: 'overview',
          rawTopN: 5,
          includeGlobs: [],
          excludeGlobs: [],
          rawCodeBlocks: [],
        });
        const elapsedMs = performance.now() - started;

        const rankedFiles: string[] = [];
        const seen = new Set<string>();
        for (const f of pack.files) {
          if (!seen.has(f.filePath)) {
            seen.add(f.filePath);
            rankedFiles.push(f.filePath);
          }
        }
        for (const s of pack.seeds) {
          if (!seen.has(s.filePath)) {
            seen.add(s.filePath);
            rankedFiles.push(s.filePath);
          }
        }

        const text = resp.content[0]?.text ?? '';
        const readiness = evaluateTaskReadinessWithinBudget(text, task.targetSymbols, tokenBudget);
        records.push({
          id: task.id,
          category: task.category,
          rankedFiles,
          latencyMs: Math.round(elapsedMs * 100) / 100,
          deliveredTokens: SavingsLedger.estimateTokens(text),
          taskReadyWithinBudget: readiness.ready,
          matchedSymbolsWithinBudget: readiness.matchedCount,
          totalTargetSymbols: task.targetSymbols.length,
        });
      }
    } finally {
      await service.close();
      await closeVectorStore(projectId);
    }

    return summarizeEngineEvaluation(
      'ace-hybrid',
      indexTimeMs,
      tasks,
      records,
      kValues,
      'full Vector + FTS5 + PathRecall + Reranker + GraphExpander + ContextPacker',
    );
  } finally {
    fs.rmSync(getProjectDataDir(projectId), { recursive: true, force: true });
    fs.rmSync(isolatedDir, { recursive: true, force: true });
  }
}

/**
 * 运行完整的可复现基准评测并返回结构化报告
 */
export async function runReproducibleBenchmark(
  options: RunReproBenchmarkOptions,
): Promise<ReproBenchmarkReport> {
  const dataset = await loadReproBenchmarkDataset(options.datasetPath);
  const repoPath = path.resolve(options.repoPath ?? process.cwd());
  const kValues = [...new Set(options.kValues ?? [1, 3, 5])].sort((a, b) => a - b);
  const tokenBudget = options.tokenBudget ?? dataset.tokenBudget;
  const rgTopFilesToRead = options.rgTopFilesToRead ?? 5;
  const hasRgBinary = detectRipgrepBinary();

  const snapshot = prepareRepoSnapshot(
    repoPath,
    dataset.pinnedCommit,
    Boolean(options.useWorkingTree),
  );

  try {
    const offlineIndex = await buildOfflineAceIndex(snapshot.snapshotDir);
    try {
      const rgReport = evaluateRgBaseline({
        snapshotDir: snapshot.snapshotDir,
        tasks: dataset.cases,
        allowedFiles: offlineIndex.fileContents,
        hasRgBinary,
        kValues,
        tokenBudget,
        rgTopFilesToRead,
      });

      const [aceOverviewReport, aceSkeletonReport] = await evaluateOfflineAceModes({
        index: offlineIndex,
        tasks: dataset.cases,
        kValues,
        tokenBudget,
      });

      const engines: EngineEvaluationReport[] = [rgReport, aceOverviewReport, aceSkeletonReport];

      if (options.includeHybrid) {
        const hybridReport = await evaluateHybridAceMode({
          snapshotDir: snapshot.snapshotDir,
          tasks: dataset.cases,
          kValues,
          tokenBudget,
        });
        engines.push(hybridReport);
      }

      return {
        datasetId: dataset.datasetId,
        datasetPath: path.relative(repoPath, path.resolve(options.datasetPath)).replace(/\\/g, '/'),
        pinnedCommit: dataset.pinnedCommit,
        resolvedCommit: snapshot.resolvedCommit,
        snapshotMode: snapshot.snapshotMode,
        commitMismatch: snapshot.commitMismatch,
        tokenBudget,
        kValues,
        evaluatedAt: new Date().toISOString(),
        environment: {
          platform: process.platform,
          arch: process.arch,
          nodeVersion: process.version,
          rgBackend: hasRgBinary ? 'ripgrep-binary' : 'node-line-grep-fallback',
        },
        corpusStats: {
          indexedFiles: offlineIndex.fileContents.size,
          totalChunks: offlineIndex.totalChunks,
        },
        engines,
      };
    } finally {
      offlineIndex.cleanup();
    }
  } finally {
    snapshot.cleanup();
  }
}

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

/**
 * 将评测报告格式化为可复现 Markdown 文档
 */
export function formatReproBenchmarkMarkdown(report: ReproBenchmarkReport): string {
  const lines: string[] = [];
  lines.push(`# ACE Reproducible Benchmark Report (${report.datasetId})`);
  lines.push('');
  lines.push('## Metadata & Reproducibility');
  lines.push('');
  lines.push(
    `- **Dataset**: \`${report.datasetPath}\` (${report.engines[0]?.ranking.queryCount ?? 0} real tasks)`,
  );
  lines.push(
    `- **Pinned Commit**: \`${report.pinnedCommit}\` | **Evaluated Commit**: \`${report.resolvedCommit}\` (${report.snapshotMode}${report.commitMismatch ? ', ⚠️ commit mismatch' : ', exact match'})`,
  );
  lines.push(
    `- **Corpus Size**: ${report.corpusStats.indexedFiles} indexed files, ${report.corpusStats.totalChunks} AST chunks`,
  );
  lines.push(
    `- **Token Budget**: ${report.tokenBudget.toLocaleString('en-US')} tokens (~3.8 chars/token)`,
  );
  lines.push(
    `- **Environment**: \`${report.environment.platform}/${report.environment.arch}\`, Node \`${report.environment.nodeVersion}\`, rg backend: \`${report.environment.rgBackend}\``,
  );
  lines.push('- **Reproduce Command**:');
  lines.push('  ```bash');
  lines.push('  pnpm benchmark:repro');
  lines.push('  ```');
  lines.push('');

  lines.push('## Overall Comparison');
  lines.push('');
  const kHeaders = report.kValues.map((k) => `Recall@${k}`);
  const ndcgHeaders = report.kValues.map((k) => `nDCG@${k}`);
  lines.push(
    `| Engine | MRR | ${kHeaders.join(' | ')} | ${ndcgHeaders.join(' | ')} | TaskReady@${report.tokenBudget}t | Mean Tokens (p95) | Query p50 / p95 (ms) | Index (ms) |`,
  );
  lines.push(
    `|---|---:|${report.kValues.map(() => '---:').join('|')}|${report.kValues.map(() => '---:').join('|')}|---:|---:|---:|---:|`,
  );

  for (const eng of report.engines) {
    const recalls = report.kValues.map((k) => eng.ranking.recallAtK[String(k)].toFixed(3));
    const ndcgs = report.kValues.map((k) => eng.ranking.ndcgAtK[String(k)].toFixed(3));
    lines.push(
      `| \`${eng.engine}\` | ${eng.ranking.mrr.toFixed(3)} | ${recalls.join(' | ')} | ${ndcgs.join(' | ')} | **${pct(eng.taskReadyRate)}** | ${Math.round(eng.deliveredTokens.mean).toLocaleString('en-US')} (${Math.round(eng.deliveredTokens.p95).toLocaleString('en-US')}) | ${eng.latencyMs.p50.toFixed(1)} / ${eng.latencyMs.p95.toFixed(1)} | ${eng.indexTimeMs.toFixed(0)} |`,
    );
  }
  lines.push('');

  lines.push(
    `## Task-Resolution Readiness by Category (Budget = ${report.tokenBudget.toLocaleString('en-US')} tokens)`,
  );
  lines.push('');
  const categories = ['bug_localization', 'architecture_intent', 'multi_file_edit'];
  lines.push(`| Engine | ${categories.map((c) => `\`${c}\``).join(' | ')} | Notes |`);
  lines.push(`|---|${categories.map(() => '---:').join('|')}|---|`);
  for (const eng of report.engines) {
    const cells = categories.map((cat) => pct(eng.taskReadyByCategory[cat] ?? 0));
    lines.push(`| \`${eng.engine}\` | ${cells.join(' | ')} | ${eng.backendNote ?? ''} |`);
  }
  lines.push('');

  lines.push('## Interpretation Notes');
  lines.push('');
  lines.push(
    '- **`rg-baseline`** uses multi-term case-insensitive matching ranked by distinct query-term coverage and term density, then reads the top-5 matched files in order (simulating an agent without context packing). When large source files rank ahead of secondary files, reading whole files exhausts the 4,000-token budget before reaching all required target symbols.',
  );
  lines.push(
    "- **`ace-lexical-packer`** runs 100% offline with zero API keys using ACE's AST `SemanticSplitter`, SQLite FTS5 (`chunks_fts` + `files_fts`), `PathRecall`, RRF fusion, and `ContextPacker` to merge and slice only relevant code segments per file.",
  );
  lines.push(
    '- **`ace-skeleton`** applies AST skeleton folding on top of `ContextPacker`, further reducing delivered tokens while keeping signatures and `expand-chunk` pointers.',
  );
  lines.push(
    '- To evaluate full vector + reranker hybrid search on the same dataset when `EMBEDDINGS_*` and `RERANK_*` (or `EMBEDDINGS_PROVIDER=local`) are configured, run `pnpm benchmark:repro -- --hybrid`.',
  );

  return `${lines.join('\n')}\n`;
}
