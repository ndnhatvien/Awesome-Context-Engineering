import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  findTouchedBusinessFlows,
  formatBusinessFlowsForContext,
  loadBusinessFlows,
  matchBusinessFlows,
  matchDomainTerms,
  normalizeDomainPhrase,
  verifyBusinessFlows,
  verifyDomainTerms,
} from '../../src/domain/index.js';

function createTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ace-domain-test-'));
  fs.mkdirSync(path.join(dir, 'src', 'auth'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.ace', 'flows'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'src', 'auth', 'login.ts'),
    'export class AuthService {\n  login(user: string) { return user; }\n}\n',
    'utf-8',
  );
  fs.writeFileSync(
    path.join(dir, 'src', 'auth', 'audit.ts'),
    'export function recordLoginAudit() { return true; }\n',
    'utf-8',
  );
  return dir;
}

test('Domain Terms Gate: 支持去重音（含越南语）全词匹配且对未映射查询零干扰', () => {
  const repo = createTempRepo();
  try {
    assert.equal(normalizeDomainPhrase('Đăng Nhập hệ thống', true), 'dang nhap he thong');

    fs.writeFileSync(
      path.join(repo, '.ace', 'terms.json'),
      JSON.stringify(
        {
          ignore_diacritics: true,
          terms: {
            'đăng nhập': ['AuthService.login', 'src/auth/login.ts'],
            'sign up': 'AuthService.register',
          },
        },
        null,
        2,
      ),
      'utf-8',
    );

    const hit = matchDomainTerms(repo, 'luong dang nhap cua nguoi dung hoat dong the nao?');
    assert.equal(hit.matchedTerms.length, 1);
    assert.equal(hit.matchedTerms[0].phrase, 'đăng nhập');
    assert.deepEqual(hit.injectedSymbols, ['AuthService.login', 'src/auth/login.ts']);

    const miss = matchDomainTerms(repo, 'how does database migration run?');
    assert.deepEqual(miss.matchedTerms, []);
    assert.deepEqual(miss.injectedSymbols, []);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('Domain Terms Gate: verifyDomainTerms 校验通过与漂移检测（缺失文件/缺失符号/越界路径）', async () => {
  const repo = createTempRepo();
  try {
    fs.writeFileSync(
      path.join(repo, '.ace', 'terms.json'),
      JSON.stringify({
        terms: {
          login: ['AuthService.login', 'src/auth/login.ts'],
        },
      }),
      'utf-8',
    );
    const ok = await verifyDomainTerms(repo);
    assert.equal(ok.valid, true);
    assert.equal(ok.totalTerms, 1);
    assert.equal(ok.totalTargets, 2);
    assert.deepEqual(ok.issues, []);

    fs.writeFileSync(
      path.join(repo, '.ace', 'terms.json'),
      JSON.stringify({
        terms: {
          broken: ['NonExistentSymbol', 'src/missing.ts', '../outside.ts'],
        },
      }),
      'utf-8',
    );
    const bad = await verifyDomainTerms(repo);
    assert.equal(bad.valid, false);
    assert.equal(bad.issues.length, 3);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('Verified Business Flows: 加载、短语/文件匹配、护栏格式化与 CI 漂移校验', async () => {
  const repo = createTempRepo();
  try {
    fs.writeFileSync(
      path.join(repo, '.ace', 'flows', 'user-login.json'),
      JSON.stringify(
        {
          id: 'user-login',
          title: 'User Login Pipeline',
          description: 'End-to-end login with audit event',
          phrases: ['đăng nhập', 'user login'],
          steps: [
            {
              role: 'entry',
              file: 'src/auth/login.ts',
              symbol: 'AuthService.login',
              note: 'Always validate credentials here, never bypass AuthService.',
            },
            {
              role: 'event',
              file: 'src/auth/audit.ts',
              symbol: 'recordLoginAudit',
              via: 'event auth.login',
            },
          ],
        },
        null,
        2,
      ),
      'utf-8',
    );

    const flows = loadBusinessFlows(repo);
    assert.equal(flows.length, 1);
    assert.equal(flows[0].id, 'user-login');

    const matched = matchBusinessFlows(repo, 'trace dang nhap flow', ['src/auth/login.ts']);
    assert.equal(matched.length, 1);
    assert.equal(matched[0].matchReason, 'both');

    const md = formatBusinessFlowsForContext(matched);
    assert.ok(md.includes('### Business Flows & Guardrails'));
    assert.ok(md.includes('Always validate credentials here'));
    assert.ok(md.includes('via event auth.login'));

    const report = await verifyBusinessFlows(repo);
    assert.equal(report.valid, true);
    assert.equal(report.totalFlows, 1);
    assert.equal(report.totalSteps, 2);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('Verified Business Flows: findTouchedBusinessFlows 检测 git 变更触及的业务流程', () => {
  const repo = createTempRepo();
  try {
    fs.writeFileSync(
      path.join(repo, '.ace', 'flows', 'user-login.json'),
      JSON.stringify({
        id: 'user-login',
        title: 'User Login Pipeline',
        phrases: ['login'],
        steps: [{ role: 'entry', file: 'src/auth/login.ts', symbol: 'AuthService.login' }],
      }),
      'utf-8',
    );

    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repo });
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    // 修改流程中的文件
    fs.appendFileSync(path.join(repo, 'src', 'auth', 'login.ts'), '\n// edited\n', 'utf-8');

    const touched = findTouchedBusinessFlows(repo, 'HEAD');
    assert.equal(touched.touchedFlows.length, 1);
    assert.equal(touched.touchedFlows[0].flow.id, 'user-login');
    assert.deepEqual(touched.touchedFlows[0].matchedFiles, ['src/auth/login.ts']);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
