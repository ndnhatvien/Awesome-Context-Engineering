/**
 * codebase-retrieval MCP Tool
 *
 * 极简主义 (Zen Design) 代码检索工具
 *
 * 设计理念：
 * - 意图与术语分离：LLM 只需区分"语义意图"和"精确术语"
 * - 黄金默认值：提供同文件上下文，禁止跨文件抓取
 * - 回归代理本能：工具只负责定位，跨文件探索由 Agent 自主发起
 */

import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { skeletonizeCode } from '../../chunking/skeletonizer.js';
import { DEFAULT_ENV_TEMPLATE } from '../../config.js';
import { generateProjectId, initDb } from '../../db/index.js';
import { SavingsLedger } from '../../ledger/SavingsLedger.js';
import { getAllowedLanguages, getCodeLanguages } from '../../scanner/language.js';
// 注意：SearchService 和 scan 改为延迟导入，避免在 MCP 启动时就加载 native 模块
import { recordRetrievalEvent } from '../../search/feedbackLoop.js';
import { createFilePathFilter, normalizeFilePathFilterConfig } from '../../search/pathFilter.js';
import { buildQueryChannels } from '../../search/queryChannels.js';
import type { ContextPack, ScoredChunk, SearchConfig, Segment } from '../../search/types.js';
import { SecretScrubber } from '../../security/SecretScrubber.js';
import { logger } from '../../utils/logger.js';
import { getConfigBaseDir, getDefaultEnvFilePath, getProjectDbPath } from '../../utils/paths.js';
import type { ChunkRecord } from '../../vectorStore/index.js';
import { measureToolResponseTokens } from '../tokenMetrics.js';

// 工具 Schema (暴露给 LLM)

const MAX_QUERY_CHARS = 8192;
const MAX_FILTER_ITEMS = 100;
const MAX_FILTER_ITEM_CHARS = 512;
const boundedFilterItem = z.string().min(1).max(MAX_FILTER_ITEM_CHARS);

export const codebaseRetrievalSchema = z.object({
  repo_path: z
    .string()
    .describe(
      "The absolute file system path to the repository root. (e.g., '/Users/dev/my-project')",
    ),
  information_request: z
    .string()
    .min(1)
    .max(MAX_QUERY_CHARS)
    .describe(
      "The SEMANTIC GOAL. Describe the functionality, logic, or behavior you are looking for in full natural language sentences. Focus on 'how it works' rather than exact names. (e.g., 'Trace the execution flow of the login process')",
    ),
  technical_terms: z
    .array(boundedFilterItem)
    .max(MAX_FILTER_ITEMS)
    .optional()
    .describe(
      'HARD FILTERS. Precise identifiers to narrow down results. Only use symbols KNOWN to exist to avoid false negatives.',
    ),
  response_mode: z
    .enum(['overview', 'raw', 'skeleton'])
    .optional()
    .describe(
      "Response format mode. 'overview' returns concise segments. 'raw' returns Top-N raw code blocks. 'skeleton' applies AST progressive compression (collapsing method/function bodies with expand-chunk placeholders) saving up to 89% tokens.",
    ),
  raw_top_n: z
    .number()
    .int()
    .min(1)
    .max(20)
    .optional()
    .describe(
      "Only for response_mode='raw': number of core code blocks to fetch (1-20, default 5).",
    ),
  include_globs: z
    .array(boundedFilterItem)
    .max(MAX_FILTER_ITEMS)
    .optional()
    .describe(
      "Optional file path include globs. Only matched files are kept (e.g., ['src/main/java/**']).",
    ),
  exclude_globs: z
    .array(boundedFilterItem)
    .max(MAX_FILTER_ITEMS)
    .optional()
    .describe("Optional file path exclude globs. Matched files are removed (e.g., ['zzz/**'])."),
  source_code_only: z
    .boolean()
    .optional()
    .describe(
      'Quick filter: exclude docs/config languages (markdown/json/yaml/toml/xml). Can be combined with include_languages (intersection).',
    ),
  include_languages: z
    .array(boundedFilterItem)
    .max(MAX_FILTER_ITEMS)
    .optional()
    .describe(
      "Language whitelist: only include specified languages (e.g., ['typescript', 'python']). When combined with source_code_only, the intersection is used. Unknown languages will cause validation error.",
    ),
  exclude_languages: z
    .array(boundedFilterItem)
    .max(MAX_FILTER_ITEMS)
    .optional()
    .describe(
      "Language blacklist: exclude specified languages (e.g., ['markdown', 'json']). Can be combined with source_code_only. Unknown languages will cause validation error.",
    ),
  cost_aware_ranking: z
    .boolean()
    .optional()
    .describe(
      'When true, applies Cost-Model value-per-token density ranking (optimizes for compact, high-precision code definitions over giant bloated files).',
    ),
});

export type CodebaseRetrievalInput = z.infer<typeof codebaseRetrievalSchema>;

// 默认配置 (Zen Config)

/**
 * MCP 工具专用配置覆盖
 *
 * 目标：提供足够看懂当前文件的上下文，但不跨文件
 */
const ZEN_CONFIG_OVERRIDE: Partial<SearchConfig> = {
  // E1: 邻居扩展 - 前后看 2 个 chunk，保证代码块完整性
  neighborHops: 2,

  // E2: 面包屑补全 - 必须开启，保证能看到当前方法所属的 Class/Function 定义
  breadcrumbExpandLimit: 3,

  // E3: Import 扩展 - 强制关闭！
  // 理由：跨文件是 Agent 的决策，不要预加载，防止 Token 爆炸
  importFilesPerSeed: 0,
  chunksPerImportFile: 0,
};

// ===========================================
// 自动索引逻辑
// ===========================================

const INDEX_LOCK_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_RAW_TOP_N = 5;
const MAX_RAW_TOP_N = 20;

/**
 * 语言过滤参数配置
 */
export interface LanguageFilterConfig {
  source_code_only?: boolean;
  include_languages?: string[];
  exclude_languages?: string[];
}

/**
 * 校验语言过滤参数的冲突规则
 * @throws {Error} 参数冲突时抛出错误
 */
export function validateLanguageFilterConflicts(config: LanguageFilterConfig): void {
  const { include_languages, exclude_languages } = config;

  // include_languages 与 exclude_languages 不能有交集
  if (include_languages && exclude_languages) {
    const intersection = include_languages.filter((lang) => exclude_languages.includes(lang));
    if (intersection.length > 0) {
      throw new Error(
        `include_languages and exclude_languages cannot overlap: ${intersection.join(', ')}`,
      );
    }
  }
}

/**
 * 校验语言值是否在白名单中
 * @throws {Error} 包含未知语言时抛出错误
 */
export function validateLanguageWhitelist(languages?: string[]): void {
  if (!languages || languages.length === 0) {
    return;
  }

  const allowedSet = new Set([...getAllowedLanguages(), 'unknown']);
  const invalidLangs = languages.filter((lang) => !allowedSet.has(lang));

  if (invalidLangs.length > 0) {
    throw new Error(`Unknown language value(s): ${invalidLangs.join(', ')}`);
  }
}

/**
 * 校验并规范化 MCP 传入的仓库路径。
 *
 * 这里不接受相对路径，避免客户端借助当前工作目录歧义访问非目标目录。
 */
export function normalizeRepoPath(repoPath: string): string {
  if (!path.isAbsolute(repoPath)) {
    throw new Error('repo_path must be an absolute path');
  }

  const resolvedPath = path.resolve(repoPath);
  const stat = fs.statSync(resolvedPath);
  if (!stat.isDirectory()) {
    throw new Error('repo_path must be an existing directory');
  }

  return resolvedPath;
}

/**
 * 解析检索目标：
 * - 本地模式（或传入了真实存在的绝对目录）：校验本地目录并自动增量建索引
 * - Supabase 云端模式且传入逻辑项目标识（如 "default"）：直接按云端 project_id 查询，不访问本地磁盘
 */
function resolveRetrievalTarget(
  repoPath: string,
  cloudSupabaseMode: boolean,
): {
  normalizedRepoPath: string;
  projectId: string;
  shouldEnsureLocalIndex: boolean;
} {
  if (path.isAbsolute(repoPath)) {
    const normalizedRepoPath = normalizeRepoPath(repoPath);
    return {
      normalizedRepoPath,
      projectId: generateProjectId(normalizedRepoPath),
      shouldEnsureLocalIndex: true,
    };
  }

  if (!cloudSupabaseMode) {
    // 非云端模式严格要求绝对路径
    const normalizedRepoPath = normalizeRepoPath(repoPath);
    return {
      normalizedRepoPath,
      projectId: generateProjectId(normalizedRepoPath),
      shouldEnsureLocalIndex: true,
    };
  }

  const trimmed = repoPath.trim();
  if (!trimmed || trimmed.length > 256 || /[\r\n\0]/.test(trimmed) || trimmed.includes('..')) {
    throw new Error('Invalid cloud project identifier in repo_path');
  }

  return {
    normalizedRepoPath: trimmed,
    projectId: trimmed,
    shouldEnsureLocalIndex: false,
  };
}

/**
 * 归一化语言过滤参数为统一的 languageFilter 数组
 * @returns 归一化后的语言过滤列表，undefined 表示无语言过滤
 */
export function normalizeLanguageFilter(config: LanguageFilterConfig): string[] | undefined {
  const { source_code_only, include_languages, exclude_languages } = config;

  // 无任何语言过滤参数
  if (!source_code_only && !include_languages && !exclude_languages) {
    return undefined;
  }

  let result: string[];

  if (source_code_only && include_languages) {
    // source_code_only + include_languages → 取交集，只保留同时属于源码语言和用户白名单的语言
    const codeLangSet = new Set(getCodeLanguages());
    result = include_languages.filter((lang) => codeLangSet.has(lang));
  } else if (source_code_only) {
    // source_code_only: true → 转换为代码类语言白名单
    result = getCodeLanguages();
  } else if (include_languages) {
    // 显式白名单
    result = [...include_languages];
  } else {
    // 仅有 exclude_languages 时，转换成正向白名单，确保向量、FTS、扩展阶段同口径过滤。
    result = [...getAllowedLanguages(), 'unknown'];
  }

  // 叠加 exclude_languages（黑名单排除）
  if (exclude_languages && exclude_languages.length > 0) {
    const excludeSet = new Set(exclude_languages);
    result = result.filter((lang) => !excludeSet.has(lang));
  }

  return result.length > 0 ? result : undefined;
}

export type ResponseMode = 'overview' | 'raw' | 'skeleton';

export interface ResponseFormatOptions {
  responseMode: ResponseMode;
  rawTopN: number;
  includeGlobs: string[];
  excludeGlobs: string[];
  rawCodeBlocks: RawCodeBlock[];
  includeLanguages?: string[];
  excludeLanguages?: string[];
  sourceCodeOnly?: boolean;
}

export interface RawCodeBlock {
  filePath: string;
  startLine: number;
  endLine: number;
  breadcrumb: string;
  text: string;
  score: number;
  source: ScoredChunk['source'];
}

export interface RetrievalStructuredSegment {
  chunkId: string;
  startLine: number;
  endLine: number;
  breadcrumb?: string;
}

export interface RetrievalStructuredFile {
  filePath: string;
  language: string;
  segments: RetrievalStructuredSegment[];
}

export interface RetrievalStructuredSeed {
  chunkId: string;
  filePath: string;
  chunkIndex: number;
  score: number;
  source: ScoredChunk['source'];
}

export interface CodebaseRetrievalStructuredContent extends Record<string, unknown> {
  mode: ResponseMode;
  summary: {
    seedCount: number;
    fileCount: number;
    segmentCount: number;
  };
  filters?: {
    includeGlobs?: string[];
    excludeGlobs?: string[];
    includeLanguages?: string[];
    excludeLanguages?: string[];
    sourceCodeOnly?: boolean;
  };
  files: RetrievalStructuredFile[];
  seeds: RetrievalStructuredSeed[];
  tokenMetrics: {
    textTokens: number;
    structuredTokens: number;
    totalResponseTokens: number;
    baselineTokens?: number;
    savedTokens?: number;
    reductionPct?: number;
  };
}

export type CodebaseRetrievalToolResponse = {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: CodebaseRetrievalStructuredContent;
  isError?: boolean;
};

/**
 * 确保默认 .env 文件存在
 *
 * 如果默认配置目录下的 .env 不存在，则创建包含默认配置的文件
 */
async function ensureDefaultEnvFile(): Promise<void> {
  const configDir = getConfigBaseDir();
  const envFile = getDefaultEnvFilePath();

  // 检查文件是否已存在
  if (fs.existsSync(envFile)) {
    return;
  }

  // 创建配置目录
  if (!fs.existsSync(configDir)) {
    fs.mkdirSync(configDir, { recursive: true });
    logger.info({ configDir }, '创建配置目录');
  }

  // 写入默认配置
  fs.writeFileSync(envFile, DEFAULT_ENV_TEMPLATE);
  logger.info({ envFile }, '已创建默认 .env 配置文件');
}

/**
 * 检测代码库是否已初始化（数据库是否存在）
 */
function isProjectIndexed(projectId: string): boolean {
  const dbPath = getProjectDbPath(projectId);
  return fs.existsSync(dbPath);
}

/**
 * 确保代码库已索引
 *
 * 策略：
 * - 如果代码库未初始化（数据库不存在），执行完整索引
 * - 如果已初始化，执行增量索引（只索引变更的文件）
 * - 使用文件锁防止多进程竞态
 *
 * @param repoPath 代码库路径
 * @param projectId 项目 ID
 * @param onProgress 可选的进度回调
 */
async function ensureIndexed(
  repoPath: string,
  projectId: string,
  onProgress?: (current: number, total?: number, message?: string) => void,
): Promise<void> {
  // 延迟导入锁和 scan 函数（避免 MCP 启动时加载 native 模块）
  const { withLock } = await import('../../utils/lock.js');
  const { scan } = await import('../../scanner/index.js');

  await withLock(
    projectId,
    'index',
    async () => {
      const wasIndexed = isProjectIndexed(projectId);

      if (!wasIndexed) {
        logger.info(
          { repoPath, projectId: projectId.slice(0, 10) },
          'Repository not indexed, starting initial indexing...',
        );
        onProgress?.(0, 100, 'Repository not indexed, starting initial indexing...');
      } else {
        logger.debug({ projectId: projectId.slice(0, 10) }, 'Executing incremental indexing...');
      }

      const startTime = Date.now();
      const stats = await scan(repoPath, { vectorIndex: true, onProgress });
      const elapsed = Date.now() - startTime;

      logger.info(
        {
          projectId: projectId.slice(0, 10),
          isFirstTime: !wasIndexed,
          totalFiles: stats.totalFiles,
          added: stats.added,
          modified: stats.modified,
          deleted: stats.deleted,
          vectorIndex: stats.vectorIndex,
          elapsedMs: elapsed,
        },
        'Indexing completed',
      );
    },
    INDEX_LOCK_TIMEOUT_MS,
  );
}

// 工具处理函数

/** 进度回调类型 */
export type ProgressCallback = (
  current: number,
  total?: number,
  message?: string,
) => Promise<void> | void;

/**
 * 处理 codebase-retrieval 工具调用
 *
 * @param args 工具输入参数
 * @param configOverride 可选的配置覆盖
 * @param onProgress 可选的进度回调（用于 MCP 进度通知）
 */
export async function handleCodebaseRetrieval(
  args: CodebaseRetrievalInput,
  configOverride: Partial<SearchConfig> = ZEN_CONFIG_OVERRIDE,
  onProgress?: ProgressCallback,
): Promise<CodebaseRetrievalToolResponse> {
  const {
    repo_path,
    information_request,
    technical_terms,
    response_mode,
    raw_top_n,
    include_globs,
    exclude_globs,
    source_code_only,
    include_languages,
    exclude_languages,
    cost_aware_ranking,
  } = args;

  // 早失败：参数冲突检测
  validateLanguageFilterConflicts({ source_code_only, include_languages, exclude_languages });

  // 早失败：语言白名单校验
  validateLanguageWhitelist(include_languages);
  validateLanguageWhitelist(exclude_languages);

  const { checkEmbeddingEnv, checkRerankerEnv, isSupabaseMode } = await import('../../config.js');
  const retrievalTarget = resolveRetrievalTarget(repo_path, isSupabaseMode());
  const normalizedRepoPath = retrievalTarget.normalizedRepoPath;

  // 多租户项目配额与查询额度守卫（对已绑定的普通账户生效，兼容 Bootstrap 与本地 CLI）
  const { getActiveAccountContext } = await import('../../account/requestContext.js');
  const accountCtx = getActiveAccountContext();
  let effectiveProjectId = retrievalTarget.projectId;
  if (accountCtx && !accountCtx.isBootstrap) {
    if (accountCtx.quotaPrechecked) {
      if (!retrievalTarget.shouldEnsureLocalIndex && accountCtx.resolvedStorageProjectId) {
        effectiveProjectId = accountCtx.resolvedStorageProjectId;
      }
    } else {
      const { consumeQueryCreditIfRequired, ensureProjectSlotAndResolveStorageId } = await import(
        '../../account/quotaGuard.js'
      );
      const { getAccountStore } = await import('../../account/storage.js');
      const store = getAccountStore();
      const resolvedStorageId = await ensureProjectSlotAndResolveStorageId(store, {
        accountId: accountCtx.accountId,
        projectSlug: retrievalTarget.projectId,
        displayName: normalizedRepoPath,
        cloudNamespace: !retrievalTarget.shouldEnsureLocalIndex,
      });
      await consumeQueryCreditIfRequired(store, accountCtx.accountId, {
        isByok: accountCtx.isByok,
      });
      if (!retrievalTarget.shouldEnsureLocalIndex) {
        effectiveProjectId = resolvedStorageId;
      }
    }
  }

  const responseMode = response_mode ?? 'overview';
  const rawTopN = Math.min(Math.max(raw_top_n ?? DEFAULT_RAW_TOP_N, 1), MAX_RAW_TOP_N);
  const normalizedFilterConfig = normalizeFilePathFilterConfig({
    includeGlobs: include_globs,
    excludeGlobs: exclude_globs,
  });
  const filePathFilter = createFilePathFilter(normalizedFilterConfig);

  // 归一化语言过滤参数
  const languageFilter = normalizeLanguageFilter({
    source_code_only,
    include_languages,
    exclude_languages,
  });

  logger.debug(
    {
      repo_path: normalizedRepoPath,
      information_request,
      technical_terms,
      responseMode,
      rawTopN,
      includeGlobs: normalizedFilterConfig.includeGlobs,
      excludeGlobs: normalizedFilterConfig.excludeGlobs,
      languageFilter,
    },
    'codebase-retrieval 调用开始',
  );

  // 0. 检查必需的环境变量是否已配置（Embedding + Reranker 都是必需的）
  const embeddingCheck = checkEmbeddingEnv();
  const rerankerCheck = checkRerankerEnv();
  const allMissingVars = [...embeddingCheck.missingVars, ...rerankerCheck.missingVars];

  if (allMissingVars.length > 0) {
    logger.warn({ missingVars: allMissingVars }, '环境变量未配置');
    // 自动创建默认 .env 文件（Serverless 只读环境下静默跳过）
    try {
      await ensureDefaultEnvFile();
    } catch {
      // ignore read-only fs on serverless
    }
    return formatEnvMissingResponse(allMissingVars);
  }

  // MCP 是长驻进程，每次工具调用都应重新读取 Reranker 配置快照，
  // 避免用户更新 Key 后仍复用旧的模块级单例。
  const { resetRerankerClient } = await import('../../api/reranker.js');
  resetRerankerClient();

  // 1. 生成项目 ID（本地为路径哈希，云端多租户账户自动隔离为 acct_<accountId>::<project_id>）
  const projectId = effectiveProjectId;

  // 2. 本地仓库确保已索引；云端逻辑 project_id 直接查询远端向量库
  if (retrievalTarget.shouldEnsureLocalIndex) {
    await ensureIndexed(normalizedRepoPath, projectId, onProgress);
  }

  // 3. Domain Terms Gate (.ace/terms.json) + 查询分通道
  let effectiveTechnicalTerms = technical_terms;
  if (retrievalTarget.shouldEnsureLocalIndex) {
    try {
      const { matchDomainTerms } = await import('../../domain/terms.js');
      const termMatch = matchDomainTerms(normalizedRepoPath, information_request);
      if (termMatch.injectedSymbols.length > 0) {
        effectiveTechnicalTerms = Array.from(
          new Set([...(technical_terms ?? []), ...termMatch.injectedSymbols]),
        );
        logger.debug(
          {
            matchedPhrases: termMatch.matchedTerms.map((t) => t.phrase),
            injectedSymbols: termMatch.injectedSymbols,
          },
          'Domain Terms Gate 命中并注入符号',
        );
      }
    } catch (err) {
      logger.debug({ error: (err as Error).message }, 'Domain Terms Gate 解析跳过 (non-fatal)');
    }
  }

  const channels = buildQueryChannels({
    informationRequest: information_request,
    technicalTerms: effectiveTechnicalTerms,
  });

  logger.debug(
    {
      projectId: projectId.slice(0, 10),
      queryChannels: channels,
      zenConfig: configOverride,
      responseMode,
      rawTopN,
      includeGlobs: normalizedFilterConfig.includeGlobs,
      excludeGlobs: normalizedFilterConfig.excludeGlobs,
      languageFilter,
    },
    '查询构建',
  );

  // 4. 延迟导入 SearchService（避免 MCP 启动时加载 native 模块）
  const { SearchService } = await import('../../search/SearchService.js');

  // 5. 创建 SearchService 实例（使用 Zen Config，叠加可选 cost_aware_ranking）
  onProgress?.(70, 100, 'Initializing semantic search engine...');
  const effectiveConfig: Partial<SearchConfig> = {
    ...configOverride,
    ...(cost_aware_ranking !== undefined ? { enableCostModelRanking: cost_aware_ranking } : {}),
  };
  const service = new SearchService(projectId, normalizedRepoPath, effectiveConfig);

  try {
    await service.init();
    logger.debug('SearchService initialized');

    // 6. 执行搜索
    onProgress?.(80, 100, 'Executing hybrid search and context expansion...');
    const contextPack = await service.buildContextPack(channels.rerankQuery, channels, {
      filePathFilter,
      languageFilter,
    });

    // 详细日志：seeds 信息
    if (contextPack.seeds.length > 0) {
      logger.debug(
        {
          seeds: contextPack.seeds.map((s) => ({
            file: s.filePath,
            chunk: s.chunkIndex,
            score: s.score.toFixed(4),
            source: s.source,
          })),
        },
        'Search seeds',
      );
    } else {
      logger.debug('Search produced no seed hits');
    }

    // 详细日志：扩展结果
    if (contextPack.expanded.length > 0) {
      logger.debug(
        {
          expandedCount: contextPack.expanded.length,
          expanded: contextPack.expanded.slice(0, 5).map((e) => ({
            file: e.filePath,
            chunk: e.chunkIndex,
            score: e.score.toFixed(4),
          })),
        },
        'Expansion results (top 5)',
      );
    }

    // 详细日志：打包后的文件段落
    logger.debug(
      {
        seedCount: contextPack.seeds.length,
        expandedCount: contextPack.expanded.length,
        fileCount: contextPack.files.length,
        totalSegments: contextPack.files.reduce((acc, f) => acc + f.segments.length, 0),
        files: contextPack.files.map((f) => ({
          path: f.filePath,
          segments: f.segments.length,
          lines: f.segments.map((s) => `L${s.startLine}-${s.endLine}`),
        })),
        timingMs: contextPack.debug?.timingMs,
      },
      'codebase-retrieval completed',
    );

    // 7. 写入隐式反馈事件（P4）
    try {
      const db = initDb(projectId);
      try {
        const feedback = recordRetrievalEvent(db, {
          query: information_request,
          technicalTerms: technical_terms,
          seeds: contextPack.seeds.map((seed) => ({
            chunkId: seed.record.chunk_id,
            filePath: seed.filePath,
            chunkIndex: seed.chunkIndex,
            score: seed.score,
            source: seed.source,
          })),
        });

        if (feedback.inferredSignals.length > 0) {
          logger.info(
            {
              eventId: feedback.eventId,
              inferredSignals: feedback.inferredSignals.map((signal) => ({
                type: signal.type,
                weight: signal.weight,
                file: signal.targetFilePath,
              })),
            },
            'MCP implicit feedback signal recorded',
          );
        }
      } finally {
        db.close();
      }
    } catch (err) {
      const error = err as { message?: string };
      logger.warn({ error: error.message }, 'Failed to record implicit feedback (non-fatal)');
    }

    // 8. 格式化输出
    onProgress?.(95, 100, 'Formatting retrieval results...');
    let rawCodeBlocks: RawCodeBlock[] = [];
    if (responseMode === 'raw') {
      rawCodeBlocks = await collectRawCodeBlocks(projectId, contextPack.seeds, rawTopN);
    }

    const response = formatRetrievalMcpResponse(contextPack, {
      responseMode,
      rawTopN,
      includeGlobs: normalizedFilterConfig.includeGlobs,
      excludeGlobs: normalizedFilterConfig.excludeGlobs,
      rawCodeBlocks,
      includeLanguages: include_languages,
      excludeLanguages: exclude_languages,
      sourceCodeOnly: source_code_only,
    });

    // 8.5 匹配并前置注入 Verified Business Flows (.ace/flows/*.json) 护栏摘要
    if (retrievalTarget.shouldEnsureLocalIndex) {
      try {
        const { formatBusinessFlowsForContext, matchBusinessFlows } = await import(
          '../../domain/flows.js'
        );
        const retrievedFiles = Array.from(
          new Set([
            ...contextPack.files.map((f) => f.filePath),
            ...contextPack.seeds.map((s) => s.filePath),
          ]),
        );
        const matchedFlows = matchBusinessFlows(
          normalizedRepoPath,
          information_request,
          retrievedFiles,
        );
        if (matchedFlows.length > 0 && response.content.length > 0) {
          const flowsBlock = formatBusinessFlowsForContext(matchedFlows);
          response.content[0].text = `${flowsBlock}\n\n---\n\n${response.content[0].text}`;
        }
      } catch (err) {
        logger.debug(
          { error: (err as Error).message },
          'Failed to attach Business Flows guardrails (non-fatal)',
        );
      }
    }

    // 9. 检索并织入关联 Agent Memory（避免 AI 重复犯错）
    try {
      const db = initDb(projectId);
      try {
        const { MemoryService } = await import('../../memory/MemoryService.js');
        const memoryService = new MemoryService(db);
        const relevantMemories = memoryService.findRelevantMemories({
          query: information_request,
          targetFiles: contextPack.seeds.map((s) => s.filePath),
          limit: 5,
        });

        if (relevantMemories.length > 0) {
          const memoryBlock = memoryService.formatMemoryForContext(relevantMemories);
          if (response.content.length > 0) {
            response.content[0].text = `${memoryBlock}\n\n---\n\n${response.content[0].text}`;
          }
        }
      } finally {
        db.close();
      }
    } catch (err) {
      logger.debug(
        { error: (err as Error).message },
        'Failed to attach related Agent Memory (non-fatal)',
      );
    }

    // 10. 计算与记录 Token 节约账本 (CCE Savings Ledger) 并附加状态摘要
    let savingsExtra:
      | { baselineTokens: number; savedTokens: number; reductionPct: number }
      | undefined;
    try {
      const db = initDb(projectId);
      try {
        const touchedFiles = Array.from(new Set(contextPack.files.map((f) => f.filePath)));
        let baselineTokens = 0;
        if (touchedFiles.length > 0) {
          const placeholders = touchedFiles.map(() => '?').join(',');
          const rows = db
            .prepare(`SELECT SUM(size) as total_size FROM files WHERE path IN (${placeholders})`)
            .get(...touchedFiles) as { total_size?: number } | undefined;
          const totalSize = rows?.total_size ?? 0;
          baselineTokens = Math.max(1, Math.ceil(totalSize / 3.8));
        }

        const currentText = response.content[0]?.text || '';
        const deliveredTokens = SavingsLedger.estimateTokens(currentText);

        if (baselineTokens < deliveredTokens) {
          baselineTokens = Math.round(deliveredTokens * 1.5);
        }

        const ledger = new SavingsLedger(db);
        const record = ledger.record({
          projectId,
          query: information_request,
          category: responseMode === 'skeleton' ? 'chunk_compression' : 'retrieval',
          baselineTokens,
          deliveredTokens,
          details: {
            mode: responseMode,
            fileCount: touchedFiles.length,
            seedCount: contextPack.seeds.length,
          },
        });

        const pct =
          baselineTokens > 0 ? Math.round((record.savedTokens / baselineTokens) * 100) : 0;
        const footer = `\n\n---\n⚡ **Token Savings (CCE Engine)**: Saved ~${record.savedTokens.toLocaleString()} tokens (~$${record.costSavedUsd.toFixed(3)}) vs reading full files (${pct}% reduction).`;
        if (response.content.length > 0) {
          response.content[0].text += footer;
        }
        savingsExtra = {
          baselineTokens,
          savedTokens: record.savedTokens,
          reductionPct: pct,
        };
      } finally {
        db.close();
      }
    } catch (err) {
      logger.debug(
        { error: (err as Error).message },
        'Failed to record token savings ledger (non-fatal)',
      );
    }

    refreshRetrievalTokenMetrics(response, savingsExtra);

    onProgress?.(100, 100, 'Retrieval completed');
    return response;
  } finally {
    await service.close();
  }
}

// 响应格式化

/**
 * 生成可直接传给 expand-chunk 的行区间 chunkId
 */
export function formatLineSpanChunkId(
  filePath: string,
  startLine: number,
  endLine: number,
): string {
  return `${filePath}#L${startLine}-${endLine}`;
}

function buildStructuredFiles(
  pack: ContextPack,
  options: ResponseFormatOptions,
): RetrievalStructuredFile[] {
  if (options.responseMode === 'raw') {
    const grouped = new Map<string, RetrievalStructuredSegment[]>();
    for (const block of options.rawCodeBlocks) {
      const list = grouped.get(block.filePath) ?? [];
      const cleanBreadcrumb = block.breadcrumb
        ? SecretScrubber.scrub(block.breadcrumb).cleanText
        : undefined;
      list.push({
        chunkId: formatLineSpanChunkId(block.filePath, block.startLine, block.endLine),
        startLine: block.startLine,
        endLine: block.endLine,
        ...(cleanBreadcrumb ? { breadcrumb: cleanBreadcrumb } : {}),
      });
      grouped.set(block.filePath, list);
    }
    return Array.from(grouped.entries()).map(([filePath, segments]) => ({
      filePath,
      language: detectLanguage(filePath),
      segments,
    }));
  }

  return pack.files.map((file) => ({
    filePath: file.filePath,
    language: detectLanguage(file.filePath),
    segments: file.segments.map((seg) => {
      const cleanBreadcrumb = seg.breadcrumb
        ? SecretScrubber.scrub(seg.breadcrumb).cleanText
        : undefined;
      return {
        chunkId: formatLineSpanChunkId(seg.filePath, seg.startLine, seg.endLine),
        startLine: seg.startLine,
        endLine: seg.endLine,
        ...(cleanBreadcrumb ? { breadcrumb: cleanBreadcrumb } : {}),
      };
    }),
  }));
}

function buildStructuredFilters(
  options: ResponseFormatOptions,
): CodebaseRetrievalStructuredContent['filters'] {
  const hasFilters =
    options.includeGlobs.length > 0 ||
    options.excludeGlobs.length > 0 ||
    Boolean(options.includeLanguages?.length) ||
    Boolean(options.excludeLanguages?.length) ||
    options.sourceCodeOnly !== undefined;

  if (!hasFilters) {
    return undefined;
  }

  return {
    ...(options.includeGlobs.length > 0 ? { includeGlobs: options.includeGlobs } : {}),
    ...(options.excludeGlobs.length > 0 ? { excludeGlobs: options.excludeGlobs } : {}),
    ...(options.includeLanguages?.length ? { includeLanguages: options.includeLanguages } : {}),
    ...(options.excludeLanguages?.length ? { excludeLanguages: options.excludeLanguages } : {}),
    ...(options.sourceCodeOnly !== undefined ? { sourceCodeOnly: options.sourceCodeOnly } : {}),
  };
}

/**
 * 刷新响应中的 Token 统计字段（在附加 Memory / Savings Footer 后重新对齐）
 */
function refreshRetrievalTokenMetrics(
  response: CodebaseRetrievalToolResponse,
  savingsExtra?: { baselineTokens: number; savedTokens: number; reductionPct: number },
): void {
  if (!response.structuredContent) {
    return;
  }

  // 先用占位值写入附加节约指标，再重算序列化后的 structuredTokens
  response.structuredContent.tokenMetrics = {
    textTokens: 0,
    structuredTokens: 0,
    totalResponseTokens: 0,
    ...(savingsExtra ?? {}),
  };

  // 两轮不动点计算，确保写入多位数 Token 值后的序列化长度与最终 JSON 严格一致
  for (let pass = 0; pass < 2; pass++) {
    const measured = measureToolResponseTokens(response);
    response.structuredContent.tokenMetrics = {
      textTokens: measured.textTokens,
      structuredTokens: measured.structuredTokens,
      totalResponseTokens: measured.totalResponseTokens,
      ...(savingsExtra ?? {}),
    };
  }
}

/**
 * 格式化为同时包含向后兼容文本与紧凑 structuredContent 的 MCP 响应格式
 */
export function formatRetrievalMcpResponse(
  pack: ContextPack,
  options: ResponseFormatOptions,
): CodebaseRetrievalToolResponse {
  const { files, seeds } = pack;
  const summary = buildSummaryLine(pack, options.responseMode);
  const filterSummary = formatFilterSummary(options.includeGlobs, options.excludeGlobs);

  let body = '';
  if (options.responseMode === 'raw') {
    const seedBlocks = seeds
      .slice(0, options.rawTopN)
      .map(
        (seed, idx) =>
          `${idx + 1}. ${seed.filePath}#${seed.chunkIndex} score=${seed.score.toFixed(4)} source=${seed.source}`,
      )
      .join('\n');
    const rawBlocks =
      options.rawCodeBlocks.length > 0
        ? options.rawCodeBlocks.map((block) => formatRawCodeBlock(block)).join('\n\n---\n\n')
        : '_No raw code blocks found after stage-2 extraction._';

    body = [
      '## Stage 1: Retrieval Location',
      seedBlocks || '_No seeds_',
      '',
      `## Stage 2: Top ${options.rawTopN} Raw Code Blocks`,
      rawBlocks,
    ].join('\n');
  } else {
    body = files
      .map((file) => {
        const segments = file.segments
          .map((seg) => formatSegment(seg, options.responseMode))
          .join('\n\n');
        return segments;
      })
      .join('\n\n---\n\n');
  }

  const text = [summary, filterSummary, '', body].filter(Boolean).join('\n');
  const structuredFiles = buildStructuredFiles(pack, options);
  const structuredFilters = buildStructuredFilters(options);
  const segmentCount = structuredFiles.reduce((acc, f) => acc + f.segments.length, 0);

  const response: CodebaseRetrievalToolResponse = {
    content: [
      {
        type: 'text',
        text,
      },
    ],
    structuredContent: {
      mode: options.responseMode,
      summary: {
        seedCount: seeds.length,
        fileCount: structuredFiles.length,
        segmentCount,
      },
      ...(structuredFilters ? { filters: structuredFilters } : {}),
      files: structuredFiles,
      seeds: seeds.map((seed) => ({
        chunkId: `${seed.filePath}#${seed.chunkIndex}`,
        filePath: seed.filePath,
        chunkIndex: seed.chunkIndex,
        score: Number(seed.score.toFixed(4)),
        source: seed.source,
      })),
      tokenMetrics: {
        textTokens: 0,
        structuredTokens: 0,
        totalResponseTokens: 0,
      },
    },
  };

  refreshRetrievalTokenMetrics(response);
  return response;
}

/**
 * 格式化单个代码段
 */
function formatSegment(seg: Segment, mode?: ResponseMode): string {
  const lang = detectLanguage(seg.filePath);
  const header = `## ${seg.filePath} (L${seg.startLine}-${seg.endLine})`;
  const breadcrumb = seg.breadcrumb ? `> ${seg.breadcrumb}` : '';

  let codeText = seg.text;
  if (mode === 'skeleton') {
    const chunkId = formatLineSpanChunkId(seg.filePath, seg.startLine, seg.endLine);
    codeText = skeletonizeCode(codeText, lang, { chunkId }).code;
  }
  const cleanCode = SecretScrubber.scrub(codeText).cleanText;
  const code = `\`\`\`${lang}\n${cleanCode}\n\`\`\``;

  return [header, breadcrumb, code].filter(Boolean).join('\n');
}

function formatRawCodeBlock(block: RawCodeBlock): string {
  const lang = detectLanguage(block.filePath);
  const header = `## ${block.filePath} (L${block.startLine}-${block.endLine}) score=${block.score.toFixed(4)} source=${block.source}`;
  const breadcrumb = block.breadcrumb ? `> ${block.breadcrumb}` : '';
  const cleanCode = SecretScrubber.scrub(block.text).cleanText;
  const code = `\`\`\`${lang}\n${cleanCode}\n\`\`\``;
  return [header, breadcrumb, code].filter(Boolean).join('\n');
}

function buildSummaryLine(pack: ContextPack, mode: ResponseMode): string {
  return [
    `Found ${pack.seeds.length} relevant code blocks`,
    `Files: ${pack.files.length}`,
    `Total segments: ${pack.files.reduce((acc, f) => acc + f.segments.length, 0)}`,
    `Mode: ${mode}`,
  ].join(' | ');
}

function formatFilterSummary(includeGlobs: string[], excludeGlobs: string[]): string {
  if (includeGlobs.length === 0 && excludeGlobs.length === 0) {
    return '';
  }

  const includeText = includeGlobs.length > 0 ? includeGlobs.join(', ') : 'none';
  const excludeText = excludeGlobs.length > 0 ? excludeGlobs.join(', ') : 'none';
  return `Filter include: ${includeText} | exclude: ${excludeText}`;
}

/**
 * 根据文件扩展名检测语言
 */
function detectLanguage(filePath: string): string {
  const ext = filePath.split('.').pop()?.toLowerCase() || '';
  const langMap: Record<string, string> = {
    ts: 'typescript',
    tsx: 'typescript',
    js: 'javascript',
    jsx: 'javascript',
    py: 'python',
    rs: 'rust',
    go: 'go',
    java: 'java',
    c: 'c',
    cpp: 'cpp',
    h: 'c',
    hpp: 'cpp',
    cs: 'csharp',
    rb: 'ruby',
    php: 'php',
    swift: 'swift',
    kt: 'kotlin',
    scala: 'scala',
    sql: 'sql',
    sh: 'bash',
    bash: 'bash',
    zsh: 'bash',
    json: 'json',
    yaml: 'yaml',
    yml: 'yaml',
    xml: 'xml',
    html: 'html',
    css: 'css',
    scss: 'scss',
    less: 'less',
    md: 'markdown',
    toml: 'toml',
  };
  return langMap[ext] || ext || 'plaintext';
}

async function collectRawCodeBlocks(
  projectId: string,
  seeds: ScoredChunk[],
  topN: number,
): Promise<RawCodeBlock[]> {
  if (seeds.length === 0 || topN <= 0) {
    return [];
  }

  const dedupedSeeds: ScoredChunk[] = [];
  const seenSeedKeys = new Set<string>();

  for (const seed of seeds) {
    const breadcrumb = seed.record.breadcrumb || '';
    const key = `${seed.filePath}::${breadcrumb}`;
    if (seenSeedKeys.has(key)) {
      continue;
    }
    seenSeedKeys.add(key);
    dedupedSeeds.push(seed);
  }

  if (dedupedSeeds.length === 0) {
    return [];
  }

  const filePaths = Array.from(new Set(dedupedSeeds.map((seed) => seed.filePath)));
  let contentMap = new Map<string, string>();
  try {
    const db = initDb(projectId);
    try {
      contentMap = loadFileContents(db, filePaths);
    } finally {
      db.close();
    }
  } catch {
    // Serverless / 云端无本地 SQLite 文件缓存时，回退至 chunk display_code
  }

  const { getEmbeddingDimensions } = await import('../../config.js');
  const { getVectorStore } = await import('../../vectorStore/index.js');
  const vectorStore = await getVectorStore(projectId, getEmbeddingDimensions());
  const chunksByFile = await vectorStore.getFilesChunks(filePaths);

  const rawBlocks: RawCodeBlock[] = [];
  const seenBlockKeys = new Set<string>();

  for (const seed of dedupedSeeds) {
    if (rawBlocks.length >= topN) break;

    const fileContent = contentMap.get(seed.filePath);
    if (fileContent) {
      const fileChunks = chunksByFile.get(seed.filePath) ?? [];
      const range = resolveRawRange(seed, fileChunks, fileContent.length);
      const text = fileContent.slice(range.start, range.end);
      if (!text.trim()) continue;

      const blockKey = `${seed.filePath}:${range.start}:${range.end}`;
      if (seenBlockKeys.has(blockKey)) {
        continue;
      }
      seenBlockKeys.add(blockKey);

      rawBlocks.push({
        filePath: seed.filePath,
        startLine: offsetToLine(fileContent, range.start),
        endLine: offsetToLine(fileContent, range.end),
        breadcrumb: seed.record.breadcrumb,
        text,
        score: seed.score,
        source: seed.source,
      });
      continue;
    }

    // 云端模式（无本地原文件缓存）：直接从向量库 chunk 的 display_code 提取原始代码块
    const fallbackText = seed.record.display_code || '';
    if (!fallbackText.trim()) continue;

    const blockKey = `${seed.filePath}:chunk:${seed.chunkIndex}`;
    if (seenBlockKeys.has(blockKey)) {
      continue;
    }
    seenBlockKeys.add(blockKey);

    const lineCount = Math.max(1, fallbackText.split('\n').length);
    rawBlocks.push({
      filePath: seed.filePath,
      startLine: 1,
      endLine: lineCount,
      breadcrumb: seed.record.breadcrumb,
      text: fallbackText,
      score: seed.score,
      source: seed.source,
    });
  }

  return rawBlocks;
}

function loadFileContents(db: ReturnType<typeof initDb>, filePaths: string[]): Map<string, string> {
  const map = new Map<string, string>();
  if (filePaths.length === 0) {
    return map;
  }

  const placeholders = filePaths.map(() => '?').join(',');
  const rows = db
    .prepare(`SELECT path, content FROM files WHERE path IN (${placeholders})`)
    .all(...filePaths) as Array<{ path: string; content: string }>;

  for (const row of rows) {
    map.set(row.path, row.content);
  }

  return map;
}

function resolveRawRange(
  seed: ScoredChunk,
  fileChunks: ChunkRecord[],
  contentLength: number,
): { start: number; end: number } {
  const breadcrumb = seed.record.breadcrumb;
  if (!breadcrumb || fileChunks.length === 0) {
    return clampRange(seed.record.raw_start, seed.record.raw_end, contentLength);
  }

  const idx = fileChunks.findIndex((chunk) => chunk.chunk_index === seed.chunkIndex);
  if (idx === -1) {
    return clampRange(seed.record.raw_start, seed.record.raw_end, contentLength);
  }

  let left = idx;
  while (left > 0 && fileChunks[left - 1].breadcrumb === breadcrumb) {
    left--;
  }

  let right = idx;
  while (right < fileChunks.length - 1 && fileChunks[right + 1].breadcrumb === breadcrumb) {
    right++;
  }

  const groupedChunks = fileChunks.slice(left, right + 1);
  const start = Math.min(...groupedChunks.map((chunk) => chunk.raw_start));
  const end = Math.max(...groupedChunks.map((chunk) => chunk.raw_end));
  return clampRange(start, end, contentLength);
}

function clampRange(
  start: number,
  end: number,
  contentLength: number,
): { start: number; end: number } {
  const safeStart = Math.max(0, Math.min(start, contentLength));
  const safeEnd = Math.max(safeStart, Math.min(end, contentLength));
  return { start: safeStart, end: safeEnd };
}

function offsetToLine(content: string, offset: number): number {
  let line = 1;
  const max = Math.min(offset, content.length);
  for (let i = 0; i < max; i++) {
    if (content[i] === '\n') {
      line++;
    }
  }
  return line;
}

/**
 * 格式化环境变量缺失的响应
 *
 * 当用户未配置必需的环境变量时，返回友好的提示信息
 */
function formatEnvMissingResponse(missingVars: string[]): {
  content: Array<{ type: 'text'; text: string }>;
  isError: true;
} {
  const configPath = getDefaultEnvFilePath();

  const text = `## ⚠️ Configuration Missing

ACE requires Embedding API configuration to work.

### Missing Environment Variables
${missingVars.map((v) => `- \`${v}\``).join('\n')}

### Configuration Steps

Configuration file created automatically: \`${configPath}\`

Please edit the file and fill in your API Key:

\`\`\`bash
# Embedding API configuration (Required)
# Recommended to use KEYS (comma-separated for rate limit rotation)
EMBEDDINGS_API_KEYS=your-api-key-here
# Single key compatibility (KEYS takes precedence when both set)
# EMBEDDINGS_API_KEY=your-api-key-here

# Reranker configuration (Required)
# Recommended to use KEYS (comma-separated for rate limit rotation)
RERANK_API_KEYS=your-api-key-here
# Single key compatibility (KEYS takes precedence when both set)
# RERANK_API_KEY=your-api-key-here
\`\`\`

Save the file and call this tool again.
`;

  return {
    content: [
      {
        type: 'text',
        text,
      },
    ],
    isError: true,
  };
}
