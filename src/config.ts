/**
 * 统一配置模块
 *
 * 整合环境变量加载、API 配置、排除模式等所有配置项
 *
 * 加载策略：
 * - 开发环境 (NODE_ENV !== "production"): 加载项目根目录的 .env 文件
 * - 生产环境 (NODE_ENV === "production"): 加载 ACE 默认配置目录下的 .env 文件
 *
 * 此模块必须在应用启动时最先导入，以确保环境变量在其他模块加载前可用。
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fs from 'node:fs';
import dotenv from 'dotenv';
import { getRuntimeConfigValue } from './cloud/requestConfig.js';
import {
  DEFAULT_LOCAL_MODEL_ID,
  getLocalModelDefinition,
  isLocalModelId,
} from './models/catalog.js';
import { listEnvFileCandidates } from './utils/paths.js';

// 环境变量加载

const isDev = process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'dev';

// MCP 模式检测：通过命令行参数判断（ace mcp）
export const isMcpMode = process.argv[2] === 'mcp';

export const DEFAULT_ENV_TEMPLATE = `# ACE 示例环境变量配置文件

# Embedding 来源：remote（默认，走 API）或 local（本机 CPU 模型）
# 本地模型需要先安装：coderecall model install qwen3-embedding-0.6b
# EMBEDDINGS_PROVIDER=remote

# Embedding API 配置（remote 时必需）
# 推荐使用 KEYS（逗号分隔多 key），方便后期扩展限速轮转
EMBEDDINGS_API_KEYS=your-api-key-here
# 单 key 兼容写法（同时配置时 KEYS 优先）
# EMBEDDINGS_API_KEY=your-api-key-here
EMBEDDINGS_BASE_URL=https://api.siliconflow.cn/v1/embeddings
EMBEDDINGS_MODEL=BAAI/bge-m3
EMBEDDINGS_DIMENSIONS=1024

# 默认配置档位
# ACE_PROFILE: quality | balanced | performance
# EMBEDDINGS_RATE_PROFILE: safe | balanced | fast
ACE_PROFILE=balanced
EMBEDDINGS_RATE_PROFILE=balanced

# 高级覆盖项：通常不需要配置
# EMBEDDINGS_MAX_CONCURRENCY=20
# EMBEDDINGS_MAX_RPM=2000
# EMBEDDINGS_MAX_TPM=500000
# EMBEDDINGS_KEY_MAX_CONCURRENCIES=20,20
# EMBEDDINGS_KEY_MAX_RPMS=2000,2000
# EMBEDDINGS_KEY_MAX_TPMS=500000,500000

# Reranker 配置（必需）
# 推荐使用 KEYS（逗号分隔多 key），方便后期扩展限速轮转
RERANK_API_KEYS=your-api-key-here
# 单 key 兼容写法（同时配置时 KEYS 优先）
# RERANK_API_KEY=your-api-key-here
RERANK_BASE_URL=https://api.siliconflow.cn/v1/rerank
RERANK_MODEL=BAAI/bge-reranker-v2-m3
RERANK_TOP_N=20

# 索引忽略模式（可选，逗号分隔，默认已包含常见忽略项）
# IGNORE_PATTERNS=.venv,node_modules

# 显式包含模式（可选，逗号分隔；仅用于放行未知扩展名）
# INCLUDE_PATTERNS=**/*.prompt,**/*.cue

# --- 自建 GPU 服务示例（Apple Silicon MLX 推荐 Qwen3-Embedding-0.6B + Qwen3-Reranker-0.6B）---
# EMBEDDINGS_BASE_URL=http://127.0.0.1:18080/v1/embeddings
# EMBEDDINGS_MODEL=Qwen/Qwen3-Embedding-0.6B
# EMBEDDINGS_DIMENSIONS=1024
# EMBEDDINGS_RATE_PROFILE=local
# EMBEDDINGS_BATCH_SIZE=20
# EMBEDDINGS_QUERY_PREFIX=auto
#
# 可选本地 MLX Reranker（免填 RERANK_API_KEYS）：
# RERANK_BASE_URL=http://127.0.0.1:18082/v1/rerank
# RERANK_MODEL=Qwen/Qwen3-Reranker-0.6B
# RERANK_TOP_N=10
#
# --- 自建通用 GPU 示例（llama-server + bge-m3-Q8_0，兼容线上 1024 维空间）---
# EMBEDDINGS_BASE_URL=http://127.0.0.1:18081/v1/embeddings
# EMBEDDINGS_MODEL=BAAI/bge-m3
# EMBEDDINGS_DIMENSIONS=1024
# EMBEDDINGS_RATE_PROFILE=local
# EMBEDDINGS_BATCH_SIZE=32
`;

function loadEnv(): void {
  // 找到第一个存在的文件
  const envPath = listEnvFileCandidates().find((p) => fs.existsSync(p));

  if (envPath) {
    const result = dotenv.config({ path: envPath, quiet: true });
    if (result.error) {
      // 环境变量加载失败是致命错误，此时 logger 尚未初始化，只能用 console
      console.error(`[config] 加载环境变量失败: ${result.error.message}`);
      process.exit(1);
    }
  }
  // 所有路径都不存在时静默跳过，允许无 .env 文件运行
}

// 立即执行加载
loadEnv();

// API 配置类型定义

export interface EmbeddingConfig {
  apiKey: string;
  apiKeys?: string[];
  rateProfile: EmbeddingRateProfile;
  indexProfile: AceProfile;
  chunking: ChunkingProfileConfig;
  keyConfigs?: Array<{
    apiKey: string;
    maxConcurrency: number;
    maxRpm: number;
    maxTpm: number;
  }>;
  baseUrl: string;
  model: string;
  maxConcurrency: number;
  /** 向量维度 */
  dimensions: number;
  /** 单次 Embedding 请求批量大小（默认 20） */
  batchSize?: number;
  /** 查询侧指令前缀（如 Qwen3-Embedding 检索指令） */
  queryPrefix?: string;
  /** 文档侧指令前缀 */
  documentPrefix?: string;
  /** RPM 上限（令牌桶主动限流，0 表示不使用） */
  maxRpm: number;
  /** TPM 上限（令牌桶主动限流，0 表示不使用） */
  maxTpm: number;
}

export type EmbeddingProviderKind = 'local' | 'remote';

/** 向量空间标识。模型、维度或文档侧输入规则变化时必须重建索引。 */
export interface EmbeddingSpace {
  provider: EmbeddingProviderKind;
  model: string;
  dimensions: number;
  spaceId: string;
}

export interface LocalEmbeddingConfig {
  provider: 'local';
  model: string;
  dimensions: number;
  maxContextTokens: number;
  spaceId: string;
}

export interface RerankerConfig {
  apiKey: string;
  apiKeys?: string[];
  baseUrl: string;
  model: string;
  topN: number;
}

export type EmbeddingRateProfile = 'safe' | 'balanced' | 'fast' | 'local';
export type AceProfile = 'quality' | 'balanced' | 'performance';
export type CodeRecallProfile = AceProfile;

export interface ChunkingProfileConfig {
  maxChunkSize: number;
  minChunkSize: number;
  chunkOverlap: number;
}

const RATE_PROFILE_DEFAULTS: Record<
  EmbeddingRateProfile,
  { maxConcurrency: number; maxRpm: number; maxTpm: number }
> = {
  safe: { maxConcurrency: 10, maxRpm: 600, maxTpm: 300000 },
  balanced: { maxConcurrency: 20, maxRpm: 2000, maxTpm: 500000 },
  fast: { maxConcurrency: 30, maxRpm: 2000, maxTpm: 1000000 },
  local: { maxConcurrency: 4, maxRpm: 0, maxTpm: 0 },
};

const CHUNKING_PROFILE_DEFAULTS: Record<AceProfile, ChunkingProfileConfig> = {
  quality: { maxChunkSize: 500, minChunkSize: 50, chunkOverlap: 40 },
  balanced: { maxChunkSize: 700, minChunkSize: 100, chunkOverlap: 32 },
  performance: { maxChunkSize: 900, minChunkSize: 120, chunkOverlap: 24 },
};

function resolveProfile<T extends string>(
  value: string | undefined,
  allowed: readonly T[],
  fallback: T,
): T {
  const normalized = value?.trim().toLowerCase();
  return allowed.includes(normalized as T) ? (normalized as T) : fallback;
}

/**
 * 判断地址是否指向本机回环服务（localhost / 127.0.0.1 / ::1），
 * 自建本地服务默认允许免 API Key 调用。
 */
export function isLoopbackUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl || !rawUrl.trim()) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

const AUTO_QWEN3_QUERY_PREFIX =
  'Instruct: Given a code search query, retrieve relevant code snippets that answer the query\nQuery:';

/**
 * 解析查询/文档指令前缀。支持 `auto` 按模型名称自动匹配，或自定义文本（支持 `\n` 转义）。
 */
function resolveEmbeddingPrefix(
  rawValue: string | undefined,
  model: string,
  kind: 'query' | 'document',
): string {
  if (!rawValue || rawValue.trim() === '') {
    return '';
  }
  if (rawValue.trim().toLowerCase() === 'auto') {
    const normalizedModel = model.toLowerCase();
    if (normalizedModel.includes('qwen3-embedding')) {
      return kind === 'query' ? AUTO_QWEN3_QUERY_PREFIX : '';
    }
    if (normalizedModel.includes('embeddinggemma')) {
      return kind === 'query' ? 'task: code retrieval | query: ' : 'title: none | text: ';
    }
    return '';
  }
  return rawValue.replace(/\\n/g, '\n');
}

// API 配置获取

/**
 * 环境变量检查结果
 */
export interface EnvCheckResult {
  isValid: boolean;
  missingVars: string[];
}

/**
 * 默认的 API Key 占位符（未修改则视为未配置）
 */
const DEFAULT_API_KEY_PLACEHOLDER = 'your-api-key-here';

/**
 * 标准化单个 API Key：去除空白和占位符
 */
function normalizeApiKey(value: string | undefined): string | null {
  if (!value) {
    return null;
  }

  const trimmed = value.trim();
  if (!trimmed || trimmed === DEFAULT_API_KEY_PLACEHOLDER) {
    return null;
  }

  return trimmed;
}

/**
 * 解析逗号分隔的 API Key 列表，并过滤空白与占位符
 */
function parseApiKeys(value: string | undefined): string[] {
  if (!value) {
    return [];
  }

  return value
    .split(',')
    .map((item) => normalizeApiKey(item))
    .filter((item): item is string => item !== null);
}

export type ConfigOverrides = Partial<
  Record<
    | 'EMBEDDINGS_API_KEY'
    | 'EMBEDDINGS_API_KEYS'
    | 'EMBEDDINGS_BASE_URL'
    | 'EMBEDDINGS_MODEL'
    | 'EMBEDDINGS_DIMENSIONS'
    | 'RERANK_API_KEY'
    | 'RERANK_API_KEYS'
    | 'RERANK_BASE_URL'
    | 'RERANK_MODEL'
    | 'SUPABASE_URL'
    | 'SUPABASE_SERVICE_ROLE_KEY',
    string
  >
>;

const requestOverridesStorage = new AsyncLocalStorage<ConfigOverrides>();

/**
 * 在请求作用域内隔离动态覆盖的凭据与服务端点，避免并发请求互相污染 process.env。
 */
export function runWithConfigOverrides<T>(overrides: ConfigOverrides, fn: () => T): T {
  const current = requestOverridesStorage.getStore();
  const merged = current ? { ...current, ...overrides } : overrides;
  return requestOverridesStorage.run(merged, fn);
}

function getEnvValue(name: keyof ConfigOverrides | string): string | undefined {
  const store = requestOverridesStorage.getStore();
  if (store && Object.hasOwn(store, name)) {
    return store[name as keyof ConfigOverrides];
  }
  return getRuntimeConfigValue(name);
}

/**
 * 合并多 Key 与旧单 Key，保持顺序并去重
 */
function resolveApiKeys(singleKeyEnvName: string, multiKeyEnvName: string): string[] {
  const store = requestOverridesStorage.getStore();
  if (store && (Object.hasOwn(store, singleKeyEnvName) || Object.hasOwn(store, multiKeyEnvName))) {
    const overrideMulti = parseApiKeys(store[multiKeyEnvName as keyof ConfigOverrides]);
    const overrideSingle = normalizeApiKey(store[singleKeyEnvName as keyof ConfigOverrides]);
    const overrideMerged = [...overrideMulti];
    if (overrideSingle) {
      overrideMerged.push(overrideSingle);
    }
    return [...new Set(overrideMerged)];
  }

  const parsedMultiKeys = parseApiKeys(getRuntimeConfigValue(multiKeyEnvName));
  const singleKey = normalizeApiKey(getRuntimeConfigValue(singleKeyEnvName));

  const merged = [...parsedMultiKeys];
  if (singleKey) {
    merged.push(singleKey);
  }

  return [...new Set(merged)];
}

function parsePerKeyNumberList(value: string | undefined): number[] {
  if (!value) {
    return [];
  }

  return value.split(',').map((item) => {
    const parsed = parseInt(item.trim(), 10);
    return Number.isNaN(parsed) ? 0 : parsed;
  });
}

export function getAceProfile(): AceProfile {
  return resolveProfile<AceProfile>(
    getRuntimeConfigValue('ACE_PROFILE') ?? getRuntimeConfigValue('CODE_RECALL_PROFILE'),
    ['quality', 'balanced', 'performance'],
    'balanced',
  );
}

export function getChunkingConfig(): ChunkingProfileConfig {
  return CHUNKING_PROFILE_DEFAULTS[getAceProfile()];
}

/**
 * 检查 Embedding 相关环境变量是否已配置（不抛出错误）
 * @returns 检查结果，包含是否有效和缺失的变量列表
 */
export function checkEmbeddingEnv(): EnvCheckResult {
  if (getEmbeddingProvider() === 'local') {
    const model = getConfiguredEmbeddingModel();
    if (model && !isLocalModelId(model)) {
      return {
        isValid: false,
        missingVars: [`EMBEDDINGS_MODEL（必须是内置本地模型，当前为 ${model}）`],
      };
    }
    return { isValid: true, missingVars: [] };
  }

  const missingVars: string[] = [];
  const apiKeys = resolveApiKeys('EMBEDDINGS_API_KEY', 'EMBEDDINGS_API_KEYS');
  const embBaseUrl = getEnvValue('EMBEDDINGS_BASE_URL');
  const embModel = getEnvValue('EMBEDDINGS_MODEL');

  if (apiKeys.length === 0 && !isLoopbackUrl(embBaseUrl)) {
    missingVars.push('EMBEDDINGS_API_KEY 或 EMBEDDINGS_API_KEYS');
  }
  if (!embBaseUrl) {
    missingVars.push('EMBEDDINGS_BASE_URL');
  }
  if (!embModel) {
    missingVars.push('EMBEDDINGS_MODEL');
  }

  return {
    isValid: missingVars.length === 0,
    missingVars,
  };
}

/**
 * 检查 Reranker 相关环境变量是否已配置（不抛出错误）
 * @returns 检查结果，包含是否有效和缺失的变量列表
 */
export function checkRerankerEnv(): EnvCheckResult {
  const missingVars: string[] = [];
  const apiKeys = resolveApiKeys('RERANK_API_KEY', 'RERANK_API_KEYS');
  const rerankBaseUrl = getEnvValue('RERANK_BASE_URL');
  const rerankModel = getEnvValue('RERANK_MODEL');

  if (apiKeys.length === 0 && !isLoopbackUrl(rerankBaseUrl)) {
    missingVars.push('RERANK_API_KEY 或 RERANK_API_KEYS');
  }
  if (!rerankBaseUrl) {
    missingVars.push('RERANK_BASE_URL');
  }
  if (!rerankModel) {
    missingVars.push('RERANK_MODEL');
  }

  return {
    isValid: missingVars.length === 0,
    missingVars,
  };
}

/** 未设置时保持远程，避免把已有 API 配置切到本地模型。 */
export function getEmbeddingProvider(): EmbeddingProviderKind {
  const raw = process.env.EMBEDDINGS_PROVIDER?.trim().toLowerCase();
  if (!raw) return 'remote';
  if (raw === 'local' || raw === 'remote') return raw;
  throw new Error(`未知的 EMBEDDINGS_PROVIDER: ${raw}。可选值: local, remote`);
}

export function getConfiguredEmbeddingModel(): string | undefined {
  const model = getEnvValue('EMBEDDINGS_MODEL')?.trim();
  return model ? model : undefined;
}

export function getHuggingFaceEndpoint(): string {
  const configured = process.env.HF_ENDPOINT?.trim();
  return configured ? configured : 'https://huggingface.co/';
}

export function getEmbeddingSpace(): EmbeddingSpace {
  if (getEmbeddingProvider() === 'local') {
    const requested = getConfiguredEmbeddingModel() ?? DEFAULT_LOCAL_MODEL_ID;
    const definition = getLocalModelDefinition(requested);
    return {
      provider: 'local',
      model: definition.id,
      dimensions: definition.dimensions,
      spaceId: [
        'local',
        definition.id,
        definition.revision,
        definition.dtype,
        definition.dimensions,
        definition.documentInputSpaceVersion,
      ].join(':'),
    };
  }

  const config = getEmbeddingConfig();
  const baseSpaceId = `remote:${config.model}:${config.baseUrl}:${config.dimensions}`;
  const docSuffix = config.documentPrefix
    ? `:doc=${crypto.createHash('sha256').update(config.documentPrefix).digest('hex').slice(0, 8)}`
    : '';
  return {
    provider: 'remote',
    model: config.model,
    dimensions: config.dimensions,
    spaceId: `${baseSpaceId}${docSuffix}`,
  };
}

export function getEmbeddingDimensions(): number {
  return getEmbeddingSpace().dimensions;
}

export function getLocalEmbeddingConfig(): LocalEmbeddingConfig {
  const space = getEmbeddingSpace();
  if (space.provider !== 'local') {
    throw new Error('当前 EMBEDDINGS_PROVIDER 不是 local');
  }
  const definition = getLocalModelDefinition(space.model);
  return {
    provider: 'local',
    model: definition.id,
    dimensions: definition.dimensions,
    maxContextTokens: definition.maxContextTokens,
    spaceId: space.spaceId,
  };
}

/**
 * 获取远程 Embedding 配置
 * @throws 如果必需的配置项缺失
 */
export function getEmbeddingConfig(): EmbeddingConfig {
  const apiKeys = resolveApiKeys('EMBEDDINGS_API_KEY', 'EMBEDDINGS_API_KEYS');
  const baseUrl = getEnvValue('EMBEDDINGS_BASE_URL');
  const model = getEnvValue('EMBEDDINGS_MODEL');
  const rateProfile = resolveProfile<EmbeddingRateProfile>(
    getEnvValue('EMBEDDINGS_RATE_PROFILE'),
    ['safe', 'balanced', 'fast', 'local'],
    'balanced',
  );
  const indexProfile = getAceProfile();
  const rateDefaults = RATE_PROFILE_DEFAULTS[rateProfile];
  const chunking = getChunkingConfig();
  const maxConcurrency = parseInt(
    getRuntimeConfigValue('EMBEDDINGS_MAX_CONCURRENCY') || String(rateDefaults.maxConcurrency),
    10,
  );

  if (!baseUrl) {
    throw new Error('EMBEDDINGS_BASE_URL 环境变量未设置');
  }
  if (!model) {
    throw new Error('EMBEDDINGS_MODEL 环境变量未设置');
  }
  if (apiKeys.length === 0 && !isLoopbackUrl(baseUrl)) {
    throw new Error('EMBEDDINGS_API_KEY 或 EMBEDDINGS_API_KEYS 环境变量未设置');
  }

  const dimensions = parseInt(getEnvValue('EMBEDDINGS_DIMENSIONS') || '1024', 10);
  const maxRpm = parseInt(getEnvValue('EMBEDDINGS_MAX_RPM') || String(rateDefaults.maxRpm), 10);
  const maxTpm = parseInt(getEnvValue('EMBEDDINGS_MAX_TPM') || String(rateDefaults.maxTpm), 10);
  const rawBatchSize = parseInt(getEnvValue('EMBEDDINGS_BATCH_SIZE') || '20', 10);
  const batchSize = Number.isSafeInteger(rawBatchSize)
    ? Math.max(1, Math.min(256, rawBatchSize))
    : 20;
  const queryPrefix = resolveEmbeddingPrefix(
    getEnvValue('EMBEDDINGS_QUERY_PREFIX'),
    model,
    'query',
  );
  const documentPrefix = resolveEmbeddingPrefix(
    getEnvValue('EMBEDDINGS_DOCUMENT_PREFIX'),
    model,
    'document',
  );
  const keyMaxConcurrencies = parsePerKeyNumberList(
    getEnvValue('EMBEDDINGS_KEY_MAX_CONCURRENCIES'),
  );
  const keyMaxRpms = parsePerKeyNumberList(getEnvValue('EMBEDDINGS_KEY_MAX_RPMS'));
  const keyMaxTpms = parsePerKeyNumberList(getEnvValue('EMBEDDINGS_KEY_MAX_TPMS'));

  const normalizedMaxConcurrency = Number.isNaN(maxConcurrency) ? 4 : maxConcurrency;
  const normalizedDimensions = Number.isNaN(dimensions) ? 1024 : dimensions;
  const normalizedMaxRpm = Number.isNaN(maxRpm) ? 0 : maxRpm;
  const normalizedMaxTpm = Number.isNaN(maxTpm) ? 0 : maxTpm;

  const effectiveKeys = apiKeys.length > 0 ? apiKeys : [''];
  const keyConfigs = effectiveKeys.map((apiKey, index) => ({
    apiKey,
    maxConcurrency:
      keyMaxConcurrencies[index] > 0 ? keyMaxConcurrencies[index] : normalizedMaxConcurrency,
    maxRpm: keyMaxRpms[index] > 0 ? keyMaxRpms[index] : normalizedMaxRpm,
    maxTpm: keyMaxTpms[index] > 0 ? keyMaxTpms[index] : normalizedMaxTpm,
  }));

  return {
    apiKey: apiKeys[0] ?? '',
    apiKeys,
    rateProfile,
    indexProfile,
    chunking,
    keyConfigs,
    baseUrl,
    model,
    maxConcurrency: normalizedMaxConcurrency,
    dimensions: normalizedDimensions,
    batchSize,
    queryPrefix,
    documentPrefix,
    maxRpm: normalizedMaxRpm,
    maxTpm: normalizedMaxTpm,
  };
}

/**
 * 获取 Reranker 配置
 * @throws 如果必需的配置项缺失
 */
export function getRerankerConfig(): RerankerConfig {
  const apiKeys = resolveApiKeys('RERANK_API_KEY', 'RERANK_API_KEYS');
  const baseUrl = getEnvValue('RERANK_BASE_URL');
  const model = getEnvValue('RERANK_MODEL');
  const topN = parseInt(getEnvValue('RERANK_TOP_N') || '10', 10);

  if (!baseUrl) {
    throw new Error('RERANK_BASE_URL 环境变量未设置');
  }
  if (!model) {
    throw new Error('RERANK_MODEL 环境变量未设置');
  }
  if (apiKeys.length === 0 && !isLoopbackUrl(baseUrl)) {
    throw new Error('RERANK_API_KEY 或 RERANK_API_KEYS 环境变量未设置');
  }

  return {
    apiKey: apiKeys[0] ?? '',
    apiKeys,
    baseUrl,
    model,
    topN: Number.isNaN(topN) ? 10 : topN,
  };
}

// 排除模式配置

/**
 * 默认排除列表
 *
 * 策略：
 * 1. 绝对屏蔽高 Token 消耗且低语义价值的文件 (Lock files, Maps, Assets)
 * 2. 绝对屏蔽构建产物和依赖 (Dist, node_modules)
 * 3. 智能保留测试逻辑，但剔除测试数据
 */
const DEFAULT_EXCLUDE_PATTERNS = [
  // --- 1. 依赖与环境 (绝对黑名单) ---
  'node_modules',
  'bower_components',
  '.venv',
  'venv', // Python 虚拟环境
  'env', // 常见本地虚拟环境目录
  '.env', // 根环境变量文件
  '.env.*', // 环境变量文件 (.env.local, .env.production 等)

  // --- 2. 锁文件 (Token 杀手，且语义密度极低) ---
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lockb',
  'Pipfile.lock',
  'poetry.lock',
  'Gemfile.lock',
  'composer.lock',
  'Cargo.lock',

  // --- 3. 版本控制与 IDE ---
  '.git',
  '.svn',
  '.hg',
  '.idea',
  '.vscode',
  '.vs',
  '*.suo',
  '*.user',
  '.classpath',
  '.project',
  '.settings',

  // --- 4. 构建产物与缓存 ---
  // 通用构建输出
  'dist',
  'build',
  'out',
  'target',
  'obj',
  // 编译产物
  '*.pyc',
  '*.pyo',
  '*.pyd',
  '*.so',
  '*.dll',
  '*.exe',
  '*.bin',
  '*.wasm',
  // 现代前端框架产物
  '.next',
  '.nuxt',
  '.output',
  '.svelte-kit',
  // Bundler 缓存
  '.turbo',
  '.parcel-cache',
  '.webpack',
  '.esbuild',
  '.rollup.cache',
  // 测试覆盖率
  'coverage',
  '.nyc_output',
  // Python 缓存
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.tox',
  '.eggs',
  '*.egg-info',
  '.gradle',
  '.terraform',
  '.serverless',
  '.vercel',
  '.netlify',
  '.firebase',

  // --- 5. 纯噪音文件 (无文本语义) ---
  // 压缩文件与 SourceMap
  '*.min.js',
  '*.min.css',
  '*.map',
  // 图片与多媒体
  '*.svg',
  '*.png',
  '*.jpg',
  '*.jpeg',
  '*.gif',
  '*.ico',
  '*.webp',
  '*.bmp',
  '*.pdf',
  '*.mp3',
  '*.mp4',
  '*.wav',
  '*.webm',
  '*.ogg',
  '*.flac',
  // 字体文件
  '*.woff',
  '*.woff2',
  '*.ttf',
  '*.eot',
  '*.otf',
  // 压缩包
  '*.zip',
  '*.tar',
  '*.gz',
  '*.rar',
  '*.7z',
  // 系统垃圾
  '.DS_Store',
  'Thumbs.db',

  // --- 6. 测试噪音 (保留 *.test.ts，但剔除这些) ---
  // Jest 快照
  '__snapshots__',
  '*.snap',
  // 测试夹具与数据
  'test/fixtures',
  'tests/fixtures',
  '__fixtures__',
  'test/data',
  'tests/data',
  'testdata',
  'test-data',
  'testutils',
  // Mock 数据
  'mock',
  'mocks',
  '__mocks__',
  'stub',
  'stubs',

  // --- 7. 第三方与生成文件 ---
  // 第三方依赖目录
  'vendor',
  'vendors',
  'third_party',
  'thirdparty',
  '3rdparty',
  'external',
  'externals',
  // 生成文件
  'generated',
  'gen',
  'auto-generated',
  '*.generated.ts',
  '*.generated.js',
  '*.pb.go',
  '*.pb.ts', // protobuf 生成

  // --- 8. 日志与临时文件 ---
  '*.log',
  '.cache',
  '.tmp',
  'tmp',
];

/**
 * 默认包含模式
 *
 * 默认值为空，避免把未知扩展名文件全部纳入索引。
 */
const DEFAULT_INCLUDE_PATTERNS: string[] = [];

/**
 * 解析逗号分隔模式字符串
 * @param raw 原始模式字符串
 * @returns 解析后的模式数组
 */
function parseCommaSeparatedPatterns(raw: string | undefined): string[] {
  if (!raw) {
    return [];
  }

  return raw
    .split(',')
    .map((pattern) => pattern.trim())
    .filter(Boolean);
}

/**
 * 获取合并后的排除模式列表
 * @returns 排除模式数组
 */
export function getExcludePatterns(): string[] {
  const envPatterns = parseCommaSeparatedPatterns(getRuntimeConfigValue('IGNORE_PATTERNS'));
  const patterns = [...DEFAULT_EXCLUDE_PATTERNS];

  patterns.push(...envPatterns);

  return patterns;
}

/**
 * 获取合并后的显式包含模式列表
 * @returns 包含模式数组
 */
export function getIncludePatterns(): string[] {
  const envPatterns = parseCommaSeparatedPatterns(getRuntimeConfigValue('INCLUDE_PATTERNS'));
  const patterns = [...DEFAULT_INCLUDE_PATTERNS];

  patterns.push(...envPatterns);

  return patterns;
}

/**
 * 获取 MCP 进度心跳通知间隔（毫秒）
 * 默认 15,000ms（15 秒），确保远低于 300s 超时限制
 */
export function getMcpHeartbeatIntervalMs(): number {
  const envVal = getRuntimeConfigValue('MCP_HEARTBEAT_INTERVAL_MS');
  if (envVal) {
    const parsed = Number.parseInt(envVal, 10);
    if (!Number.isNaN(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return 15_000;
}

export interface SupabaseEnvConfig {
  url: string;
  key: string;
  schema?: string;
  tableName?: string;
}

/**
 * 获取 Supabase 配置（用于 Vercel / Cloud 部署）
 */
export function getSupabaseConfig(): SupabaseEnvConfig | null {
  const url = getEnvValue('SUPABASE_URL');
  const key =
    getEnvValue('SUPABASE_SERVICE_ROLE_KEY') ||
    getEnvValue('SUPABASE_ANON_KEY') ||
    getEnvValue('SUPABASE_KEY');

  if (!url || !key) return null;

  return {
    url: url.replace(/\/+$/, ''),
    key,
    schema: getRuntimeConfigValue('SUPABASE_SCHEMA') || 'public',
    tableName: getRuntimeConfigValue('SUPABASE_TABLE_NAME') || 'code_chunks',
  };
}

/**
 * 判断当前是否处于 Supabase 云端存储模式
 */
export function isSupabaseMode(): boolean {
  if (getRuntimeConfigValue('ACE_STORAGE_MODE') === 'supabase') return true;
  return Boolean(
    getEnvValue('SUPABASE_URL') &&
      (getEnvValue('SUPABASE_SERVICE_ROLE_KEY') ||
        getEnvValue('SUPABASE_ANON_KEY') ||
        getEnvValue('SUPABASE_KEY')),
  );
}

const EPHEMERAL_ADMIN_PASSWORD = crypto.randomBytes(18).toString('base64url');
const EPHEMERAL_SESSION_SECRET = crypto.randomBytes(32).toString('hex');

/**
 * 获取管理员密码配置；未显式设置时使用进程级随机密码（不再回退为弱密码 'admin'）
 */
export function getAdminPasswordConfig(): { password: string; isEphemeral: boolean } {
  const configured = process.env.ACE_ADMIN_PASSWORD || process.env.ADMIN_PASSWORD;
  if (configured) {
    return { password: configured, isEphemeral: false };
  }
  return { password: EPHEMERAL_ADMIN_PASSWORD, isEphemeral: true };
}

/**
 * 获取 Express session 签名密钥
 */
export function getSessionSecret(): string {
  return (
    process.env.ACE_SESSION_SECRET ||
    process.env.ACE_ADMIN_PASSWORD ||
    process.env.ADMIN_PASSWORD ||
    EPHEMERAL_SESSION_SECRET
  );
}

/**
 * 获取环境变量预置的 Bootstrap API Token 列表（适用于 Vercel Serverless 冷启动免库鉴权）
 */
export function getBootstrapApiTokens(): string[] {
  const merged = [
    ...parseApiKeys(getRuntimeConfigValue('ACE_API_TOKENS')),
    ...parseApiKeys(getRuntimeConfigValue('ACE_API_TOKEN')),
    ...parseApiKeys(getRuntimeConfigValue('ACE_ADMIN_TOKEN')),
  ];
  return [...new Set(merged)];
}

/**
 * 获取 Bootstrap API Token 对应的默认用户身份
 */
export function getBootstrapApiUserId(): string {
  const configured = getRuntimeConfigValue('ACE_API_TOKEN_USER_ID')?.trim();
  return configured || 'developer';
}

/**
 * 获取跨 Serverless 实例共享的无状态 Token HMAC 签名密钥。
 * 未配置任何持久化共享密钥时返回 null，回退至本地存储模式。
 */
export function getStatelessTokenSigningSecret(): string | null {
  const candidates = [
    getRuntimeConfigValue('ACE_TOKEN_SECRET'),
    getRuntimeConfigValue('ACE_SESSION_SECRET'),
    getRuntimeConfigValue('ACE_ADMIN_PASSWORD'),
    getRuntimeConfigValue('ADMIN_PASSWORD'),
    getBootstrapApiTokens()[0],
    getSupabaseConfig()?.key,
  ];
  for (const candidate of candidates) {
    const trimmed = candidate?.trim();
    if (trimmed && trimmed !== DEFAULT_API_KEY_PLACEHOLDER) {
      return trimmed;
    }
  }
  return null;
}

/**
 * 检查分布式限流器（Upstash Redis / Vercel KV）是否已配置
 */
export function isRateLimiterConfigured(): boolean {
  const url =
    getRuntimeConfigValue('UPSTASH_REDIS_REST_URL') || getRuntimeConfigValue('KV_REST_API_URL');
  const token =
    getRuntimeConfigValue('UPSTASH_REDIS_REST_TOKEN') || getRuntimeConfigValue('KV_REST_API_TOKEN');
  if (!url || !token) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

/**
 * 获取 Google OAuth 配置
 */
export function getGoogleOAuthConfig(): { clientId: string; clientSecret: string } | null {
  const clientId = getRuntimeConfigValue('GOOGLE_CLIENT_ID')?.trim();
  const clientSecret = getRuntimeConfigValue('GOOGLE_CLIENT_SECRET')?.trim();
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}

/**
 * 获取 Linux.do Connect OAuth2 配置（https://connect.linux.do）
 */
export interface LinuxDoOAuthEnvConfig {
  clientId: string;
  clientSecret: string;
  redirectUri?: string;
  authorizeUrl: string;
  tokenUrl: string;
  userInfoUrl: string;
  oidcDiscoveryUrl?: string;
  usePkce?: boolean;
}

export function getLinuxDoOAuthConfig(): LinuxDoOAuthEnvConfig | null {
  const clientId = getRuntimeConfigValue('LINUXDO_CLIENT_ID')?.trim();
  const clientSecret = getRuntimeConfigValue('LINUXDO_CLIENT_SECRET')?.trim();
  if (!clientId || !clientSecret) return null;
  const redirectUri = getRuntimeConfigValue('LINUXDO_REDIRECT_URI')?.trim() || undefined;
  const authorizeUrl =
    getRuntimeConfigValue('LINUXDO_AUTHORIZE_URL')?.trim() ||
    'https://connect.linux.do/oauth2/authorize';
  const tokenUrl =
    getRuntimeConfigValue('LINUXDO_TOKEN_URL')?.trim() || 'https://connect.linux.do/oauth2/token';
  const userInfoUrl =
    getRuntimeConfigValue('LINUXDO_USERINFO_URL')?.trim() || 'https://connect.linux.do/api/user';
  const oidcDiscoveryUrl =
    getRuntimeConfigValue('LINUXDO_OIDC_DISCOVERY_URL')?.trim() ||
    'https://connect.linux.do/.well-known/openid-configuration';
  const usePkce = getRuntimeConfigValue('LINUXDO_USE_PKCE')?.trim().toLowerCase() === 'true';
  return {
    clientId,
    clientSecret,
    redirectUri,
    authorizeUrl,
    tokenUrl,
    userInfoUrl,
    oidcDiscoveryUrl,
    usePkce,
  };
}

/**
 * 获取自动授予管理员角色（role = 'admin'）的预设邮箱或 Linux.do 用户名列表
 */
export function getAdminBootstrapIdentities(): {
  emails: string[];
  linuxdoUsernames: string[];
} {
  const splitCsv = (raw: string | undefined): string[] =>
    (raw || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);

  const emails = [
    ...splitCsv(getRuntimeConfigValue('ACE_ADMIN_EMAIL')),
    ...splitCsv(getRuntimeConfigValue('ACE_ADMIN_EMAILS')),
  ];
  const linuxdoUsernames = splitCsv(getRuntimeConfigValue('ACE_ADMIN_LINUXDO_USERNAME'));
  return {
    emails: [...new Set(emails)],
    linuxdoUsernames: [...new Set(linuxdoUsernames)],
  };
}

/**
 * 获取邮件验证（Resend HTTPS API）配置
 */
export function getResendEmailConfig(): { apiKey: string; from: string; apiUrl: string } | null {
  const apiKey = getRuntimeConfigValue('RESEND_API_KEY')?.trim();
  if (!apiKey) return null;
  const from = getRuntimeConfigValue('ACE_EMAIL_FROM')?.trim() || 'ACE <onboarding@resend.dev>';
  const apiUrl = getRuntimeConfigValue('RESEND_API_URL')?.trim() || 'https://api.resend.com/emails';
  return { apiKey, from, apiUrl };
}

/**
 * 获取新注册账户的默认配额（默认每个账户允许 5 个项目、5 个 API Key、1000 次查询额度）
 */
export function getAccountQuotaDefaults(): {
  maxProjects: number;
  maxApiTokens: number;
  queryCredits: number;
} {
  const parseQuota = (raw: string | undefined, fallback: number): number => {
    if (!raw || !raw.trim()) return fallback;
    const parsed = Number.parseInt(raw.trim(), 10);
    if (!Number.isFinite(parsed) || parsed < -1) return fallback;
    return parsed;
  };
  return {
    maxProjects: parseQuota(getRuntimeConfigValue('ACE_DEFAULT_MAX_PROJECTS'), 5),
    maxApiTokens: parseQuota(getRuntimeConfigValue('ACE_DEFAULT_MAX_API_TOKENS'), 5),
    queryCredits: parseQuota(getRuntimeConfigValue('ACE_DEFAULT_QUERY_CREDITS'), 1000),
  };
}

/**
 * 获取站点公开基础 URL（用于拼装 OAuth 回调地址）
 */
export function getPublicBaseUrl(): string | null {
  const explicit =
    getRuntimeConfigValue('ACE_PUBLIC_URL')?.trim() ||
    getRuntimeConfigValue('PUBLIC_BASE_URL')?.trim();
  if (explicit) return explicit.replace(/\/+$/, '');
  const vercelUrl =
    getRuntimeConfigValue('VERCEL_PROJECT_PRODUCTION_URL')?.trim() ||
    getRuntimeConfigValue('VERCEL_URL')?.trim();
  if (vercelUrl) {
    return vercelUrl.startsWith('http')
      ? vercelUrl.replace(/\/+$/, '')
      : `https://${vercelUrl.replace(/\/+$/, '')}`;
  }
  return null;
}

/**
 * 获取当前工作区路径与 HOME 目录
 */
export function getWorkspacePath(): string {
  return process.env.WORKSPACE_PATH || process.cwd();
}

export function getHomeDir(): string {
  return process.env.HOME || process.env.USERPROFILE || '';
}

/**
 * 获取 Filter 环境变量原始值（供 config hash 计算）
 */
export function getFilterEnvValues(): { ignorePatterns: string; includePatterns: string } {
  return {
    ignorePatterns: process.env.IGNORE_PATTERNS || '',
    includePatterns: process.env.INCLUDE_PATTERNS || '',
  };
}

/**
 * 获取 Git Commit 消息生成所需的 LLM 配置
 */
export function getGitCommitLlmConfig(): { baseUrl?: string; apiKey?: string; model: string } {
  const baseUrl =
    process.env.ACE_LLM_BASE_URL ||
    process.env.RERANK_BASE_URL?.replace('/rerank', '/chat/completions');
  const apiKey = process.env.ACE_LLM_API_KEY || process.env.RERANK_API_KEYS?.split(',')[0]?.trim();
  const model = process.env.ACE_LLM_MODEL || 'Qwen/Qwen2.5-7B-Instruct';
  return { baseUrl, apiKey, model };
}

/**
 * 获取 Dashboard 展示所需的环境变量快照
 */
export function getDashboardEnvSnapshot(): {
  embeddingsApiKeys: string;
  embeddingsBaseUrl: string;
  embeddingsModel: string;
  rerankApiKeys: string;
  rerankBaseUrl: string;
  rerankModel: string;
  googleClientId: string;
  googleClientSecret: string;
} {
  return {
    embeddingsApiKeys: process.env.EMBEDDINGS_API_KEYS || '',
    embeddingsBaseUrl: process.env.EMBEDDINGS_BASE_URL || '',
    embeddingsModel: process.env.EMBEDDINGS_MODEL || '',
    rerankApiKeys: process.env.RERANK_API_KEYS || '',
    rerankBaseUrl: process.env.RERANK_BASE_URL || '',
    rerankModel: process.env.RERANK_MODEL || '',
    googleClientId: process.env.GOOGLE_CLIENT_ID || '',
    googleClientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
  };
}

/**
 * 运行时热更新配置环境变量（供 Web Dashboard 保存后同步内存快照）
 */
export function updateRuntimeEnv(updates: Record<string, string>): void {
  Object.assign(process.env, updates);
}

export { isDev };
