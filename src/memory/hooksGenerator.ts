/**
 * Claude Code Native Lifecycle Hooks Generator & Benchmark
 *
 * 跨平台（Windows / macOS / Linux）生成并度量生命周期钩子：
 * 1. SessionStart (.claude/hooks/session-start.mjs)：直接通过 process.execPath 调用编译后的 ACE 入口，
 *    规避 Windows 下 npx ENOENT 与 ~2s 启动开销；空记忆库零 Token 注入。
 * 2. PreCompact (.claude/hooks/pre-compact.mjs，默认 opt-in)：在会话压缩前提取工作区变更与最近任务摘要，
 *    经 SecretScrubber 脱敏与字符预算裁剪后，以单条滚动快照 (rolling upsert) 写入记忆库。
 * 3. benchmarkLifecycleHooks：实测子进程端到端延迟 (mean/p50/p95 ms) 与注入 Token 成本。
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { generateProjectId, initDb } from '../db/index.js';
import { SavingsLedger } from '../ledger/SavingsLedger.js';
import { SecretScrubber } from '../security/SecretScrubber.js';
import { logger } from '../utils/logger.js';
import { MemoryService } from './MemoryService.js';

export interface SetupHooksOptions {
  /** 是否同时启用 PreCompact 压缩前快照钩子（默认 false，需显式 opt-in） */
  includePreCompact?: boolean;
  /** 是否同时启用项目级 PreToolUse Guard Hooks（借鉴 RemGraph/Gortex，拦截大文件全量 Read 与宽泛 grep/rg） */
  includeGuardHooks?: boolean;
  /** large-read-guard 允许单次读取的最大行数（默认 250） */
  maxReadLines?: number;
  /** large-read-guard 允许单次读取的最大字符数（默认 25000） */
  maxReadChars?: number;
  /** SessionStart 编译上下文的最大字符预算（默认 4000，约 1050 tokens） */
  maxChars?: number;
  /** PreCompact 单条滚动快照的最大字符预算（默认 600，约 150 tokens） */
  preCompactMaxChars?: number;
  /** 显式指定 ACE CLI JS 入口路径（默认自动定位包目录下的 dist/index.js） */
  aceEntryPath?: string;
}

export interface SetupHooksResult {
  success: boolean;
  hooksDir: string;
  settingsPath: string;
  createdFiles: string[];
  enabledHooks: Array<'SessionStart' | 'PreCompact' | 'PreToolUse'>;
  resolvedAceEntry: string;
}

export interface PreCompactHookPayload {
  session_id?: string;
  transcript_path?: string;
  trigger?: 'manual' | 'auto' | string;
  custom_instructions?: string;
  cwd?: string;
}

export interface PreCompactCaptureResult {
  saved: boolean;
  memoryId?: string;
  dirtyFiles: string[];
  branch?: string;
  snapshotChars: number;
  snapshotTokens: number;
  redactedSecrets: number;
}

export interface HookLatencyStats {
  iterations: number;
  meanMs: number;
  p50Ms: number;
  p95Ms: number;
}

export interface HookBenchmarkItem {
  hook: 'SessionStart' | 'PreCompact';
  scriptPath: string;
  latency: HookLatencyStats;
  injectedChars: number;
  injectedTokens: number;
  validJsonOutput: boolean;
}

export interface LifecycleHookBenchmarkReport {
  repoPath: string;
  platform: NodeJS.Platform;
  nodeVersion: string;
  results: HookBenchmarkItem[];
}

const PRE_COMPACT_TAG = 'pre-compact-snapshot';
const TRANSCRIPT_TAIL_BYTES = 16 * 1024;

/**
 * 自动向上查找 ACE 包根目录下的 dist/index.js，确保跨平台用 node 直接执行而无需 npx
 */
export function resolveAceCliEntryPath(explicitPath?: string): string {
  if (explicitPath) {
    return path.resolve(explicitPath);
  }

  let currentDir = path.dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 5; depth++) {
    const candidatePkg = path.join(currentDir, 'package.json');
    const candidateDist = path.join(currentDir, 'dist', 'index.js');
    if (fs.existsSync(candidatePkg)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(candidatePkg, 'utf-8')) as {
          bin?: Record<string, string>;
        };
        if (pkg.bin && ('ace' in pkg.bin || 'coderecall' in pkg.bin)) {
          return candidateDist;
        }
      } catch {
        // ignore
      }
    }
    const parent = path.dirname(currentDir);
    if (parent === currentDir) break;
    currentDir = parent;
  }

  return path.resolve(process.cwd(), 'dist', 'index.js');
}

function buildSessionStartScript(aceEntryPath: string, maxChars: number): string {
  const embeddedEntry = JSON.stringify(aceEntryPath);
  return `#!/usr/bin/env node
/**
 * ACE Context Engine - Cross-Platform Claude Code SessionStart Hook
 * Uses process.execPath directly (no npx overhead or Windows .cmd ENOENT).
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const repoRoot = process.cwd();
const embeddedAceEntry = ${embeddedEntry};
const maxChars = ${Math.max(200, Math.floor(maxChars))};

function emitContext(markdown) {
  const text = typeof markdown === 'string' ? markdown : '';
  const payload = {
    additionalContext: text,
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: text,
    },
  };
  process.stdout.write(JSON.stringify(payload));
}

function resolveRunner() {
  const candidates = [
    process.env.ACE_CLI_ENTRY,
    embeddedAceEntry,
    path.join(repoRoot, 'dist', 'index.js'),
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return {
        cmd: process.execPath,
        args: [candidate, 'memory', 'compile', repoRoot, '--max-chars', String(maxChars), '--json'],
        shell: false,
      };
    }
  }

  if (process.platform === 'win32') {
    return {
      cmd: 'cmd.exe',
      args: ['/d', '/s', '/c', 'ace', 'memory', 'compile', repoRoot, '--max-chars', String(maxChars), '--json'],
      shell: false,
    };
  }

  return {
    cmd: 'ace',
    args: ['memory', 'compile', repoRoot, '--max-chars', String(maxChars), '--json'],
    shell: false,
  };
}

function parseLastJsonObject(rawStdout) {
  const trimmed = (rawStdout || '').trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const startIdx = trimmed.lastIndexOf('\\n{');
    if (startIdx >= 0) {
      return JSON.parse(trimmed.slice(startIdx + 1));
    }
    return null;
  }
}

try {
  const runner = resolveRunner();
  const res = spawnSync(runner.cmd, runner.args, {
    encoding: 'utf-8',
    timeout: 4500,
    windowsHide: true,
    shell: runner.shell,
    env: { ...process.env, LOG_LEVEL: 'error' },
  });

  if (res.status === 0 && res.stdout) {
    const data = parseLastJsonObject(res.stdout);
    const hasItems = data && typeof data.itemCount === 'number' ? data.itemCount > 0 : Boolean(data?.markdown);
    emitContext(hasItems ? data.markdown : '');
  } else {
    emitContext('');
  }
} catch {
  emitContext('');
}
`;
}

function buildPreCompactScript(aceEntryPath: string, preCompactMaxChars: number): string {
  const embeddedEntry = JSON.stringify(aceEntryPath);
  return `#!/usr/bin/env node
/**
 * ACE Context Engine - Cross-Platform Claude Code PreCompact Hook (Opt-in)
 * Captures dirty git files + recent task summary into a bounded rolling memory snapshot.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const repoRoot = process.cwd();
const embeddedAceEntry = ${embeddedEntry};
const maxChars = ${Math.max(200, Math.floor(preCompactMaxChars))};

async function readStdinText() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf-8');
}

function resolveRunner() {
  const candidates = [
    process.env.ACE_CLI_ENTRY,
    embeddedAceEntry,
    path.join(repoRoot, 'dist', 'index.js'),
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return {
        cmd: process.execPath,
        args: [candidate, 'memory', 'capture-compact', repoRoot, '--max-chars', String(maxChars), '--json'],
      };
    }
  }

  if (process.platform === 'win32') {
    return {
      cmd: 'cmd.exe',
      args: ['/d', '/s', '/c', 'ace', 'memory', 'capture-compact', repoRoot, '--max-chars', String(maxChars), '--json'],
    };
  }

  return {
    cmd: 'ace',
    args: ['memory', 'capture-compact', repoRoot, '--max-chars', String(maxChars), '--json'],
  };
}

try {
  const stdinPayload = await readStdinText();
  const runner = resolveRunner();
  spawnSync(runner.cmd, runner.args, {
    input: stdinPayload,
    encoding: 'utf-8',
    timeout: 4500,
    windowsHide: true,
    env: { ...process.env, LOG_LEVEL: 'error' },
  });
} catch {
  // PreCompact 绝不能阻塞客户端压缩流程
}

process.stdout.write(JSON.stringify({ continue: true }));
`;
}

interface ClaudeHookCommandEntry {
  type: 'command';
  command: string;
}

interface ClaudeHookMatcherEntry {
  matcher?: string;
  command?: string;
  hooks?: ClaudeHookCommandEntry[];
}

function isAceHookMatcherEntry(entry: ClaudeHookMatcherEntry, scriptBasename: string): boolean {
  if (typeof entry.command === 'string' && entry.command.includes(scriptBasename)) {
    return true;
  }
  if (Array.isArray(entry.hooks)) {
    return entry.hooks.some(
      (h) => typeof h?.command === 'string' && h.command.includes(scriptBasename),
    );
  }
  return false;
}

function buildLargeReadGuardScript(maxReadLines: number, maxReadChars: number): string {
  const safeMaxLines = Math.max(50, Math.floor(maxReadLines));
  const safeMaxChars = Math.max(2000, Math.floor(maxReadChars));
  return `#!/usr/bin/env node
/**
 * ACE Context Engine - Project-Local Large Read Guard (PreToolUse: Read)
 * 借鉴 RemGraph/Gortex：拦截对仓库内大文件的无切片全量读取，引导使用 ACE skeleton/expand-chunk。
 */

import fs from 'node:fs';
import path from 'node:path';

const MAX_LINES = ${safeMaxLines};
const MAX_CHARS = ${safeMaxChars};

async function readStdinText() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf-8');
}

function deny(reason) {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reason,
      },
    }),
  );
}

try {
  const raw = (await readStdinText()).trim();
  if (!raw) process.exit(0);
  const payload = JSON.parse(raw);
  const input = payload?.tool_input ?? {};
  const targetFile = typeof input.file_path === 'string' ? input.file_path : '';
  const limit = typeof input.limit === 'number' ? input.limit : undefined;

  if (!targetFile || (limit !== undefined && limit <= MAX_LINES)) {
    process.exit(0);
  }

  const repoRoot = path.resolve(payload?.cwd || process.cwd());
  const resolved = path.resolve(repoRoot, targetFile);
  const rel = path.relative(repoRoot, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel) || !fs.existsSync(resolved)) {
    process.exit(0);
  }

  const stat = fs.statSync(resolved);
  if (!stat.isFile()) process.exit(0);

  const content = fs.readFileSync(resolved, 'utf-8');
  const lineCount = content.split(/\\r?\\n/).length;
  if (lineCount > MAX_LINES || content.length > MAX_CHARS) {
    const posixRel = rel.replace(/\\\\/g, '/');
    deny(
      \`[ACE large-read-guard] "\${posixRel}" has \${lineCount} lines (\${content.length} chars), exceeding the \${MAX_LINES}-line / \${MAX_CHARS}-char budget. Use ACE MCP codebase-retrieval (response_mode: "skeleton") or expand-chunk, or pass Read with limit <= \${MAX_LINES}.\`,
    );
  }
} catch {
  // 钩子异常时 fail-open，绝不阻断正常会话
}
`;
}

function buildSearchMethodGuardScript(): string {
  return `#!/usr/bin/env node
/**
 * ACE Context Engine - Project-Local Search Method Guard (PreToolUse: Grep|Bash)
 * 借鉴 RemGraph/Gortex：拦截对仓库源码目录的宽泛 grep/rg 全盘扫描，引导优先使用 ACE codebase-retrieval。
 */

import fs from 'node:fs';
import path from 'node:path';

async function readStdinText() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf-8');
}

function deny(reason) {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reason,
      },
    }),
  );
}

try {
  const raw = (await readStdinText()).trim();
  if (!raw) process.exit(0);
  const payload = JSON.parse(raw);
  const toolName = String(payload?.tool_name || '');
  const input = payload?.tool_input ?? {};
  const repoRoot = path.resolve(payload?.cwd || process.cwd());

  if (toolName === 'Grep') {
    const searchPath = typeof input.path === 'string' ? input.path.trim() : '';
    if (!searchPath) {
      deny(
        '[ACE search-method-guard] Broad repo-wide Grep is blocked. Use ACE MCP codebase-retrieval (pair information_request with technical_terms) or scope Grep to a single file.',
      );
      process.exit(0);
    }
    const resolved = path.resolve(repoRoot, searchPath);
    const rel = path.relative(repoRoot, resolved);
    if (!rel.startsWith('..') && !path.isAbsolute(rel) && fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      deny(
        \`[ACE search-method-guard] Directory Grep on "\${rel || '.'}" is blocked. Use ACE MCP codebase-retrieval first to save context tokens.\`,
      );
    }
    process.exit(0);
  }

  if (toolName === 'Bash') {
    const cmd = typeof input.command === 'string' ? input.command.trim() : '';
    if (/^(?:rg|ripgrep)\\s+/.test(cmd) || /^grep\\s+-[a-zA-Z]*[rR]/.test(cmd)) {
      deny(
        '[ACE search-method-guard] Recursive shell grep/rg sweeps waste context tokens. Use ACE MCP codebase-retrieval instead.',
      );
    }
  }
} catch {
  // 钩子异常时 fail-open
}
`;
}

function upsertClaudeHookGroup(
  existingList: unknown,
  scriptBasename: string,
  commandString: string,
  matcher = '.*',
): ClaudeHookMatcherEntry[] {
  const list = Array.isArray(existingList) ? (existingList as ClaudeHookMatcherEntry[]) : [];
  const preserved = list.filter((entry) => !isAceHookMatcherEntry(entry, scriptBasename));
  preserved.push({
    matcher,
    hooks: [
      {
        type: 'command',
        command: commandString,
      },
    ],
  });
  return preserved;
}

/**
 * 生成跨平台 Claude Code 原生生命周期钩子并无损更新 .claude/settings.json
 */
export function setupClaudeCodeHooks(
  repoPath: string,
  options: SetupHooksOptions = {},
): SetupHooksResult {
  const normalizedRepo = path.resolve(repoPath);
  const claudeDir = path.join(normalizedRepo, '.claude');
  const hooksDir = path.join(claudeDir, 'hooks');
  const settingsPath = path.join(claudeDir, 'settings.json');

  const includePreCompact = Boolean(options.includePreCompact);
  const includeGuardHooks = Boolean(options.includeGuardHooks);
  const maxReadLines = options.maxReadLines ?? 250;
  const maxReadChars = options.maxReadChars ?? 25_000;
  const maxChars = options.maxChars ?? 4000;
  const preCompactMaxChars = options.preCompactMaxChars ?? 600;
  const resolvedAceEntry = resolveAceCliEntryPath(options.aceEntryPath);

  fs.mkdirSync(hooksDir, { recursive: true });

  const createdFiles: string[] = [];
  const enabledHooks: Array<'SessionStart' | 'PreCompact' | 'PreToolUse'> = ['SessionStart'];

  // 1. 生成 session-start.mjs
  const sessionStartScriptPath = path.join(hooksDir, 'session-start.mjs');
  fs.writeFileSync(
    sessionStartScriptPath,
    buildSessionStartScript(resolvedAceEntry, maxChars),
    'utf-8',
  );
  createdFiles.push(sessionStartScriptPath);

  // 2. 可选生成 pre-compact.mjs（Opt-in）
  if (includePreCompact) {
    const preCompactScriptPath = path.join(hooksDir, 'pre-compact.mjs');
    fs.writeFileSync(
      preCompactScriptPath,
      buildPreCompactScript(resolvedAceEntry, preCompactMaxChars),
      'utf-8',
    );
    createdFiles.push(preCompactScriptPath);
    enabledHooks.push('PreCompact');
  }

  // 2.5 可选生成项目级 PreToolUse Guard Hooks（Opt-in）
  if (includeGuardHooks) {
    const largeReadGuardPath = path.join(hooksDir, 'large-read-guard.mjs');
    fs.writeFileSync(
      largeReadGuardPath,
      buildLargeReadGuardScript(maxReadLines, maxReadChars),
      'utf-8',
    );
    createdFiles.push(largeReadGuardPath);

    const searchMethodGuardPath = path.join(hooksDir, 'search-method-guard.mjs');
    fs.writeFileSync(searchMethodGuardPath, buildSearchMethodGuardScript(), 'utf-8');
    createdFiles.push(searchMethodGuardPath);
    enabledHooks.push('PreToolUse');
  }

  // 3. 无损更新并升级 .claude/settings.json 至嵌套 hooks 标准结构
  let settings: Record<string, unknown> = {};
  if (fs.existsSync(settingsPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        settings = parsed as Record<string, unknown>;
      }
    } catch {
      settings = {};
    }
  }

  const existingHooks =
    settings.hooks && typeof settings.hooks === 'object' && !Array.isArray(settings.hooks)
      ? { ...(settings.hooks as Record<string, unknown>) }
      : {};

  existingHooks.SessionStart = upsertClaudeHookGroup(
    existingHooks.SessionStart,
    'session-start.mjs',
    'node ".claude/hooks/session-start.mjs"',
  );

  if (includePreCompact) {
    existingHooks.PreCompact = upsertClaudeHookGroup(
      existingHooks.PreCompact,
      'pre-compact.mjs',
      'node ".claude/hooks/pre-compact.mjs"',
    );
  }

  if (includeGuardHooks) {
    let preToolUse = upsertClaudeHookGroup(
      existingHooks.PreToolUse,
      'large-read-guard.mjs',
      'node ".claude/hooks/large-read-guard.mjs"',
      'Read',
    );
    preToolUse = upsertClaudeHookGroup(
      preToolUse,
      'search-method-guard.mjs',
      'node ".claude/hooks/search-method-guard.mjs"',
      'Grep|Bash',
    );
    existingHooks.PreToolUse = preToolUse;
  }

  settings.hooks = existingHooks;
  fs.writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf-8');
  createdFiles.push(settingsPath);

  logger.info(
    { repoPath: normalizedRepo, enabledHooks, createdFiles },
    'Claude Code native hooks configured successfully',
  );

  return {
    success: true,
    hooksDir,
    settingsPath,
    createdFiles,
    enabledHooks,
    resolvedAceEntry,
  };
}

function collectGitWorkingState(repoPath: string): { branch?: string; dirtyFiles: string[] } {
  try {
    const res = spawnSync('git', ['status', '--porcelain', '-b', '-uall'], {
      cwd: repoPath,
      encoding: 'utf-8',
      timeout: 2500,
      windowsHide: true,
    });
    if (res.status !== 0 || !res.stdout) {
      return { dirtyFiles: [] };
    }

    const lines = res.stdout.split(/\r?\n/).filter(Boolean);
    let branch: string | undefined;
    const dirtyFiles: string[] = [];

    for (const line of lines) {
      if (line.startsWith('## ')) {
        branch = line.slice(3).split('...')[0]?.trim();
        continue;
      }
      const rawPath = line.slice(3).trim();
      if (!rawPath) continue;
      const arrowIdx = rawPath.indexOf(' -> ');
      const effectivePath = (arrowIdx >= 0 ? rawPath.slice(arrowIdx + 4) : rawPath).replace(
        /\\/g,
        '/',
      );
      dirtyFiles.push(effectivePath);
      if (dirtyFiles.length >= 12) break;
    }

    return { branch, dirtyFiles };
  } catch {
    return { dirtyFiles: [] };
  }
}

function extractRecentTranscriptHint(transcriptPath?: string): string | null {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return null;
  }

  try {
    const stat = fs.statSync(transcriptPath);
    if (!stat.isFile() || stat.size === 0) return null;

    const readSize = Math.min(stat.size, TRANSCRIPT_TAIL_BYTES);
    const startOffset = Math.max(0, stat.size - readSize);
    const fd = fs.openSync(transcriptPath, 'r');
    const buf = Buffer.alloc(readSize);
    try {
      fs.readSync(fd, buf, 0, readSize, startOffset);
    } finally {
      fs.closeSync(fd);
    }

    const tailText = buf.toString('utf-8');
    const lines = tailText.split(/\r?\n/).filter((l) => l.trim().startsWith('{'));

    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const entry = JSON.parse(lines[i]) as {
          role?: string;
          type?: string;
          content?: unknown;
          message?: { role?: string; content?: unknown };
        };
        const role = entry.role ?? entry.message?.role ?? entry.type;
        const msgContent = entry.message?.content;
        const rawContent =
          typeof entry.content === 'string'
            ? entry.content
            : typeof msgContent === 'string'
              ? msgContent
              : Array.isArray(msgContent)
                ? msgContent
                    .map((c: unknown) => {
                      const part = c as { text?: unknown } | null;
                      return typeof part?.text === 'string' ? part.text : '';
                    })
                    .join(' ')
                : '';

        const cleaned = rawContent.replace(/\s+/g, ' ').trim();
        if (
          cleaned &&
          (role === 'user' || role === 'human' || entry.type === 'user' || i === lines.length - 1)
        ) {
          return cleaned.slice(0, 240);
        }
      } catch {
        // 跳过被截断的首行或非 JSON 行
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * 捕获会话压缩前的工作状态并以单条滚动快照 (rolling upsert) 存入 Agent Memory
 */
export function capturePreCompactSnapshot(
  repoPath: string,
  payload: PreCompactHookPayload = {},
  options: { maxChars?: number } = {},
): PreCompactCaptureResult {
  const normalizedRepo = path.resolve(repoPath);
  const maxChars = Math.max(150, options.maxChars ?? 600);

  const { branch, dirtyFiles } = collectGitWorkingState(normalizedRepo);
  const transcriptHint = extractRecentTranscriptHint(payload.transcript_path);
  const customHint =
    typeof payload.custom_instructions === 'string' ? payload.custom_instructions.trim() : '';

  const rawParts: string[] = [];
  if (branch) {
    rawParts.push(`Branch: \`${branch}\``);
  }
  if (dirtyFiles.length > 0) {
    rawParts.push(`Active modified files (${dirtyFiles.length}): ${dirtyFiles.join(', ')}`);
  }
  if (customHint) {
    rawParts.push(`Compact focus: ${customHint.slice(0, 180)}`);
  } else if (transcriptHint) {
    rawParts.push(`Recent objective: ${transcriptHint}`);
  }

  if (rawParts.length === 0) {
    return {
      saved: false,
      dirtyFiles: [],
      branch,
      snapshotChars: 0,
      snapshotTokens: 0,
      redactedSecrets: 0,
    };
  }

  const scrubbed = SecretScrubber.scrub(rawParts.join(' | '));
  const boundedContent =
    scrubbed.cleanText.length > maxChars
      ? `${scrubbed.cleanText.slice(0, maxChars - 3)}...`
      : scrubbed.cleanText;

  const projectId = generateProjectId(normalizedRepo);
  const db = initDb(projectId);
  try {
    // 滚动替换旧的 pre-compact 快照，避免多次 /compact 导致记忆表无限膨胀
    db.prepare('DELETE FROM agent_memory WHERE tags LIKE ?').run(`%"${PRE_COMPACT_TAG}"%`);

    const memoryService = new MemoryService(db);
    const triggerTag = typeof payload.trigger === 'string' ? payload.trigger : 'auto';
    const item = memoryService.recordMemory({
      category: 'decision',
      title: 'Pre-Compact Working State Snapshot',
      content: boundedContent,
      targetFiles: dirtyFiles.slice(0, 8),
      tags: [PRE_COMPACT_TAG, `trigger:${triggerTag}`],
      priority: 85,
    });

    return {
      saved: true,
      memoryId: item.id,
      dirtyFiles,
      branch,
      snapshotChars: boundedContent.length,
      snapshotTokens: SavingsLedger.estimateTokens(boundedContent),
      redactedSecrets: scrubbed.redactedCount,
    };
  } finally {
    db.close();
  }
}

function summarizeLatencies(samples: readonly number[]): HookLatencyStats {
  if (samples.length === 0) {
    return { iterations: 0, meanMs: 0, p50Ms: 0, p95Ms: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const pick = (p: number) =>
    sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];

  return {
    iterations: sorted.length,
    meanMs: Math.round((sum / sorted.length) * 100) / 100,
    p50Ms: Math.round(pick(50) * 100) / 100,
    p95Ms: Math.round(pick(95) * 100) / 100,
  };
}

/**
 * 实测当前仓库已安装生命周期钩子的端到端子进程延迟与注入 Token 开销
 */
export function benchmarkLifecycleHooks(
  repoPath: string,
  options: { iterations?: number; aceEntryPath?: string } = {},
): LifecycleHookBenchmarkReport {
  const normalizedRepo = path.resolve(repoPath);
  const iterations = Math.max(1, Math.min(20, options.iterations ?? 5));
  const hooksDir = path.join(normalizedRepo, '.claude', 'hooks');
  const childEnv: NodeJS.ProcessEnv | undefined = options.aceEntryPath
    ? { ...process.env, ACE_CLI_ENTRY: path.resolve(options.aceEntryPath) }
    : undefined;

  const results: HookBenchmarkItem[] = [];

  const sessionStartPath = path.join(hooksDir, 'session-start.mjs');
  if (fs.existsSync(sessionStartPath)) {
    const latencies: number[] = [];
    let lastAdditionalContext = '';
    let validJsonOutput = true;

    for (let i = 0; i < iterations; i++) {
      const t0 = performance.now();
      const res = spawnSync(process.execPath, [sessionStartPath], {
        cwd: normalizedRepo,
        encoding: 'utf-8',
        timeout: 10_000,
        windowsHide: true,
        env: childEnv,
      });
      latencies.push(performance.now() - t0);

      try {
        const parsed = JSON.parse((res.stdout || '').trim()) as { additionalContext?: string };
        lastAdditionalContext = parsed.additionalContext ?? '';
      } catch {
        validJsonOutput = false;
      }
    }

    results.push({
      hook: 'SessionStart',
      scriptPath: sessionStartPath,
      latency: summarizeLatencies(latencies),
      injectedChars: lastAdditionalContext.length,
      injectedTokens:
        lastAdditionalContext.length > 0 ? SavingsLedger.estimateTokens(lastAdditionalContext) : 0,
      validJsonOutput,
    });
  }

  const preCompactPath = path.join(hooksDir, 'pre-compact.mjs');
  if (fs.existsSync(preCompactPath)) {
    const latencies: number[] = [];
    let validJsonOutput = true;
    const sampleStdin = JSON.stringify({ trigger: 'manual', cwd: normalizedRepo });

    for (let i = 0; i < iterations; i++) {
      const t0 = performance.now();
      const res = spawnSync(process.execPath, [preCompactPath], {
        cwd: normalizedRepo,
        input: sampleStdin,
        encoding: 'utf-8',
        timeout: 10_000,
        windowsHide: true,
        env: childEnv,
      });
      latencies.push(performance.now() - t0);

      try {
        JSON.parse((res.stdout || '').trim());
      } catch {
        validJsonOutput = false;
      }
    }

    results.push({
      hook: 'PreCompact',
      scriptPath: preCompactPath,
      latency: summarizeLatencies(latencies),
      injectedChars: 0,
      injectedTokens: 0,
      validJsonOutput,
    });
  }

  return {
    repoPath: normalizedRepo,
    platform: process.platform,
    nodeVersion: process.version,
    results,
  };
}
