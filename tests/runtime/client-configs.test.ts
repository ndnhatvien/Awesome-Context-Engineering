import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  generateClientMcpConfig,
  mergeClientMcpConfigFile,
  parseMinimalTomlMcpServers,
  SUPPORTED_MCP_CLIENTS,
} from '../../src/cli/clientConfig.js';

function extractFencedBlocks(markdown: string, lang: 'json' | 'toml'): string[] {
  const regex = new RegExp(`\`\`\`${lang}\\r?\\n([\\s\\S]*?)\`\`\``, 'g');
  const blocks: string[] = [];
  while (true) {
    const match = regex.exec(markdown);
    if (!match) break;
    blocks.push(match[1].trim());
  }
  return blocks;
}

test('clientConfig: 全部支持客户端 x Local/Cloud x Windows/POSIX 配置矩阵全部合法', () => {
  for (const client of SUPPORTED_MCP_CLIENTS) {
    for (const platform of ['win32', 'posix'] as const) {
      // 1. Local 模式
      const localCfg = generateClientMcpConfig({
        client,
        mode: 'local',
        platform,
      });

      if (client === 'codex') {
        assert.equal(localCfg.format, 'toml');
        const parsed = parseMinimalTomlMcpServers(localCfg.content);
        assert.ok(parsed.ace, 'Codex local 配置应包含 [mcp_servers.ace]');
        if (platform === 'win32') {
          assert.equal(parsed.ace.command, 'cmd');
          assert.deepEqual(parsed.ace.args, ['/c', 'ace', 'mcp']);
        } else {
          assert.equal(parsed.ace.command, 'ace');
          assert.deepEqual(parsed.ace.args, ['mcp']);
        }
      } else {
        assert.equal(localCfg.format, 'json');
        const parsed = JSON.parse(localCfg.content) as Record<string, Record<string, any>>;
        const containerKey = Object.keys(parsed)[0];
        const entry = parsed[containerKey]?.ace;
        assert.ok(entry, `${client} local 配置应包含 ${containerKey}.ace`);
        if (client === 'opencode') {
          assert.equal(entry.type, 'local');
          assert.deepEqual(
            entry.command,
            platform === 'win32' ? ['cmd', '/c', 'ace', 'mcp'] : ['ace', 'mcp'],
          );
        } else if (platform === 'win32') {
          assert.equal(entry.command, 'cmd');
          assert.deepEqual(entry.args, ['/c', 'ace', 'mcp']);
        } else {
          assert.equal(entry.command, 'ace');
          assert.deepEqual(entry.args, ['mcp']);
        }
      }

      // 2. Cloud + BYOK 模式
      const cloudCfg = generateClientMcpConfig({
        client,
        mode: 'cloud',
        platform,
        serverUrl: 'https://ace.example.com/api/mcp',
        bearerToken: 'ace_test_token_123',
        includeByok: true,
      });

      if (client === 'codex') {
        const parsed = parseMinimalTomlMcpServers(cloudCfg.content);
        assert.ok(parsed.ace_cloud);
        assert.equal(parsed.ace_cloud.url, 'https://ace.example.com/api/mcp');
        assert.equal(parsed.ace_cloud.bearer_token_env_var, 'ACE_API_TOKEN');
        assert.deepEqual(parsed.ace_cloud.env_http_headers, {
          'x-embeddings-api-key': 'EMBEDDINGS_API_KEY',
          'x-rerank-api-key': 'RERANK_API_KEY',
        });
      } else {
        const parsed = JSON.parse(cloudCfg.content) as Record<string, Record<string, any>>;
        const containerKey = Object.keys(parsed)[0];
        const entry = parsed[containerKey]?.['ace-cloud'];
        assert.ok(entry, `${client} cloud 配置应包含 ${containerKey}.ace-cloud`);
        assert.equal(entry.headers.Authorization, 'Bearer ace_test_token_123');
        assert.ok(entry.headers['x-embeddings-api-key']);
        assert.ok(entry.headers['x-rerank-api-key']);

        if (client === 'windsurf') {
          assert.equal(entry.serverUrl, 'https://ace.example.com/api/mcp');
          assert.equal(entry.url, undefined);
        } else if (client === 'claude-code' || client === 'vscode') {
          assert.equal(entry.type, 'http');
          assert.equal(entry.url, 'https://ace.example.com/api/mcp');
        } else if (client === 'opencode') {
          assert.equal(entry.type, 'remote');
          assert.equal(entry.url, 'https://ace.example.com/api/mcp');
        } else {
          assert.equal(entry.url, 'https://ace.example.com/api/mcp');
        }
      }
    }
  }
});

test('mergeClientMcpConfigFile: JSON 与 TOML 无损合并均保留已有第三方 MCP Server 且幂等更新', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ace-client-cfg-test-'));

  try {
    // 1. JSON 合并
    const cursorJsonPath = path.join(tmpDir, '.cursor', 'mcp.json');
    fs.mkdirSync(path.dirname(cursorJsonPath), { recursive: true });
    fs.writeFileSync(
      cursorJsonPath,
      JSON.stringify(
        {
          mcpServers: {
            github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] },
          },
        },
        null,
        2,
      ),
      'utf-8',
    );

    const cursorLocal = generateClientMcpConfig({
      client: 'cursor',
      mode: 'local',
      platform: 'posix',
    });
    mergeClientMcpConfigFile(cursorJsonPath, cursorLocal);

    const mergedJson = JSON.parse(fs.readFileSync(cursorJsonPath, 'utf-8'));
    assert.ok(mergedJson.mcpServers.github, '不得丢失已有的 github MCP server');
    assert.deepEqual(mergedJson.mcpServers.ace, { command: 'ace', args: ['mcp'] });

    // 2. TOML 合并与幂等更新
    const codexTomlPath = path.join(tmpDir, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(codexTomlPath), { recursive: true });
    fs.writeFileSync(
      codexTomlPath,
      'model = "gpt-5"\n\n[mcp_servers.existing_tool]\ncommand = "node"\nargs = ["tool.js"]\n',
      'utf-8',
    );

    const codexPosix = generateClientMcpConfig({
      client: 'codex',
      mode: 'local',
      platform: 'posix',
    });
    mergeClientMcpConfigFile(codexTomlPath, codexPosix);

    // 再次合并 win32 配置，验证原 [mcp_servers.ace] 被原地替换而非重复追加
    const codexWin = generateClientMcpConfig({
      client: 'codex',
      mode: 'local',
      platform: 'win32',
    });
    const mergedTomlResult = mergeClientMcpConfigFile(codexTomlPath, codexWin);

    assert.ok(mergedTomlResult.mergedContent.includes('model = "gpt-5"'));
    const aceHeaderMatches = mergedTomlResult.mergedContent.match(/\[mcp_servers\.ace\]/g) ?? [];
    assert.equal(aceHeaderMatches.length, 1, '[mcp_servers.ace] 不得重复出现');

    const parsedToml = parseMinimalTomlMcpServers(mergedTomlResult.mergedContent);
    assert.deepEqual(parsedToml.existing_tool, { command: 'node', args: ['tool.js'] });
    assert.deepEqual(parsedToml.ace, { command: 'cmd', args: ['/c', 'ace', 'mcp'] });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('docs/QUICKSTART_CLIENTS.md 与 README.md 中的全部 MCP JSON/TOML 代码块语法合法且 Cloud 块均包含认证配置', () => {
  const quickstartText = fs.readFileSync(path.resolve('docs/QUICKSTART_CLIENTS.md'), 'utf-8');
  const jsonBlocks = extractFencedBlocks(quickstartText, 'json');
  const tomlBlocks = extractFencedBlocks(quickstartText, 'toml');

  assert.ok(jsonBlocks.length >= 9, `期望至少 9 个 JSON 示例块，实际 ${jsonBlocks.length}`);
  assert.equal(tomlBlocks.length, 3, '期望 3 个 Codex TOML 示例块（POSIX Local, Win Local, Cloud）');

  for (const block of jsonBlocks) {
    const parsed = JSON.parse(block) as { mcpServers?: Record<string, Record<string, any>> };
    assert.ok(parsed.mcpServers, 'JSON 示例必须包含顶层 mcpServers');

    for (const [name, entry] of Object.entries(parsed.mcpServers)) {
      const isRemote = Boolean(entry.url || entry.serverUrl);
      if (isRemote) {
        assert.ok(
          typeof entry.headers?.Authorization === 'string' &&
            entry.headers.Authorization.startsWith('Bearer '),
          `Cloud MCP 示例 "${name}" 必须显式配置 Authorization: Bearer 请求头以通过鉴权`,
        );
      } else {
        assert.equal(typeof entry.command, 'string');
        assert.ok(Array.isArray(entry.args));
      }
    }
  }

  for (const block of tomlBlocks) {
    const servers = parseMinimalTomlMcpServers(block);
    const entries = Object.entries(servers);
    assert.ok(entries.length >= 1, 'TOML 示例必须至少定义一个 [mcp_servers.<name>]');
    for (const [name, entry] of entries) {
      if (entry.url) {
        assert.equal(
          entry.bearer_token_env_var,
          'ACE_API_TOKEN',
          `Codex Cloud 示例 "${name}" 必须声明 bearer_token_env_var`,
        );
      } else {
        assert.equal(typeof entry.command, 'string');
        assert.ok(Array.isArray(entry.args));
      }
    }
  }

  // 同时校验 README.md 中的所有 mcpServers JSON 代码块
  const readmeText = fs.readFileSync(path.resolve('README.md'), 'utf-8');
  const readmeJsonBlocks = extractFencedBlocks(readmeText, 'json').filter((b) =>
    b.includes('"mcpServers"'),
  );
  assert.ok(readmeJsonBlocks.length >= 2);
  for (const block of readmeJsonBlocks) {
    const parsed = JSON.parse(block) as { mcpServers: Record<string, Record<string, any>> };
    for (const [name, entry] of Object.entries(parsed.mcpServers)) {
      if (entry.url || entry.serverUrl) {
        assert.ok(
          typeof entry.headers?.Authorization === 'string' &&
            entry.headers.Authorization.startsWith('Bearer '),
          `README.md 中的 Cloud MCP 示例 "${name}" 不得缺失 Bearer 鉴权头`,
        );
      }
    }
  }
});
