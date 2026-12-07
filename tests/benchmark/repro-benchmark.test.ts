import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  evaluateTaskReadinessWithinBudget,
  extractRgQueryTerms,
  formatReproBenchmarkMarkdown,
  loadReproBenchmarkDataset,
  runReproducibleBenchmark,
} from '../../src/search/eval/reproBenchmark.js';

test('ace-self-benchmark.v1.json 数据集结构合法且全部真值文件存在于仓库', async () => {
  const dataset = await loadReproBenchmarkDataset('benchmarks/ace-self-benchmark.v1.json');

  assert.equal(dataset.datasetId, 'ace-self-benchmark.v1');
  assert.ok(dataset.cases.length >= 20, `期望至少 20 条真实评测用例，实际 ${dataset.cases.length}`);

  const categories = new Set(dataset.cases.map((c) => c.category));
  assert.ok(categories.has('bug_localization'));
  assert.ok(categories.has('architecture_intent'));
  assert.ok(categories.has('multi_file_edit'));

  for (const item of dataset.cases) {
    const relFiles = Object.keys(item.relevant);
    assert.ok(relFiles.length > 0, `${item.id} 必须包含至少 1 个相关文件`);
    for (const relPath of relFiles) {
      assert.ok(
        fs.existsSync(path.resolve(relPath)),
        `数据集真值文件不存在: ${item.id} -> ${relPath}`,
      );
    }
  }
});

test('extractRgQueryTerms 与 evaluateTaskReadinessWithinBudget 计算准确', () => {
  const terms = extractRgQueryTerms(
    'Where are outbound provider URLs checked against SSRF?',
    ['validateOutboundProviderUrl'],
  );
  assert.equal(terms[0], 'validateOutboundProviderUrl');
  assert.ok(terms.includes('outbound'));
  assert.ok(terms.includes('SSRF'));
  assert.equal(terms.includes('Where'), false);

  const longPadding = 'x'.repeat(8000);
  const payload = `export function firstTarget() {}\n${longPadding}\nexport function secondTarget() {}`;

  // 预算充足时两个目标符号均在窗口内
  const fullBudget = evaluateTaskReadinessWithinBudget(
    payload,
    ['firstTarget', 'secondTarget'],
    3000,
  );
  assert.deepEqual(fullBudget, { ready: true, matchedCount: 2 });

  // 预算受限时末尾符号超出窗口，应判定为未就绪
  const tightBudget = evaluateTaskReadinessWithinBudget(
    payload,
    ['firstTarget', 'secondTarget'],
    500,
  );
  assert.deepEqual(tightBudget, { ready: false, matchedCount: 1 });
});

test('runReproducibleBenchmark 端到端对比 rg-baseline、ace-lexical-packer 与 ace-skeleton', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ace-repro-bench-e2e-'));
  const tmpRepo = path.join(tmpRoot, 'repo');
  const tmpDatasetPath = path.join(tmpRoot, 'bench.json');

  try {
    fs.mkdirSync(path.join(tmpRepo, 'src'), { recursive: true });

    // 构造一个包含大量无关噪音的大文件 + 两个高价值实现文件
    const fillerLines = Array.from(
      { length: 450 },
      (_, idx) => `export const noisyGatewayMetric_${idx} = "gateway auth token line ${idx}";`,
    ).join('\n');

    fs.writeFileSync(
      path.join(tmpRepo, 'src/bloatedGateway.ts'),
      `${fillerLines}\nexport function verifyGatewayHeader(h: string) {\n  const a = h.trim();\n  const b = a.startsWith("Bearer ");\n  const c = a.length > 12;\n  const d = !a.includes("\\n");\n  const e = b && c && d;\n  const f = e ? "ok" : "bad";\n  const g = f === "ok";\n  return g;\n}\n`,
      'utf-8',
    );

    fs.writeFileSync(
      path.join(tmpRepo, 'src/tokenRevoker.ts'),
      `export function revokeOwnerScopedToken(tokenId: string, ownerId: string): boolean {\n  if (!tokenId || !ownerId) {\n    return false;\n  }\n  const normalizedOwner = ownerId.trim();\n  const normalizedToken = tokenId.trim();\n  const composite = \`\${normalizedOwner}:\${normalizedToken}\`;\n  return composite.length > 3;\n}\n`,
      'utf-8',
    );

    fs.writeFileSync(
      tmpDatasetPath,
      JSON.stringify({
        datasetId: 'mini-repro-e2e',
        pinnedCommit: '0000000',
        tokenBudget: 1200,
        cases: [
          {
            id: 't1',
            category: 'multi_file_edit',
            query: 'verify gateway bearer header and revoke owner scoped token',
            technicalTerms: ['verifyGatewayHeader', 'revokeOwnerScopedToken'],
            relevant: {
              'src/bloatedGateway.ts': 2,
              'src/tokenRevoker.ts': 3,
            },
            targetSymbols: ['verifyGatewayHeader', 'revokeOwnerScopedToken'],
          },
        ],
      }),
      'utf-8',
    );

    const report = await runReproducibleBenchmark({
      datasetPath: tmpDatasetPath,
      repoPath: tmpRepo,
      kValues: [1, 2],
      useWorkingTree: true,
    });

    assert.equal(report.engines.length, 3);
    const rg = report.engines.find((e) => e.engine === 'rg-baseline');
    const acePack = report.engines.find((e) => e.engine === 'ace-lexical-packer');
    const aceSkel = report.engines.find((e) => e.engine === 'ace-skeleton');

    assert.ok(rg && acePack && aceSkel);
    assert.equal(acePack.ranking.recallAtK['2'], 1);
    // ContextPacker 仅打包命中代码段，交付 Token 显著低于读取完整大文件的 rg-baseline
    assert.ok(
      acePack.deliveredTokens.mean < rg.deliveredTokens.mean,
      `期望 ContextPacker tokens (${acePack.deliveredTokens.mean}) < rg full-file tokens (${rg.deliveredTokens.mean})`,
    );
    assert.equal(acePack.taskReadyRate, 1);

    const markdown = formatReproBenchmarkMarkdown(report);
    assert.ok(markdown.includes('# ACE Reproducible Benchmark Report (mini-repro-e2e)'));
    assert.ok(markdown.includes('`rg-baseline`'));
    assert.ok(markdown.includes('`ace-lexical-packer`'));
    assert.ok(markdown.includes('`ace-skeleton`'));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
