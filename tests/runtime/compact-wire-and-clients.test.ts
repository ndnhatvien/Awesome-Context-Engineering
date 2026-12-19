import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  generateClientMcpConfig,
  mergeClientMcpConfigFile,
  SUPPORTED_MCP_CLIENTS,
} from '../../src/cli/clientConfig.js';
import {
  measureCompactWireSavings,
  parseContextPackCompact,
  serializeContextPackCompact,
} from '../../src/search/compactFormat.js';
import type { ContextPack } from '../../src/search/types.js';

function createSampleContextPack(): ContextPack {
  return {
    query: 'login flow',
    seeds: [
      {
        filePath: 'src/auth/controller.ts',
        chunkIndex: 0,
        score: 0.9421,
        source: 'hybrid',
        record: {
          chunk_id: 'src/auth/controller.ts#0',
          file_path: 'src/auth/controller.ts',
          chunk_index: 0,
          raw_start: 0,
          raw_end: 120,
          vector_text: '',
          display_code: '',
          language: 'typescript',
          breadcrumb: 'AuthController.login',
          vector: [],
        },
      },
    ],
    expanded: [],
    files: [
      {
        filePath: 'src/auth/controller.ts',
        segments: [
          {
            filePath: 'src/auth/controller.ts',
            rawStart: 0,
            rawEnd: 92,
            startLine: 10,
            endLine: 15,
            score: 0.9421,
            breadcrumb: 'AuthController.login',
            text: "@Controller('auth')\nexport class AuthController {\n  @Post('login')\n  login() { return true; }\n}",
          },
        ],
      },
    ],
  };
}

test('ACE1 Compact Wire Format: 100% 无损往返解析（含 @ 装饰器源码行）且显著节约字节与 Token', () => {
  const pack = createSampleContextPack();
  const wire = serializeContextPackCompact(pack);
  assert.ok(wire.startsWith('@ACE1 v=1 '));
  assert.ok(wire.includes("@@Controller('auth')"));

  const parsed = parseContextPackCompact(wire);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.seeds.length, 1);
  assert.equal(parsed.seeds[0].filePath, 'src/auth/controller.ts');
  assert.equal(parsed.seeds[0].score, 0.9421);
  assert.equal(parsed.files.length, 1);
  assert.equal(parsed.files[0].segments[0].content, pack.files[0].segments[0].text);
  assert.equal(parsed.files[0].segments[0].breadcrumb, 'AuthController.login');

  const savings = measureCompactWireSavings(pack);
  assert.ok(savings.compactBytes < savings.jsonBytes, 'ACE1 字节数应低于 JSON');
  assert.ok(savings.byteSavingsPct > 0);
});

test('Expanded MCP Client Configs: 支持 vscode / cline / zed / opencode 无损合并写入', () => {
  for (const client of ['vscode', 'cline', 'zed', 'opencode'] as const) {
    assert.ok(SUPPORTED_MCP_CLIENTS.includes(client));
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ace-clients-ext-'));
  try {
    const cases = [
      { client: 'vscode' as const, containerKey: 'servers', file: '.vscode/mcp.json' },
      { client: 'cline' as const, containerKey: 'mcpServers', file: '.cline/cline_mcp_settings.json' },
      { client: 'zed' as const, containerKey: 'context_servers', file: '.zed/settings.json' },
      { client: 'opencode' as const, containerKey: 'mcp', file: 'opencode.json' },
    ];

    for (const item of cases) {
      const targetFile = path.join(tmpDir, item.file);
      fs.mkdirSync(path.dirname(targetFile), { recursive: true });
      fs.writeFileSync(
        targetFile,
        JSON.stringify({ [item.containerKey]: { existing: { command: 'other' } } }, null, 2),
        'utf-8',
      );

      const generated = generateClientMcpConfig({
        client: item.client,
        mode: 'local',
        platform: 'posix',
        projectDir: tmpDir,
      });
      mergeClientMcpConfigFile(targetFile, generated);

      const merged = JSON.parse(fs.readFileSync(targetFile, 'utf-8')) as Record<
        string,
        Record<string, unknown>
      >;
      assert.ok(merged[item.containerKey].existing, `${item.client} 应保留已有配置`);
      assert.ok(merged[item.containerKey].ace, `${item.client} 应写入 ace 配置`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
