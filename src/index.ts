#!/usr/bin/env node
// 配置必须最先加载（包含环境变量初始化）
import './config.js';

import fsSync, { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cac from 'cac';
import { formatIndexSummary } from './cli/indexSummary.js';
import { DEFAULT_ENV_TEMPLATE } from './config.js';
import { generateProjectId, initDb } from './db/index.js';
import { SavingsLedger } from './ledger/index.js';
import {
  benchmarkLifecycleHooks,
  capturePreCompactSnapshot,
  type MemoryCategory,
  MemoryService,
  type PreCompactHookPayload,
  setupClaudeCodeHooks,
} from './memory/index.js';
import { setupAgentPlugin } from './plugin/index.js';
import type { ScanStats } from './scanner/index.js';
import { logger } from './utils/logger.js';
import { getConfigBaseDir, getProjectDbPath } from './utils/paths.js';

// 读取 package.json 获取版本号
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgPath = path.resolve(__dirname, '../package.json');
const pkg = JSON.parse(await fs.readFile(pkgPath, 'utf-8'));

const cli = cac('ace');

// 自定义版本输出，只显示版本号
if (process.argv.includes('-v') || process.argv.includes('--version')) {
  console.log(pkg.version);
  process.exit(0);
}

cli
  .command('init', '初始化 ACE 配置')
  .option('--plugin', '同时生成遵循 Agent Plugins v1.0.0 规范的便携插件目录 (.ace/plugin/)')
  .option('--plugin-dir <dir>', '指定 Agent Plugin 输出目录')
  .action(async (options: { plugin?: boolean; pluginDir?: string } = {}) => {
    const configDir = getConfigBaseDir();
    const envFile = path.join(configDir, '.env');

    logger.info('开始初始化 ACE...');

    if (options.plugin) {
      setupAgentPlugin({
        projectPath: process.cwd(),
        pluginDir: options.pluginDir,
        version: pkg.version,
      });
      console.log('✅ Agent Plugin (v1.0.0) 生成成功: .ace/plugin/');
    }

    // 创建配置目录
    try {
      await fs.mkdir(configDir, { recursive: true });
      logger.info(`创建配置目录: ${configDir}`);
    } catch (err) {
      const error = err as { code?: string; message?: string; stack?: string };
      if (error.code !== 'EEXIST') {
        logger.error({ err, stack: error.stack }, `创建配置目录失败: ${error.message}`);
        process.exit(1);
      }
      logger.info(`配置目录已存在: ${configDir}`);
    }

    // 检查是否已存在 .env 文件
    try {
      await fs.access(envFile);
      logger.warn(`.env 文件已存在: ${envFile}`);
      logger.info('初始化完成！');
      return;
    } catch {
      // 文件不存在，继续创建
    }

    // 写入默认 .env 配置
    try {
      await fs.writeFile(envFile, DEFAULT_ENV_TEMPLATE);
      logger.info(`创建 .env 文件: ${envFile}`);
    } catch (err) {
      const error = err as { message?: string; stack?: string };
      logger.error({ err, stack: error.stack }, `创建 .env 文件失败: ${error.message}`);
      process.exit(1);
    }

    logger.info('下一步操作:');
    logger.info(`   1. 编辑配置文件: ${envFile}`);
    logger.info('   2. 填写你的 API Key 和其他配置');
    logger.info('初始化完成！');
  });

cli
  .command('model [action] [model]', '管理本地 Embedding 模型（install/list/use/remove）')
  .option('--yes', '删除模型时确认执行')
  .action(
    async (action: string | undefined, model: string | undefined, options: { yes?: boolean }) => {
      try {
        const { runModelCommand } = await import('./cli/model.js');
        await runModelCommand(action, model, options);
      } catch (err) {
        const error = err as { message?: string; stack?: string };
        logger.error({ err, stack: error.stack }, `模型命令失败: ${error.message}`);
        process.exit(1);
      }
    },
  );

cli
  .command('index [path]', '扫描代码库并建立索引')
  .option('-f, --force', '强制重新索引')
  .action(async (targetPath: string | undefined, options: { force?: boolean }) => {
    const rootPath = targetPath ? path.resolve(targetPath) : process.cwd();
    const projectId = generateProjectId(rootPath);

    logger.debug(`开始扫描: ${rootPath}`);
    logger.debug(`项目 ID: ${projectId}`);
    if (options.force) {
      logger.info('强制重新索引: 是');
    }

    const startTime = Date.now();

    try {
      const { withLock } = await import('./utils/lock.js');
      const { scan } = await import('./scanner/index.js');

      // 进度日志节流：只在 30%、60%、90% 时输出（100% 由扫描完成日志代替）
      let lastLoggedPercent = 0;
      const stats: ScanStats = await withLock(
        projectId,
        'index',
        async () =>
          scan(rootPath, {
            force: options.force,
            onProgress: (current, total, message) => {
              if (total !== undefined) {
                const percent = Math.floor((current / total) * 100);
                if (percent >= lastLoggedPercent + 30 && percent < 100) {
                  logger.info(`索引进度: ${percent}% - ${message || ''}`);
                  lastLoggedPercent = Math.floor(percent / 30) * 30;
                }
              }
            },
          }),
        10 * 60 * 1000,
      );

      const duration = ((Date.now() - startTime) / 1000).toFixed(2);
      logger.info(formatIndexSummary(stats, duration));
    } catch (err) {
      const error = err as { message?: string; stack?: string };
      logger.error({ err, stack: error.stack }, `索引失败: ${error.message}`);
      process.exit(1);
    }
  });

cli.command('mcp', '启动 MCP 服务器 (stdio)').action(async () => {
  // 动态导入并启动 MCP 服务器
  const { startMcpServer } = await import('./mcp/server.js');
  try {
    await startMcpServer();
  } catch (err) {
    const error = err as { message?: string; stack?: string };
    logger.error(
      { error: error.message, stack: error.stack },
      `MCP 服务器启动失败: ${error.message}`,
    );
    process.exit(1);
  }
});

cli
  .command('mcp-http', '启动 MCP HTTP 服务器')
  .option('--port <port>', 'HTTP 端口号', { default: '3000' })
  .option('--host <host>', '监听地址', { default: '127.0.0.1' })
  .action(async (options: { port?: string; host?: string }) => {
    const port = parseInt(options.port || '3000', 10);
    const host = options.host || '127.0.0.1';

    if (Number.isNaN(port) || port < 1 || port > 65535) {
      logger.error(`无效的端口号: ${options.port}`);
      process.exit(1);
    }

    const { startHttpServer } = await import('./mcp/httpServer.js');
    try {
      await startHttpServer(port, host);
      logger.info(`MCP HTTP 服务器已启动在 http://${host}:${port}/mcp`);
      logger.info(`Health check: http://${host}:${port}/health`);
    } catch (err) {
      const error = err as { message?: string; stack?: string };
      logger.error(
        { error: error.message, stack: error.stack },
        `HTTP 服务器启动失败: ${error.message}`,
      );
      process.exit(1);
    }
  });

cli
  .command('search-context', '本地检索（参数对齐 MCP）')
  .option('--repo-path <path>', '代码库根目录（默认当前目录）')
  .option('--information-request <text>', '自然语言问题描述（必填）')
  .option('--technical-terms <terms>', '精确术语（逗号分隔）')
  .option('--source-code-only', '仅检索源码语言（排除 markdown/json/yaml 等）')
  .option('--include-languages <langs>', '仅包含指定语言（逗号分隔）')
  .option('--exclude-languages <langs>', '排除指定语言（逗号分隔）')
  .option('--zen', '使用 MCP Zen 配置（默认开启）')
  .option('--cost-aware', '启用 Value-per-Token 信息密度重排序')
  .action(
    async (options: {
      repoPath?: string;
      informationRequest?: string;
      technicalTerms?: string;
      sourceCodeOnly?: boolean;
      includeLanguages?: string;
      excludeLanguages?: string;
      zen?: boolean;
      costAware?: boolean;
    }) => {
      const repoPath = options.repoPath ? path.resolve(options.repoPath) : process.cwd();
      const informationRequest = options.informationRequest;
      if (!informationRequest) {
        logger.error('缺少 --information-request');
        process.exit(1);
      }

      const technicalTerms = (options.technicalTerms || '')
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
      // CLI 与工具层统一逗号分隔协议，确保本地检索与 MCP 参数口径一致。
      const includeLanguages = (options.includeLanguages || '')
        .split(',')
        .map((lang) => lang.trim())
        .filter(Boolean);
      const excludeLanguages = (options.excludeLanguages || '')
        .split(',')
        .map((lang) => lang.trim())
        .filter(Boolean);

      const useZen = options.zen !== false;

      const { handleCodebaseRetrieval } = await import('./mcp/tools/codebaseRetrieval.js');

      const response = await handleCodebaseRetrieval(
        {
          repo_path: repoPath,
          information_request: informationRequest,
          technical_terms: technicalTerms.length > 0 ? technicalTerms : undefined,
          source_code_only: options.sourceCodeOnly,
          include_languages: includeLanguages.length > 0 ? includeLanguages : undefined,
          exclude_languages: excludeLanguages.length > 0 ? excludeLanguages : undefined,
          cost_aware_ranking: options.costAware,
        },
        useZen ? undefined : {},
      );

      const text = response.content.map((item) => item.text).join('\n');
      process.stdout.write(`${text}\n`);
      if (response.isError) {
        process.exit(1);
      }
    },
  );

cli
  .command('tune <dataset>', '离线自动调参（RRF 回放）')
  .option('--target <metric>', '优化目标（mrr / recall@k / ndcg@k）', { default: 'mrr' })
  .option('--k <values>', '指标 K 列表（逗号分隔）', { default: '1,3,5' })
  .option('--top <n>', '输出前 N 组候选', { default: '5' })
  .option('--grid <json>', '参数网格 JSON（可选）')
  .action(
    async (
      dataset: string,
      options: {
        target?: string;
        k?: string;
        top?: string;
        grid?: string;
      },
    ) => {
      try {
        const { loadAutoTuneDataset } = await import('./search/eval/autoTuneDataset.js');
        const { runAutoTune } = await import('./search/eval/autoTune.js');

        const kValues = (options.k || '1,3,5')
          .split(',')
          .map((token) => Number(token.trim()))
          .filter((value) => Number.isFinite(value) && value > 0)
          .map((value) => Math.floor(value));

        if (kValues.length === 0) {
          throw new Error('--k 参数无效，应为正整数列表（如 1,3,5）');
        }

        let parsedGrid: unknown;
        if (options.grid) {
          parsedGrid = JSON.parse(options.grid);
        }

        const cases = await loadAutoTuneDataset(dataset);
        const result = runAutoTune(cases, {
          target: options.target || 'mrr',
          kValues,
          topN: Number(options.top || '5'),
          grid:
            parsedGrid && typeof parsedGrid === 'object' && !Array.isArray(parsedGrid)
              ? (parsedGrid as { wVec?: number[]; rrfK0?: number[]; fusedTopM?: number[] })
              : undefined,
        });

        logger.info(`自动调参完成: candidates=${result.totalCandidates}, target=${result.target}`);
        logger.info(
          `最佳参数: wVec=${result.best.config.wVec}, wLex=${result.best.config.wLex}, rrfK0=${result.best.config.rrfK0}, fusedTopM=${result.best.config.fusedTopM}, score=${result.best.targetScore.toFixed(6)}`,
        );

        process.stdout.write('=== Auto Tune Leaderboard ===\n');
        result.leaderboard.forEach((item, index) => {
          process.stdout.write(
            `${index + 1}. score=${item.targetScore.toFixed(6)} | wVec=${item.config.wVec}, wLex=${item.config.wLex}, rrfK0=${item.config.rrfK0}, fusedTopM=${item.config.fusedTopM}\n`,
          );
        });
      } catch (err) {
        const error = err as { message?: string; stack?: string };
        logger.error({ err, stack: error.stack }, `自动调参失败: ${error.message}`);
        process.exit(1);
      }
    },
  );

cli
  .command('feedback [path]', '查看检索隐式反馈闭环摘要')
  .option('--days <n>', '统计最近 N 天（默认 7）', { default: '7' })
  .option('--top <n>', '展示前 N 个高复用文件（默认 10）', { default: '10' })
  .action(async (targetPath: string | undefined, options: { days?: string; top?: string }) => {
    const rootPath = targetPath ? path.resolve(targetPath) : process.cwd();
    const projectId = generateProjectId(rootPath);

    const days = Math.max(1, Math.floor(Number(options.days || '7')));
    const top = Math.max(1, Math.floor(Number(options.top || '10')));

    try {
      const { initDb } = await import('./db/index.js');
      const { getFeedbackSummary } = await import('./search/feedbackLoop.js');

      const db = initDb(projectId);
      try {
        const summary = getFeedbackSummary(db, { days, top });

        logger.info(
          `反馈摘要: events=${summary.totalEvents}, zeroHitRate=${summary.zeroHitRate.toFixed(4)}, implicitSuccessRate=${summary.implicitSuccessRate.toFixed(4)}, positiveSignals=${summary.positiveSignals}, negativeSignals=${summary.negativeSignals}`,
        );

        process.stdout.write('=== Retrieval Feedback Summary ===\n');
        process.stdout.write(`projectId: ${projectId}\n`);
        process.stdout.write(`days: ${days}\n`);
        process.stdout.write(`totalEvents: ${summary.totalEvents}\n`);
        process.stdout.write(`zeroHitRate: ${summary.zeroHitRate.toFixed(6)}\n`);
        process.stdout.write(`implicitSuccessRate: ${summary.implicitSuccessRate.toFixed(6)}\n`);
        process.stdout.write(`positiveSignals: ${summary.positiveSignals}\n`);
        process.stdout.write(`negativeSignals: ${summary.negativeSignals}\n`);

        if (summary.topFiles.length > 0) {
          process.stdout.write('--- topFiles ---\n');
          summary.topFiles.forEach((item, index) => {
            process.stdout.write(
              `${index + 1}. ${item.filePath} | hits=${item.hitCount} | weight=${item.totalWeight.toFixed(4)}\n`,
            );
          });
        }
      } finally {
        db.close();
      }
    } catch (err) {
      const error = err as { message?: string; stack?: string };
      logger.error({ err, stack: error.stack }, `反馈摘要查询失败: ${error.message}`);
      process.exit(1);
    }
  });

cli
  .command('doctor [path]', '检查向量索引与 chunks_fts 一致性')
  .option('--repair', '删除 chunks_fts 中无对应向量的孤儿记录')
  .action(async (targetPath: string | undefined, options: { repair?: boolean }) => {
    const rootPath = targetPath ? path.resolve(targetPath) : process.cwd();
    const projectId = generateProjectId(rootPath);

    logger.info(`开始一致性检查: ${rootPath}`);
    logger.info(`项目 ID: ${projectId}`);

    try {
      const { inspectChunkIndexConsistency, repairChunkIndexConsistency } = await import(
        './search/chunkIndexConsistency.js'
      );
      const report = await inspectChunkIndexConsistency(projectId);

      logger.info(
        `一致性报告: vector=${report.vectorCount}, chunks_fts=${report.ftsCount}, missingInFts=${report.missingInFts.length}, missingInVector=${report.missingInVector.length}`,
      );

      if (report.missingInFts.length > 0) {
        logger.warn(
          `检测到 ${report.missingInFts.length} 条向量记录未进入 chunks_fts（建议执行 ace index --force 或增量索引）`,
        );
      }

      if (report.missingInVector.length > 0) {
        logger.warn(`检测到 ${report.missingInVector.length} 条 chunks_fts 孤儿记录`);
      }

      if (options.repair) {
        const fix = await repairChunkIndexConsistency(projectId);
        logger.info(`修复完成: 已删除 ${fix.removedFromFts} 条 chunks_fts 孤儿记录`);
      }
    } catch (err) {
      const error = err as { message?: string; stack?: string };
      logger.error({ err, stack: error.stack }, `一致性检查失败: ${error.message}`);
      process.exit(1);
    }
  });

cli
  .command('git-msg [path]', '生成 AI 驱动的 Git 提交消息')
  .option('--style <style>', '消息风格: conventional, simple, detailed', {
    default: 'conventional',
  })
  .option('--no-body', '不包含详细消息体')
  .action(async (targetPath: string | undefined, options: { style?: string; body?: boolean }) => {
    const rootPath = targetPath ? path.resolve(targetPath) : process.cwd();

    logger.info(`生成提交消息: ${rootPath}`);

    try {
      const { generateCommitMessage } = await import('./git/commitMessage.js');
      const { isGitRepository } = await import('./git/diff.js');

      if (!isGitRepository(rootPath)) {
        logger.error(`${rootPath} 不是 Git 仓库`);
        process.exit(1);
      }

      const style = (options.style as 'conventional' | 'simple' | 'detailed') || 'conventional';
      const includeBody = options.body !== false;

      const message = await generateCommitMessage(rootPath, {
        style,
        includeBody,
      });

      logger.info('生成的提交消息:');
      console.log('');
      console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
      console.log(message);
      console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
      console.log('');
      console.log('使用此消息:');
      console.log(`  git commit -m "${message.split('\n')[0]}"`);
      console.log('');
    } catch (err) {
      const error = err as { message?: string; stack?: string };
      logger.error({ err, stack: error.stack }, `生成提交消息失败: ${error.message}`);
      process.exit(1);
    }
  });

cli
  .command('tasks [path]', '检测项目中的可运行任务')
  .action(async (targetPath: string | undefined) => {
    const rootPath = targetPath ? path.resolve(targetPath) : process.cwd();

    logger.info(`检测任务: ${rootPath}`);

    try {
      const { detectProjectTasks } = await import('./mcp/tools/detectTasks.js');

      const tasks = detectProjectTasks(rootPath);

      if (tasks.length === 0) {
        logger.warn('未找到任何任务');
        console.log('');
        console.log('支持的文件: package.json, Makefile, justfile, deno.json, Cargo.toml');
        process.exit(0);
      }

      console.log('');
      console.log(`━━━━ 检测到 ${tasks.length} 个任务 ━━━━`);
      console.log('');

      // Group by type
      const grouped = tasks.reduce(
        (acc, task) => {
          if (!acc[task.type]) acc[task.type] = [];
          acc[task.type].push(task);
          return acc;
        },
        {} as Record<string, typeof tasks>,
      );

      for (const [type, typeTasks] of Object.entries(grouped)) {
        console.log(`【${type.toUpperCase()}】 (${typeTasks[0].file})`);
        for (const task of typeTasks) {
          const name = task.name.padEnd(35);
          const desc = task.description || task.command;
          console.log(`  ${name} ${desc}`);
        }
        console.log('');
      }

      console.log('运行任务:');
      console.log(`  ${tasks[0].command}`);
      console.log('');
    } catch (err) {
      const error = err as { message?: string; stack?: string };
      logger.error({ err, stack: error.stack }, `检测任务失败: ${error.message}`);
      process.exit(1);
    }
  });

cli
  .command('token create <userId>', '创建新的 API 访问 token')
  .option('--description <desc>', 'Token 描述')
  .option('--expires-in <days>', 'Token 有效期（天）')
  .action(async (userId: string, options: { description?: string; expiresIn?: string }) => {
    try {
      const { createToken } = await import('./auth/tokenManager.js');

      const expiresInDays = options.expiresIn ? parseInt(options.expiresIn, 10) : undefined;

      const { token, id } = createToken({
        userId,
        description: options.description,
        expiresInDays,
      });

      console.log('');
      console.log('━━━━ Token Created ━━━━');
      console.log('');
      console.log(`Token ID: ${id}`);
      console.log(`User ID:  ${userId}`);
      console.log(`Token:    ${token}`);
      console.log('');
      console.log('⚠️  Save this token securely - it will not be shown again!');
      console.log('');
      console.log('使用示例:');
      console.log(`  curl -H "Authorization: Bearer ${token}" http://localhost:3000/mcp/session`);
      console.log('');
    } catch (err) {
      const error = err as { message?: string; stack?: string };
      logger.error({ err, stack: error.stack }, `创建 token 失败: ${error.message}`);
      process.exit(1);
    }
  });

cli.command('token list <userId>', '列出用户的所有 token').action(async (userId: string) => {
  try {
    const { listTokens } = await import('./auth/tokenManager.js');

    const tokens = listTokens(userId);

    if (tokens.length === 0) {
      console.log('');
      console.log(`用户 ${userId} 没有活跃的 token`);
      console.log('');
      process.exit(0);
    }

    console.log('');
    console.log(`━━━━ Active Tokens for ${userId} ━━━━`);
    console.log('');

    for (const token of tokens) {
      const createdDate = new Date(token.createdAt).toISOString();
      const expiresDate = token.expiresAt ? new Date(token.expiresAt).toISOString() : 'Never';
      const lastUsed = token.lastUsedAt ? new Date(token.lastUsedAt).toISOString() : 'Never';

      console.log(`ID:          ${token.id}`);
      console.log(`Description: ${token.description || 'N/A'}`);
      console.log(`Created:     ${createdDate}`);
      console.log(`Expires:     ${expiresDate}`);
      console.log(`Last used:   ${lastUsed}`);
      console.log('');
    }
  } catch (err) {
    const error = err as { message?: string; stack?: string };
    logger.error({ err, stack: error.stack }, `列出 token 失败: ${error.message}`);
    process.exit(1);
  }
});

cli.command('token revoke <tokenId>', '撤销 token').action(async (tokenId: string) => {
  try {
    const { revokeToken } = await import('./auth/tokenManager.js');

    const revoked = revokeToken(tokenId);

    if (revoked) {
      console.log('');
      console.log(`✓ Token ${tokenId} 已撤销`);
      console.log('');
    } else {
      console.log('');
      console.log(`✗ Token ${tokenId} 不存在或已被撤销`);
      console.log('');
      process.exit(1);
    }
  } catch (err) {
    const error = err as { message?: string; stack?: string };
    logger.error({ err, stack: error.stack }, `撤销 token 失败: ${error.message}`);
    process.exit(1);
  }
});

cli.command('token cleanup', '清理过期的 token').action(async () => {
  try {
    const { cleanupExpiredTokens } = await import('./auth/tokenManager.js');

    const cleaned = cleanupExpiredTokens();

    console.log('');
    console.log(`✓ 清理了 ${cleaned} 个过期 token`);
    console.log('');
  } catch (err) {
    const error = err as { message?: string; stack?: string };
    logger.error({ err, stack: error.stack }, `清理 token 失败: ${error.message}`);
    process.exit(1);
  }
});

cli
  .command('impact <target>', '分析代码变更的影响范围')
  .option('--depth <n>', '分析深度', { default: '2' })
  .option('--json', '输出 JSON 格式')
  .action(async (target: string, options: { depth?: string; json?: boolean }) => {
    const rootPath = process.cwd();
    const projectId = generateProjectId(rootPath);

    const depth = Math.max(1, Math.floor(Number(options.depth || '2')));

    try {
      const { initDb } = await import('./db/index.js');
      const { ImpactGraphService } = await import('./graph/ImpactGraphService.js');

      const db = initDb(projectId);
      try {
        const service = new ImpactGraphService(db);
        const result = await service.analyzeImpact([target], {
          depth,
          includePaths: !options.json,
        });

        if (options.json) {
          process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        } else {
          console.log('');
          console.log(`━━━━ Impact Analysis: ${target} ━━━━`);
          console.log('');

          if (result.warnings.length > 0) {
            console.log('⚠️  Warnings:');
            for (const warning of result.warnings) {
              console.log(`  ${warning}`);
            }
            console.log('');
          }

          if (result.directTests.length > 0) {
            console.log(`【Direct Tests】 (${result.directTests.length})`);
            for (const test of result.directTests.slice(0, 10)) {
              const score = test.score.toFixed(3);
              const name = test.testName ? `"${test.testName}"` : path.basename(test.filePath);
              console.log(`  ${score}  ${name}`);
              console.log(`       ${test.filePath}:${test.depth}`);
            }
            console.log('');
          }

          if (result.indirectTests.length > 0) {
            console.log(`【Indirect Tests】 (${result.indirectTests.length})`);
            for (const test of result.indirectTests.slice(0, 10)) {
              const score = test.score.toFixed(3);
              const name = test.testName ? `"${test.testName}"` : path.basename(test.filePath);
              console.log(`  ${score}  ${name}`);
              console.log(`       ${test.filePath}:${test.depth}`);
            }
            console.log('');
          }

          if (result.affectedFiles.length > 0) {
            console.log(`【Affected Files】 (${result.affectedFiles.length})`);
            for (const file of result.affectedFiles.slice(0, 10)) {
              const score = file.score.toFixed(3);
              console.log(`  ${score}  ${file.filePath}`);
            }
            console.log('');
          }

          if (result.impactPaths.length > 0) {
            console.log('【Impact Paths】');
            for (const impactPath of result.impactPaths) {
              console.log(`  ${impactPath.description}`);
              console.log(`    ${impactPath.path.join(' → ')}`);
            }
            console.log('');
          }
        }
      } finally {
        db.close();
      }
    } catch (err) {
      const error = err as { message?: string; stack?: string };
      logger.error({ err, stack: error.stack }, `影响分析失败: ${error.message}`);
      process.exit(1);
    }
  });

cli
  .command('affected <target...>', '查找受影响的测试和文件')
  .option('--depth <n>', '分析深度', { default: '2' })
  .option('--json', '输出 JSON 格式')
  .option('--tests-only', '仅显示测试文件')
  .action(
    async (targets: string[], options: { depth?: string; json?: boolean; testsOnly?: boolean }) => {
      const rootPath = process.cwd();
      const projectId = generateProjectId(rootPath);

      const depth = Math.max(1, Math.floor(Number(options.depth || '2')));

      try {
        const { initDb } = await import('./db/index.js');
        const { ImpactGraphService } = await import('./graph/ImpactGraphService.js');

        const db = initDb(projectId);
        try {
          const service = new ImpactGraphService(db);
          const result = await service.analyzeImpact(targets, {
            depth,
            testsOnly: options.testsOnly,
            includePaths: false,
          });

          if (options.json) {
            process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
          } else {
            console.log('');
            console.log(`━━━━ Affected by: ${targets.join(', ')} ━━━━`);
            console.log('');

            if (result.warnings.length > 0) {
              console.log('⚠️  Warnings:');
              for (const warning of result.warnings) {
                console.log(`  ${warning}`);
              }
              console.log('');
            }

            const allTests = [...result.directTests, ...result.indirectTests];
            if (allTests.length > 0) {
              console.log(`【Affected Tests】 (${allTests.length})`);
              for (const test of allTests.slice(0, 20)) {
                const score = test.score.toFixed(3);
                const direct = test.isDirect ? '[direct]' : '[indirect]';
                const name = test.testName ? `"${test.testName}"` : path.basename(test.filePath);
                console.log(`  ${score}  ${direct}  ${name}`);
                console.log(`       ${test.filePath}`);
                console.log(`       ${test.reason}`);
              }
              console.log('');
            } else {
              console.log('No affected tests found.');
              console.log('');
            }

            if (!options.testsOnly && result.affectedFiles.length > 0) {
              console.log(`【Affected Files】 (${result.affectedFiles.length})`);
              for (const file of result.affectedFiles.slice(0, 15)) {
                const score = file.score.toFixed(3);
                console.log(`  ${score}  ${file.filePath}`);
              }
              console.log('');
            }

            if (allTests.length === 0 && result.affectedFiles.length === 0) {
              console.log('💡 Tip: The graph may not be indexed yet. Run "ace index" first.');
              console.log('');
            }
          }
        } finally {
          db.close();
        }
      } catch (err) {
        const error = err as { message?: string; stack?: string };
        logger.error({ err, stack: error.stack }, `查找受影响目标失败: ${error.message}`);
        process.exit(1);
      }
    },
  );

cli
  .command(
    'memory [action] [targetPath]',
    'Agent 四层记忆与上下文引擎 (list | add | compile | setup-hooks | capture-compact | benchmark-hooks)',
  )
  .option('--task <task>', '当前任务目标，用于编译 working context')
  .option('--category <category>', '记忆类别 (failure | strategy | constraint | decision)')
  .option('--title <title>', '记忆标题')
  .option('--content <content>', '记忆内容详情')
  .option('--files <files>', '关联文件路径（逗号分隔）')
  .option('--tags <tags>', '标签（逗号分隔）')
  .option('--max-chars <chars>', '上下文最大字符预算', { default: 6000 })
  .option('--pre-compact', 'setup-hooks 时同时启用 PreCompact 压缩前快照钩子')
  .option(
    '--guards',
    'setup-hooks 时同时启用项目级 PreToolUse Guard Hooks（拦截大文件全量 Read 与宽泛 grep/rg）',
  )
  .option('--iterations <n>', 'benchmark-hooks 采样次数', { default: 5 })
  .option('--json', 'JSON 格式输出')
  .action(
    async (
      action = 'list',
      targetPath = '.',
      options: {
        task?: string;
        category?: string;
        title?: string;
        content?: string;
        files?: string;
        tags?: string;
        maxChars?: number;
        preCompact?: boolean;
        guards?: boolean;
        iterations?: number;
        json?: boolean;
      } = {},
    ) => {
      try {
        const repoPath = path.resolve(targetPath);
        const projectId = generateProjectId(repoPath);

        if (action === 'setup-hooks') {
          const res = setupClaudeCodeHooks(repoPath, {
            includePreCompact: Boolean(options.preCompact),
            includeGuardHooks: Boolean(options.guards),
            maxChars: options.maxChars ? Number(options.maxChars) : 4000,
          });
          if (options.json) {
            process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
          } else {
            console.log(
              `\n✅ Claude Code native hooks 已配置完成 [${res.enabledHooks.join(', ')}]:`,
            );
            for (const f of res.createdFiles) {
              console.log(`  - ${f}`);
            }
            console.log(
              '\n提示: 在 Claude Code 中执行 `/hooks` 批准钩子即可自动注入上下文，也可运行 `ace memory benchmark-hooks` 测量延迟与 Token。\n',
            );
          }
          return;
        }

        if (action === 'capture-compact') {
          let payload: PreCompactHookPayload = {};
          if (!process.stdin.isTTY) {
            try {
              const chunks: Buffer[] = [];
              for await (const chunk of process.stdin) {
                chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer));
              }
              const rawStdin = Buffer.concat(chunks).toString('utf-8').trim();
              if (rawStdin) {
                payload = JSON.parse(rawStdin) as PreCompactHookPayload;
              }
            } catch {
              payload = {};
            }
          }
          const captured = capturePreCompactSnapshot(repoPath, payload, {
            maxChars: options.maxChars ? Number(options.maxChars) : 600,
          });
          if (options.json) {
            process.stdout.write(`${JSON.stringify(captured)}\n`);
          } else if (captured.saved) {
            console.log(
              `✅ 已保存 Pre-Compact 滚动快照 (${captured.snapshotChars} chars, ~${captured.snapshotTokens} tokens)`,
            );
          } else {
            console.log('ℹ️ 当前无待保存的工作区变更或摘要');
          }
          return;
        }

        if (action === 'benchmark-hooks') {
          const report = benchmarkLifecycleHooks(repoPath, {
            iterations: options.iterations ? Number(options.iterations) : 5,
          });
          if (options.json) {
            process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
          } else {
            console.log(`\n━━━━ Lifecycle Hooks Benchmark (${report.platform}) ━━━━\n`);
            if (report.results.length === 0) {
              console.log('尚未安装钩子，请先运行 `ace memory setup-hooks .`');
            } else {
              for (const item of report.results) {
                console.log(
                  `• ${item.hook}: p50=${item.latency.p50Ms}ms, p95=${item.latency.p95Ms}ms, mean=${item.latency.meanMs}ms | injected=${item.injectedTokens} tokens (${item.injectedChars} chars) | validJson=${item.validJsonOutput}`,
                );
              }
            }
            console.log('');
          }
          return;
        }

        // 快速路径：项目尚未建库时 compile 直接返回零 Token 空结果，避免无谓创建 FTS 表与日志污染 stdout
        if (action === 'compile' && !fsSync.existsSync(getProjectDbPath(projectId))) {
          const emptyCompiled = {
            markdown: '',
            itemCount: 0,
            estimatedTokens: 0,
            truncated: false,
          };
          if (options.json) {
            process.stdout.write(`${JSON.stringify(emptyCompiled)}\n`);
          } else {
            console.log('');
          }
          return;
        }

        const db = initDb(projectId);
        try {
          const memoryService = new MemoryService(db);

          if (action === 'add') {
            if (!options.category || !options.title || !options.content) {
              console.error('❌ 添加记忆需要指定 --category, --title 和 --content');
              process.exit(1);
            }
            const targetFiles = options.files ? options.files.split(',').map((f) => f.trim()) : [];
            const tags = options.tags ? options.tags.split(',').map((t) => t.trim()) : [];

            const item = memoryService.recordMemory({
              category: options.category as MemoryCategory,
              title: options.title,
              content: options.content,
              targetFiles,
              tags,
            });

            if (options.json) {
              process.stdout.write(`${JSON.stringify(item, null, 2)}\n`);
            } else {
              console.log(
                `\n✅ 成功记录 ${item.category.toUpperCase()} 记忆: "${item.title}" (ID: ${item.id})\n`,
              );
            }
          } else if (action === 'compile') {
            const existingCount = memoryService.listMemories(undefined, 1).length;
            if (existingCount === 0 && !options.task) {
              const emptyCompiled = {
                markdown: '',
                itemCount: 0,
                estimatedTokens: 0,
                truncated: false,
              };
              if (options.json) {
                process.stdout.write(`${JSON.stringify(emptyCompiled)}\n`);
              } else {
                console.log('');
              }
              return;
            }
            const targetFiles = options.files ? options.files.split(',').map((f) => f.trim()) : [];
            const compiled = memoryService.compileWorkingContext({
              task: options.task,
              targetFiles,
              maxChars: options.maxChars ? Number(options.maxChars) : 6000,
            });

            if (options.json) {
              process.stdout.write(`${JSON.stringify(compiled, null, 2)}\n`);
            } else {
              console.log(`\n${compiled.markdown}\n`);
            }
          } else {
            // list
            const memories = memoryService.listMemories(
              options.category ? (options.category as MemoryCategory) : undefined,
            );
            if (options.json) {
              process.stdout.write(`${JSON.stringify(memories, null, 2)}\n`);
            } else {
              console.log(`\n━━━━ Agent Memory [${memories.length} items] ━━━━\n`);
              if (memories.length === 0) {
                console.log('暂无记忆条目。可使用 "ace memory add" 记录经验与规则。');
              } else {
                for (const m of memories) {
                  const icon =
                    m.category === 'failure'
                      ? '❌'
                      : m.category === 'strategy'
                        ? '💡'
                        : m.category === 'constraint'
                          ? '🛡️'
                          : '📝';
                  const fileHint = m.targetFiles.length > 0 ? ` [${m.targetFiles.join(', ')}]` : '';
                  console.log(`${icon} [${m.category.toUpperCase()}] ${m.title}${fileHint}`);
                  console.log(`   ${m.content}`);
                }
              }
              console.log('');
            }
          }
        } finally {
          db.close();
        }
      } catch (err) {
        const error = err as { message?: string; stack?: string };
        logger.error({ err, stack: error.stack }, `Agent Memory 操作失败: ${error.message}`);
        process.exit(1);
      }
    },
  );

cli
  .command('savings [path]', '查看 Token 节约账本与多模型成本估算 (CCE Engine)')
  .option('--all', '查看所有已记录项目的汇总节约')
  .option('--days <number>', '统计天数 (默认 30 天)', { default: 30 })
  .option('--model <name>', '计算成本的模型 (默认 claude-3-5-sonnet)', {
    default: 'claude-3-5-sonnet',
  })
  .option('--json', '以 JSON 格式输出原始统计数据')
  .action(
    async (
      targetPath: string | undefined,
      options: {
        all?: boolean;
        days?: number;
        model?: string;
        json?: boolean;
      },
    ) => {
      const rootPath = targetPath ? path.resolve(targetPath) : process.cwd();
      const projectId = options.all ? undefined : generateProjectId(rootPath);
      const db = initDb(projectId || generateProjectId(rootPath));
      try {
        const ledger = new SavingsLedger(db);
        const summary = ledger.getSummary(projectId, Number(options.days) || 30);
        if (options.json) {
          process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
        } else {
          const report = SavingsLedger.formatTerminalReport(
            summary,
            options.model || 'claude-3-5-sonnet',
          );
          console.log(report);
        }
      } finally {
        db.close();
      }
    },
  );

cli
  .command(
    'mcp-config [client]',
    '生成或写入客户端 MCP 配置 (claude-code | codex | cursor | windsurf | claude-desktop | vscode | cline | zed | opencode | all)',
  )
  .option('--mode <mode>', '部署模式: local | cloud', { default: 'local' })
  .option('--url <url>', 'Cloud/HTTP MCP 端点 URL')
  .option('--token <token>', 'Cloud/HTTP Bearer Token')
  .option('--byok', '在 Cloud 配置中附带 BYOK Embedding/Reranker 请求头模板')
  .option('--platform <platform>', '目标系统: win32 | posix')
  .option('--write [targetPath]', '无损合并写入客户端配置文件')
  .action(
    async (
      client = 'all',
      options: {
        mode?: string;
        url?: string;
        token?: string;
        byok?: boolean;
        platform?: string;
        write?: boolean | string;
      } = {},
    ) => {
      try {
        const {
          PRIMARY_MCP_CLIENTS,
          SUPPORTED_MCP_CLIENTS,
          generateClientMcpConfig,
          isSupportedMcpClient,
          mergeClientMcpConfigFile,
        } = await import('./cli/clientConfig.js');

        const mode = options.mode === 'cloud' ? 'cloud' : options.mode === 'local' ? 'local' : null;
        if (!mode) {
          console.error(`❌ 无效的 --mode: ${options.mode}（可选: local, cloud）`);
          process.exit(1);
        }

        const platform =
          options.platform === undefined
            ? undefined
            : options.platform === 'win32' || options.platform === 'posix'
              ? options.platform
              : null;
        if (platform === null) {
          console.error(`❌ 无效的 --platform: ${options.platform}（可选: win32, posix）`);
          process.exit(1);
        }

        const targets =
          client === 'all'
            ? [...PRIMARY_MCP_CLIENTS]
            : isSupportedMcpClient(client)
              ? [client]
              : null;

        if (!targets) {
          console.error(
            `❌ 未知客户端: ${client}（可选: ${SUPPORTED_MCP_CLIENTS.join(', ')}, all）`,
          );
          process.exit(1);
        }

        if (options.write && targets.length > 1) {
          console.error('❌ 使用 --write 时请指定单个客户端（如: ace mcp-config cursor --write）');
          process.exit(1);
        }

        for (const targetClient of targets) {
          const generated = generateClientMcpConfig({
            client: targetClient,
            mode,
            platform,
            serverUrl: options.url,
            bearerToken: options.token,
            includeByok: options.byok,
          });

          if (options.write) {
            const customPath =
              typeof options.write === 'string' ? options.write : generated.defaultConfigPath;
            const merged = mergeClientMcpConfigFile(customPath, generated);
            console.log(
              `✅ 已无损合并 ${generated.displayName} (${mode}) 配置至: ${merged.targetPath}`,
            );
          } else {
            console.log(
              `━━━━ ${generated.displayName} [${generated.mode.toUpperCase()}] (${generated.defaultConfigPath}) ━━━━`,
            );
            if (generated.cliCommand) {
              console.log(`# CLI 快捷命令:\n#   ${generated.cliCommand}\n`);
            }
            process.stdout.write(`${generated.content}\n`);
          }
        }
      } catch (err) {
        const error = err as { message?: string; stack?: string };
        logger.error({ err, stack: error.stack }, `生成客户端 MCP 配置失败: ${error.message}`);
        process.exit(1);
      }
    },
  );

cli
  .command(
    'terms [action] [targetPath]',
    '管理与校验团队业务术语映射 (.ace/terms.json: list | check)',
  )
  .option('--json', 'JSON 格式输出')
  .action(async (action = 'list', targetPath = '.', options: { json?: boolean } = {}) => {
    try {
      const repoPath = path.resolve(targetPath);
      const { loadDomainTerms, verifyDomainTerms } = await import('./domain/terms.js');

      if (action === 'check') {
        const report = await verifyDomainTerms(repoPath);
        if (options.json) {
          process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
        } else if (!report.exists) {
          console.log(`ℹ️ 未找到术语配置文件: ${report.configPath}`);
        } else if (report.valid) {
          console.log(
            `✅ Terms Gate 校验通过: ${report.totalTerms} 条术语 / ${report.totalTargets} 个目标全部有效`,
          );
        } else {
          console.error(`❌ Terms Gate 校验发现 ${report.issues.length} 处漂移:`);
          for (const issue of report.issues) {
            console.error(`  - "${issue.phrase}" -> ${issue.target}: ${issue.reason}`);
          }
        }
        if (!report.valid) {
          process.exit(1);
        }
        return;
      }

      const loaded = loadDomainTerms(repoPath);
      if (options.json) {
        process.stdout.write(`${JSON.stringify(loaded ?? { entries: [] }, null, 2)}\n`);
      } else if (!loaded || loaded.entries.length === 0) {
        console.log('暂无业务术语映射。可在仓库根目录创建 .ace/terms.json 进行声明。');
      } else {
        console.log(`\n━━━━ Domain Terms [${loaded.entries.length} entries] ━━━━\n`);
        for (const entry of loaded.entries) {
          console.log(`• "${entry.phrase}" -> ${entry.targets.join(', ')}`);
        }
        console.log('');
      }
    } catch (err) {
      const error = err as { message?: string; stack?: string };
      logger.error({ err, stack: error.stack }, `Terms 命令失败: ${error.message}`);
      process.exit(1);
    }
  });

cli
  .command(
    'flows [action] [targetPath]',
    '管理与校验 Git 托管业务流程 (.ace/flows/*.json: list | check | touched)',
  )
  .option('--base <ref>', 'touched 对比的 Git 基准引用（默认 HEAD）', { default: 'HEAD' })
  .option('--json', 'JSON 格式输出')
  .action(
    async (action = 'list', targetPath = '.', options: { base?: string; json?: boolean } = {}) => {
      try {
        const repoPath = path.resolve(targetPath);
        const { findTouchedBusinessFlows, loadBusinessFlows, verifyBusinessFlows } = await import(
          './domain/flows.js'
        );

        if (action === 'check') {
          const report = await verifyBusinessFlows(repoPath);
          if (options.json) {
            process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
          } else if (!report.exists) {
            console.log(`ℹ️ 未找到业务流程目录: ${report.flowsDir}`);
          } else if (report.valid) {
            console.log(
              `✅ Business Flows 校验通过: ${report.totalFlows} 条流程 / ${report.totalSteps} 个步骤全部有效`,
            );
          } else {
            console.error(`❌ Business Flows 校验发现 ${report.issues.length} 处漂移:`);
            for (const issue of report.issues) {
              console.error(
                `  - [${issue.flowId}] step#${issue.stepIndex} (${issue.sourceFile}): ${issue.reason}`,
              );
            }
          }
          if (!report.valid) {
            process.exit(1);
          }
          return;
        }

        if (action === 'touched') {
          const report = findTouchedBusinessFlows(repoPath, options.base || 'HEAD');
          if (options.json) {
            process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
          } else if (report.touchedFlows.length === 0) {
            console.log(
              `ℹ️ 相对 ${report.baseRef} 的 ${report.changedFiles.length} 个变更文件未触及已声明的业务流程。`,
            );
          } else {
            console.log(
              `\n━━━━ Touched Business Flows (base: ${report.baseRef}, ${report.touchedFlows.length} flows) ━━━━\n`,
            );
            for (const item of report.touchedFlows) {
              console.log(
                `• ${item.flow.title} (${item.flow.id}) — 触及文件: ${item.matchedFiles.join(', ')}`,
              );
            }
            console.log('');
          }
          return;
        }

        const flows = loadBusinessFlows(repoPath);
        if (options.json) {
          process.stdout.write(`${JSON.stringify(flows, null, 2)}\n`);
        } else if (flows.length === 0) {
          console.log('暂无业务流程。可在仓库根目录创建 .ace/flows/<name>.json 进行声明。');
        } else {
          console.log(`\n━━━━ Business Flows [${flows.length} flows] ━━━━\n`);
          for (const flow of flows) {
            console.log(
              `• ${flow.title} (${flow.id}) — ${flow.steps.length} steps [${flow.sourceFile}]`,
            );
          }
          console.log('');
        }
      } catch (err) {
        const error = err as { message?: string; stack?: string };
        logger.error({ err, stack: error.stack }, `Flows 命令失败: ${error.message}`);
        process.exit(1);
      }
    },
  );

cli
  .command('watch [path]', '实时监听代码变更并自动增量更新索引（fs.watch + 防抖合并）')
  .option('--debounce <ms>', '防抖窗口毫秒数（默认 500）', { default: 500 })
  .action(async (targetPath = '.', options: { debounce?: number } = {}) => {
    const rootPath = path.resolve(targetPath);
    const debounceMs = Math.max(50, Number(options.debounce) || 500);
    const { FileWatcher } = await import('./watcher/index.js');

    const watcher = new FileWatcher(rootPath, {
      debounceMs,
      onSyncComplete: (event) => {
        const summary = event.stats
          ? `added=${event.stats.added}, modified=${event.stats.modified}, deleted=${event.stats.deleted}`
          : 'synced';
        logger.info(
          `⚡ 增量索引完成 (${event.elapsedMs}ms, ${event.changedPaths.length} files changed: ${summary})`,
        );
      },
      onError: (err) => {
        logger.error({ err }, `监听同步异常: ${err.message}`);
      },
    });

    const shutdown = () => {
      logger.info('正在停止 FileWatcher...');
      watcher.stop();
      process.exit(0);
    };

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);

    try {
      watcher.start();
      logger.info(`👀 正在监听代码变更: ${rootPath} (debounce=${debounceMs}ms, Ctrl+C 退出)`);
    } catch (err) {
      const error = err as { message?: string; stack?: string };
      logger.error({ err, stack: error.stack }, `启动监听失败: ${error.message}`);
      process.exit(1);
    }
  });

cli.help();
cli.parse();
