import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setupClaudeCodeHooks } from '../../src/memory/hooksGenerator.js';

function createTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ace-guards-test-'));
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  const bigLines = Array.from({ length: 320 }, (_, i) => `export const line${i} = ${i};`).join(
    '\n',
  );
  fs.writeFileSync(path.join(dir, 'src', 'big.ts'), bigLines, 'utf-8');
  fs.writeFileSync(path.join(dir, 'src', 'small.ts'), 'export const ok = true;\n', 'utf-8');
  return dir;
}

test('Guard Hooks: setupClaudeCodeHooks(--guards) 生成项目级 PreToolUse 钩子并无损合并 settings.json', () => {
  const repo = createTempRepo();
  try {
    const res = setupClaudeCodeHooks(repo, {
      includeGuardHooks: true,
      maxReadLines: 250,
    });
    assert.equal(res.success, true);
    assert.ok(res.enabledHooks.includes('PreToolUse'));
    assert.ok(fs.existsSync(path.join(repo, '.claude', 'hooks', 'large-read-guard.mjs')));
    assert.ok(fs.existsSync(path.join(repo, '.claude', 'hooks', 'search-method-guard.mjs')));

    const settings = JSON.parse(fs.readFileSync(res.settingsPath, 'utf-8')) as {
      hooks: { PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }> };
    };
    assert.equal(settings.hooks.PreToolUse.length, 2);
    assert.equal(settings.hooks.PreToolUse[0].matcher, 'Read');
    assert.equal(settings.hooks.PreToolUse[1].matcher, 'Grep|Bash');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('Guard Hooks: large-read-guard 拦截无切片大文件读取，放行小文件与切片读取', () => {
  const repo = createTempRepo();
  try {
    setupClaudeCodeHooks(repo, { includeGuardHooks: true, maxReadLines: 250 });
    const hookScript = path.join(repo, '.claude', 'hooks', 'large-read-guard.mjs');

    // 1. 大文件全量读 -> deny
    const denyRes = spawnSync(process.execPath, [hookScript], {
      cwd: repo,
      encoding: 'utf-8',
      input: JSON.stringify({
        cwd: repo,
        tool_name: 'Read',
        tool_input: { file_path: path.join(repo, 'src', 'big.ts') },
      }),
    });
    assert.equal(denyRes.status, 0);
    const denyJson = JSON.parse(denyRes.stdout.trim()) as {
      hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
    };
    assert.equal(denyJson.hookSpecificOutput.permissionDecision, 'deny');
    assert.ok(denyJson.hookSpecificOutput.permissionDecisionReason.includes('codebase-retrieval'));

    // 2. 大文件带 limit<=250 切片读 -> allow (空输出)
    const slicedRes = spawnSync(process.execPath, [hookScript], {
      cwd: repo,
      encoding: 'utf-8',
      input: JSON.stringify({
        cwd: repo,
        tool_name: 'Read',
        tool_input: { file_path: path.join(repo, 'src', 'big.ts'), offset: 1, limit: 120 },
      }),
    });
    assert.equal(slicedRes.status, 0);
    assert.equal(slicedRes.stdout.trim(), '');

    // 3. 小文件 -> allow
    const smallRes = spawnSync(process.execPath, [hookScript], {
      cwd: repo,
      encoding: 'utf-8',
      input: JSON.stringify({
        cwd: repo,
        tool_name: 'Read',
        tool_input: { file_path: path.join(repo, 'src', 'small.ts') },
      }),
    });
    assert.equal(smallRes.status, 0);
    assert.equal(smallRes.stdout.trim(), '');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('Guard Hooks: search-method-guard 拦截宽泛目录 Grep 与递归 rg/grep，放行单文件与常规命令', () => {
  const repo = createTempRepo();
  try {
    setupClaudeCodeHooks(repo, { includeGuardHooks: true });
    const hookScript = path.join(repo, '.claude', 'hooks', 'search-method-guard.mjs');

    // 1. 全仓库 Grep -> deny
    const grepDeny = spawnSync(process.execPath, [hookScript], {
      cwd: repo,
      encoding: 'utf-8',
      input: JSON.stringify({
        cwd: repo,
        tool_name: 'Grep',
        tool_input: { pattern: 'export' },
      }),
    });
    const grepJson = JSON.parse(grepDeny.stdout.trim()) as {
      hookSpecificOutput: { permissionDecision: string };
    };
    assert.equal(grepJson.hookSpecificOutput.permissionDecision, 'deny');

    // 2. Bash rg 扫仓库 -> deny
    const rgDeny = spawnSync(process.execPath, [hookScript], {
      cwd: repo,
      encoding: 'utf-8',
      input: JSON.stringify({
        cwd: repo,
        tool_name: 'Bash',
        tool_input: { command: 'rg "export const" src/' },
      }),
    });
    const rgJson = JSON.parse(rgDeny.stdout.trim()) as {
      hookSpecificOutput: { permissionDecision: string };
    };
    assert.equal(rgJson.hookSpecificOutput.permissionDecision, 'deny');

    // 3. 单文件 Grep -> allow
    const singleFileGrep = spawnSync(process.execPath, [hookScript], {
      cwd: repo,
      encoding: 'utf-8',
      input: JSON.stringify({
        cwd: repo,
        tool_name: 'Grep',
        tool_input: { pattern: 'ok', path: path.join(repo, 'src', 'small.ts') },
      }),
    });
    assert.equal(singleFileGrep.stdout.trim(), '');

    // 4. 常规 Bash 命令 -> allow
    const gitStatus = spawnSync(process.execPath, [hookScript], {
      cwd: repo,
      encoding: 'utf-8',
      input: JSON.stringify({
        cwd: repo,
        tool_name: 'Bash',
        tool_input: { command: 'git status' },
      }),
    });
    assert.equal(gitStatus.stdout.trim(), '');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
