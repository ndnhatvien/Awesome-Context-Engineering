import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { generateProjectId, initDb } from '../../src/db/index.js';
import {
  benchmarkLifecycleHooks,
  resolveAceCliEntryPath,
  setupClaudeCodeHooks,
} from '../../src/memory/hooksGenerator.js';
import { MemoryService } from '../../src/memory/MemoryService.js';
import { getProjectDataDir } from '../../src/utils/paths.js';

const ACE_DIST_ENTRY = resolveAceCliEntryPath();

test('setupClaudeCodeHooks: 默认仅启用 SessionStart，无损迁移旧版扁平配置并保留第三方钩子', () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'ace-hooks-migrate-'));

  try {
    const claudeDir = path.join(tmpRepo, '.claude');
    fs.mkdirSync(claudeDir, { recursive: true });

    // 预置旧版扁平 ACE SessionStart 配置 + 用户的第三方钩子
    fs.writeFileSync(
      path.join(claudeDir, 'settings.json'),
      JSON.stringify(
        {
          permissions: { allow: ['Read'] },
          hooks: {
            SessionStart: [
              { matcher: '.*', command: 'node .claude/hooks/session-start.mjs' },
              {
                matcher: 'startup',
                hooks: [{ type: 'command', command: 'echo custom-hook' }],
              },
            ],
            PostToolUse: [
              {
                matcher: 'Edit',
                hooks: [{ type: 'command', command: 'echo lint' }],
              },
            ],
          },
        },
        null,
        2,
      ),
      'utf-8',
    );

    const res = setupClaudeCodeHooks(tmpRepo, { aceEntryPath: ACE_DIST_ENTRY });
    assert.deepEqual(res.enabledHooks, ['SessionStart']);
    assert.equal(fs.existsSync(path.join(res.hooksDir, 'session-start.mjs')), true);
    assert.equal(fs.existsSync(path.join(res.hooksDir, 'pre-compact.mjs')), false);

    // 验证脚本不再调用 npx，包含跨平台 process.execPath 与 Windows cmd.exe / POSIX 兜底
    const scriptText = fs.readFileSync(path.join(res.hooksDir, 'session-start.mjs'), 'utf-8');
    assert.equal(scriptText.includes("spawnSync('npx'"), false);
    assert.ok(scriptText.includes('process.execPath'));
    assert.ok(scriptText.includes('cmd.exe'));

    const settings = JSON.parse(fs.readFileSync(res.settingsPath, 'utf-8')) as Record<string, any>;
    assert.deepEqual(settings.permissions, { allow: ['Read'] });
    assert.equal(settings.hooks.PostToolUse.length, 1);
    assert.equal(settings.hooks.PreCompact, undefined);

    // 旧版扁平 ACE 条目已升级为嵌套 hooks 数组，且第三方 startup 钩子仍保留
    assert.equal(settings.hooks.SessionStart.length, 2);
    assert.equal(settings.hooks.SessionStart[0].hooks[0].command, 'echo custom-hook');
    assert.deepEqual(settings.hooks.SessionStart[1], {
      matcher: '.*',
      hooks: [{ type: 'command', command: 'node ".claude/hooks/session-start.mjs"' }],
    });
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('SessionStart + Opt-in PreCompact 子进程端到端执行：空库零 Token、敏感信息脱敏、滚动单条覆盖与延迟/Token 度量', () => {
  assert.ok(
    fs.existsSync(ACE_DIST_ENTRY),
    `执行子进程钩子测试前需要已编译的 ${ACE_DIST_ENTRY}`,
  );

  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'ace-hooks-e2e-'));
  // 先执行 git init 再计算 projectId（generateProjectId 优先读取 .git 目录创建时间）
  spawnSync('git', ['init'], { cwd: tmpRepo, windowsHide: true });
  const projectId = generateProjectId(tmpRepo);

  try {
    fs.mkdirSync(path.join(tmpRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'src/payment.ts'), 'export const v = 1;\n', 'utf-8');

    const setup = setupClaudeCodeHooks(tmpRepo, {
      includePreCompact: true,
      maxChars: 3000,
      preCompactMaxChars: 500,
      aceEntryPath: ACE_DIST_ENTRY,
    });
    assert.deepEqual(setup.enabledHooks, ['SessionStart', 'PreCompact']);

    const sessionStartScript = path.join(setup.hooksDir, 'session-start.mjs');
    const preCompactScript = path.join(setup.hooksDir, 'pre-compact.mjs');

    // 1. 空记忆库执行 SessionStart：必须返回空字符串（0 额外 Token）且不污染 stdout
    const emptyRun = spawnSync(process.execPath, [sessionStartScript], {
      cwd: tmpRepo,
      encoding: 'utf-8',
      windowsHide: true,
    });
    assert.equal(emptyRun.status, 0);
    const emptyJson = JSON.parse(emptyRun.stdout);
    assert.equal(emptyJson.additionalContext, '');
    assert.equal(emptyJson.hookSpecificOutput.additionalContext, '');

    // 2. 构造带敏感 GitHub Token 的模拟会话 transcript，并连续触发 3 次 PreCompact
    const fakeGhSecret = ['ghp_', '123456789012345678901234567890123456'].join('');
    const transcriptPath = path.join(tmpRepo, 'transcript.jsonl');
    fs.writeFileSync(
      transcriptPath,
      `${JSON.stringify({ role: 'user', content: `Fix payment retry bug using token ${fakeGhSecret}` })}\n`,
      'utf-8',
    );

    for (let round = 0; round < 3; round++) {
      const preRun = spawnSync(process.execPath, [preCompactScript], {
        cwd: tmpRepo,
        input: JSON.stringify({
          session_id: `sess_${round}`,
          transcript_path: transcriptPath,
          trigger: 'manual',
        }),
        encoding: 'utf-8',
        windowsHide: true,
      });
      assert.equal(preRun.status, 0);
      assert.deepEqual(JSON.parse(preRun.stdout), { continue: true });
    }

    // 验证 SQLite 中仅保留 1 条滚动快照（无重复膨胀）且明文密钥已被擦除
    const db = initDb(projectId);
    try {
      const memService = new MemoryService(db);
      const allDecisions = memService.listMemories('decision');
      assert.equal(allDecisions.length, 1, '多次 PreCompact 应滚动覆盖单条快照而非无限累加');
      assert.equal(allDecisions[0].content.includes(fakeGhSecret), false);
      assert.ok(allDecisions[0].content.includes('[REDACTED_GITHUB_TOKEN]'));
      assert.ok(allDecisions[0].content.includes('src/payment.ts'));
    } finally {
      db.close();
    }

    // 3. 再次运行 SessionStart，验证压缩前保存的工作状态被成功恢复注入
    const restoredRun = spawnSync(process.execPath, [sessionStartScript], {
      cwd: tmpRepo,
      encoding: 'utf-8',
      windowsHide: true,
    });
    assert.equal(restoredRun.status, 0);
    const restoredJson = JSON.parse(restoredRun.stdout);
    assert.ok(restoredJson.additionalContext.includes('Pre-Compact Working State Snapshot'));
    assert.ok(restoredJson.additionalContext.includes('src/payment.ts'));
    assert.equal(restoredJson.additionalContext.includes(fakeGhSecret), false);

    // 4. 度量端到端延迟与 Token 开销
    const bench = benchmarkLifecycleHooks(tmpRepo, {
      iterations: 3,
      aceEntryPath: ACE_DIST_ENTRY,
    });
    assert.equal(bench.results.length, 2);
    const sessionBench = bench.results.find((r) => r.hook === 'SessionStart');
    const compactBench = bench.results.find((r) => r.hook === 'PreCompact');
    assert.ok(sessionBench && compactBench);
    assert.equal(sessionBench.validJsonOutput, true);
    assert.equal(compactBench.validJsonOutput, true);
    assert.ok(sessionBench.injectedTokens > 0 && sessionBench.injectedTokens <= 400);
    assert.ok(sessionBench.latency.p50Ms > 0);
  } finally {
    fs.rmSync(getProjectDataDir(projectId), { recursive: true, force: true });
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});
