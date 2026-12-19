/**
 * 多客户端 MCP 配置生成与无损合并模块
 *
 * 为 Claude Code、OpenAI Codex、Cursor、Windsurf（及 Claude Desktop）生成
 * 经过校验的 Local (stdio) 与 Cloud (Streamable HTTP + Bearer + BYOK) 配置，
 * 并支持在不覆盖已有 MCP Server 的前提下无损合并至目标配置文件。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const PRIMARY_MCP_CLIENTS = ['claude-code', 'codex', 'cursor', 'windsurf'] as const;
export const SUPPORTED_MCP_CLIENTS = [
  ...PRIMARY_MCP_CLIENTS,
  'claude-desktop',
  'vscode',
  'cline',
  'zed',
  'opencode',
] as const;

export type McpClientId = (typeof SUPPORTED_MCP_CLIENTS)[number];
export type McpDeploymentMode = 'local' | 'cloud';
export type TargetPlatform = 'win32' | 'posix';

export interface ClientConfigOptions {
  client: McpClientId;
  mode?: McpDeploymentMode;
  platform?: TargetPlatform;
  serverUrl?: string;
  bearerToken?: string;
  includeByok?: boolean;
  projectDir?: string;
  homeDir?: string;
}

export interface GeneratedClientConfig {
  client: McpClientId;
  displayName: string;
  mode: McpDeploymentMode;
  platform: TargetPlatform;
  format: 'json' | 'toml';
  serverKey: string;
  defaultConfigPath: string;
  content: string;
  cliCommand?: string;
}

const DEFAULT_CLOUD_MCP_URL = 'https://your-ace-app.vercel.app/api/mcp';
const DEFAULT_TOKEN_PLACEHOLDER = 'ace_your_api_token_here';

export function isSupportedMcpClient(value: string): value is McpClientId {
  return (SUPPORTED_MCP_CLIENTS as readonly string[]).includes(value);
}

function buildLocalStdioCommand(platform: TargetPlatform): { command: string; args: string[] } {
  // Windows 下全局 pnpm/npm bin 为 .cmd 批处理包装器，无 shell 的客户端必须通过 cmd /c 启动
  if (platform === 'win32') {
    return { command: 'cmd', args: ['/c', 'ace', 'mcp'] };
  }
  return { command: 'ace', args: ['mcp'] };
}

function resolveDefaultClientConfigPath(params: {
  client: McpClientId;
  platform: TargetPlatform;
  projectDir: string;
  homeDir: string;
}): string {
  const { client, platform, projectDir, homeDir } = params;
  switch (client) {
    case 'claude-code':
      return path.join(projectDir, '.mcp.json');
    case 'codex':
      return path.join(homeDir, '.codex', 'config.toml');
    case 'cursor':
      return path.join(projectDir, '.cursor', 'mcp.json');
    case 'windsurf':
      return path.join(homeDir, '.codeium', 'windsurf', 'mcp_config.json');
    case 'claude-desktop':
      if (platform === 'win32') {
        return path.join(homeDir, 'AppData', 'Roaming', 'Claude', 'claude_desktop_config.json');
      }
      return path.join(
        homeDir,
        'Library',
        'Application Support',
        'Claude',
        'claude_desktop_config.json',
      );
    case 'vscode':
      return path.join(projectDir, '.vscode', 'mcp.json');
    case 'cline':
      return path.join(projectDir, '.cline', 'cline_mcp_settings.json');
    case 'zed':
      return path.join(projectDir, '.zed', 'settings.json');
    case 'opencode':
      return path.join(projectDir, 'opencode.json');
  }
}

function buildCloudHeaders(token: string, includeByok: boolean): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
  };
  if (includeByok) {
    headers['x-embeddings-api-key'] = 'your-embedding-api-key';
    headers['x-embeddings-base-url'] = 'https://api.siliconflow.cn/v1/embeddings';
    headers['x-embeddings-model'] = 'BAAI/bge-m3';
    headers['x-rerank-api-key'] = 'your-reranker-api-key';
    headers['x-rerank-base-url'] = 'https://api.siliconflow.cn/v1/rerank';
    headers['x-rerank-model'] = 'BAAI/bge-reranker-v2-m3';
  }
  return headers;
}

function escapeTomlString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function buildCodexTomlSection(params: {
  mode: McpDeploymentMode;
  platform: TargetPlatform;
  serverUrl: string;
  includeByok: boolean;
}): { serverKey: string; toml: string } {
  const { mode, platform, serverUrl, includeByok } = params;

  if (mode === 'local') {
    const stdio = buildLocalStdioCommand(platform);
    const argsLiteral = stdio.args.map((a) => `"${escapeTomlString(a)}"`).join(', ');
    const lines = [
      '[mcp_servers.ace]',
      `command = "${escapeTomlString(stdio.command)}"`,
      `args = [${argsLiteral}]`,
    ];
    return { serverKey: 'ace', toml: `${lines.join('\n')}\n` };
  }

  const lines = [
    '[mcp_servers.ace_cloud]',
    `url = "${escapeTomlString(serverUrl)}"`,
    'bearer_token_env_var = "ACE_API_TOKEN"',
  ];
  if (includeByok) {
    lines.push(
      'env_http_headers = { "x-embeddings-api-key" = "EMBEDDINGS_API_KEY", "x-rerank-api-key" = "RERANK_API_KEY" }',
    );
  }
  return { serverKey: 'ace_cloud', toml: `${lines.join('\n')}\n` };
}

/**
 * 为指定客户端与部署模式生成已验证的 MCP 配置
 */
export function generateClientMcpConfig(options: ClientConfigOptions): GeneratedClientConfig {
  const mode: McpDeploymentMode = options.mode ?? 'local';
  const platform: TargetPlatform =
    options.platform ?? (process.platform === 'win32' ? 'win32' : 'posix');
  const serverUrl = (options.serverUrl ?? DEFAULT_CLOUD_MCP_URL).trim();
  const token = (options.bearerToken ?? DEFAULT_TOKEN_PLACEHOLDER).trim();
  const includeByok = Boolean(options.includeByok);
  const projectDir = options.projectDir ?? process.cwd();
  const homeDir = options.homeDir ?? os.homedir();

  if (mode === 'cloud' && !/^https?:\/\/\S+$/i.test(serverUrl)) {
    throw new Error(`Invalid cloud MCP server URL: ${serverUrl}`);
  }

  const defaultConfigPath = resolveDefaultClientConfigPath({
    client: options.client,
    platform,
    projectDir,
    homeDir,
  });

  if (options.client === 'codex') {
    const { serverKey, toml } = buildCodexTomlSection({
      mode,
      platform,
      serverUrl,
      includeByok,
    });
    const cliCommand =
      mode === 'local'
        ? platform === 'win32'
          ? 'codex mcp add ace -- cmd /c ace mcp'
          : 'codex mcp add ace -- ace mcp'
        : `codex mcp add ace_cloud --url ${serverUrl} --bearer-token-env-var ACE_API_TOKEN`;

    return {
      client: 'codex',
      displayName: 'OpenAI Codex',
      mode,
      platform,
      format: 'toml',
      serverKey,
      defaultConfigPath,
      content: toml,
      cliCommand,
    };
  }

  const serverKey = mode === 'local' ? 'ace' : 'ace-cloud';
  const stdio = buildLocalStdioCommand(platform);
  const headers = buildCloudHeaders(token, includeByok);

  if (options.client === 'claude-code') {
    const serverEntry =
      mode === 'local'
        ? { command: stdio.command, args: stdio.args }
        : { type: 'http', url: serverUrl, headers };
    const cliCommand =
      mode === 'local'
        ? platform === 'win32'
          ? 'claude mcp add ace -- cmd /c ace mcp'
          : 'claude mcp add ace -- ace mcp'
        : `claude mcp add --transport http ace-cloud ${serverUrl} --header "Authorization: Bearer ${token}"`;

    return {
      client: 'claude-code',
      displayName: 'Claude Code',
      mode,
      platform,
      format: 'json',
      serverKey,
      defaultConfigPath,
      content: `${JSON.stringify({ mcpServers: { [serverKey]: serverEntry } }, null, 2)}\n`,
      cliCommand,
    };
  }

  if (options.client === 'windsurf') {
    // Windsurf Cascade 远程 HTTP MCP 使用 serverUrl 字段，本地 stdio 使用 command/args
    const serverEntry =
      mode === 'local' ? { command: stdio.command, args: stdio.args } : { serverUrl, headers };

    return {
      client: 'windsurf',
      displayName: 'Windsurf',
      mode,
      platform,
      format: 'json',
      serverKey,
      defaultConfigPath,
      content: `${JSON.stringify({ mcpServers: { [serverKey]: serverEntry } }, null, 2)}\n`,
    };
  }

  if (options.client === 'cursor') {
    const serverEntry =
      mode === 'local' ? { command: stdio.command, args: stdio.args } : { url: serverUrl, headers };

    return {
      client: 'cursor',
      displayName: 'Cursor',
      mode,
      platform,
      format: 'json',
      serverKey,
      defaultConfigPath,
      content: `${JSON.stringify({ mcpServers: { [serverKey]: serverEntry } }, null, 2)}\n`,
    };
  }

  if (options.client === 'vscode') {
    const serverEntry =
      mode === 'local'
        ? { type: 'stdio', command: stdio.command, args: stdio.args }
        : { type: 'http', url: serverUrl, headers };

    return {
      client: 'vscode',
      displayName: 'VS Code / Copilot',
      mode,
      platform,
      format: 'json',
      serverKey,
      defaultConfigPath,
      content: `${JSON.stringify({ servers: { [serverKey]: serverEntry } }, null, 2)}\n`,
    };
  }

  if (options.client === 'cline') {
    const serverEntry =
      mode === 'local'
        ? { command: stdio.command, args: stdio.args, disabled: false }
        : { url: serverUrl, headers, disabled: false };

    return {
      client: 'cline',
      displayName: 'Cline',
      mode,
      platform,
      format: 'json',
      serverKey,
      defaultConfigPath,
      content: `${JSON.stringify({ mcpServers: { [serverKey]: serverEntry } }, null, 2)}\n`,
    };
  }

  if (options.client === 'zed') {
    const serverEntry =
      mode === 'local'
        ? { source: 'custom', command: stdio.command, args: stdio.args }
        : { source: 'custom', url: serverUrl, headers };

    return {
      client: 'zed',
      displayName: 'Zed',
      mode,
      platform,
      format: 'json',
      serverKey,
      defaultConfigPath,
      content: `${JSON.stringify({ context_servers: { [serverKey]: serverEntry } }, null, 2)}\n`,
    };
  }

  if (options.client === 'opencode') {
    const serverEntry =
      mode === 'local'
        ? { type: 'local', command: [stdio.command, ...stdio.args], enabled: true }
        : { type: 'remote', url: serverUrl, headers, enabled: true };

    return {
      client: 'opencode',
      displayName: 'OpenCode',
      mode,
      platform,
      format: 'json',
      serverKey,
      defaultConfigPath,
      content: `${JSON.stringify({ mcp: { [serverKey]: serverEntry } }, null, 2)}\n`,
    };
  }

  // claude-desktop
  const desktopEntry =
    mode === 'local' ? { command: stdio.command, args: stdio.args } : { url: serverUrl, headers };

  return {
    client: 'claude-desktop',
    displayName: 'Claude Desktop',
    mode,
    platform,
    format: 'json',
    serverKey,
    defaultConfigPath,
    content: `${JSON.stringify({ mcpServers: { [serverKey]: desktopEntry } }, null, 2)}\n`,
  };
}

function parseTomlScalarOrCollection(rawValue: string, lineNo: number): unknown {
  const val = rawValue.trim();
  if (!val) {
    throw new Error(`TOML empty value at line ${lineNo}`);
  }

  // 字符串 "..."
  if (val.startsWith('"')) {
    if (!val.endsWith('"') || val.length < 2) {
      throw new Error(`TOML unterminated string at line ${lineNo}`);
    }
    return JSON.parse(val);
  }

  // 字符串数组 ["a", "b"]
  if (val.startsWith('[')) {
    if (!val.endsWith(']')) {
      throw new Error(`TOML unterminated array at line ${lineNo}`);
    }
    const parsed = JSON.parse(val);
    if (!Array.isArray(parsed)) {
      throw new Error(`TOML invalid array at line ${lineNo}`);
    }
    return parsed;
  }

  // 内联表 { "k" = "v", k2 = "v2" }
  if (val.startsWith('{')) {
    if (!val.endsWith('}')) {
      throw new Error(`TOML unterminated inline table at line ${lineNo}`);
    }
    const inner = val.slice(1, -1).trim();
    const out: Record<string, unknown> = {};
    if (!inner) return out;

    const pairs = inner.split(',');
    for (const pair of pairs) {
      const eqIdx = pair.indexOf('=');
      if (eqIdx <= 0) {
        throw new Error(`TOML invalid inline table entry "${pair.trim()}" at line ${lineNo}`);
      }
      const rawKey = pair.slice(0, eqIdx).trim();
      const key =
        rawKey.startsWith('"') && rawKey.endsWith('"') ? (JSON.parse(rawKey) as string) : rawKey;
      const itemVal = parseTomlScalarOrCollection(pair.slice(eqIdx + 1), lineNo);
      out[key] = itemVal;
    }
    return out;
  }

  if (val === 'true') return true;
  if (val === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(val)) return Number(val);

  throw new Error(`Unsupported TOML value "${val}" at line ${lineNo}`);
}

/**
 * 零依赖轻量 TOML `[mcp_servers.<name>]` 解析校验器（供合并前校验与文档代码块单测使用）
 */
export function parseMinimalTomlMcpServers(
  tomlText: string,
): Record<string, Record<string, unknown>> {
  const servers: Record<string, Record<string, unknown>> = {};
  let currentServer: string | null = null;
  let currentOtherSection = false;

  const lines = tomlText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const rawLine = lines[i];
    // 去除不在双引号内的行尾注释
    let inQuotes = false;
    let escaped = false;
    let stripped = '';
    for (const ch of rawLine) {
      if (escaped) {
        stripped += ch;
        escaped = false;
        continue;
      }
      if (ch === '\\' && inQuotes) {
        stripped += ch;
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inQuotes = !inQuotes;
        stripped += ch;
        continue;
      }
      if (ch === '#' && !inQuotes) {
        break;
      }
      stripped += ch;
    }

    if (inQuotes) {
      throw new Error(`TOML unbalanced quotes at line ${lineNo}`);
    }

    const trimmed = stripped.trim();
    if (!trimmed) continue;

    if (trimmed.startsWith('[')) {
      if (!trimmed.endsWith(']')) {
        throw new Error(`TOML malformed section header at line ${lineNo}`);
      }
      const sectionName = trimmed.slice(1, -1).trim();
      if (sectionName.startsWith('mcp_servers.')) {
        const serverName = sectionName.slice('mcp_servers.'.length).trim();
        if (!serverName) {
          throw new Error(`TOML empty mcp_servers key at line ${lineNo}`);
        }
        currentServer = serverName;
        currentOtherSection = false;
        servers[currentServer] = servers[currentServer] ?? {};
      } else {
        currentServer = null;
        currentOtherSection = true;
      }
      continue;
    }

    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) {
      throw new Error(`TOML expected key = value at line ${lineNo}`);
    }

    const rawKey = trimmed.slice(0, eqIdx).trim();
    const key =
      rawKey.startsWith('"') && rawKey.endsWith('"') ? (JSON.parse(rawKey) as string) : rawKey;
    const value = parseTomlScalarOrCollection(trimmed.slice(eqIdx + 1), lineNo);

    if (currentServer) {
      servers[currentServer][key] = value;
    } else if (!currentOtherSection) {
      // 顶层键值（如 model = "..."），仅做语法校验
    }
  }

  return servers;
}

function mergeTomlSection(existingToml: string, serverKey: string, newSection: string): string {
  const targetHeader = `[mcp_servers.${serverKey}]`;
  const lines = existingToml.split(/\r?\n/);
  const keptLines: string[] = [];
  let skippingTargetSection = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      if (trimmed === targetHeader) {
        skippingTargetSection = true;
        continue;
      }
      skippingTargetSection = false;
    }
    if (!skippingTargetSection) {
      keptLines.push(line);
    }
  }

  const base = keptLines.join('\n').trimEnd();
  return base ? `${base}\n\n${newSection.trim()}\n` : `${newSection.trim()}\n`;
}

/**
 * 将生成的客户端 MCP 配置无损合并写入目标文件（保留已有的其他 MCP Server）
 */
export function mergeClientMcpConfigFile(
  targetPath: string,
  generated: GeneratedClientConfig,
): { targetPath: string; format: 'json' | 'toml'; mergedContent: string } {
  const resolvedPath = path.resolve(targetPath);
  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });

  if (generated.format === 'toml') {
    const existing = fs.existsSync(resolvedPath) ? fs.readFileSync(resolvedPath, 'utf-8') : '';
    const mergedContent = mergeTomlSection(existing, generated.serverKey, generated.content);
    parseMinimalTomlMcpServers(mergedContent);
    fs.writeFileSync(resolvedPath, mergedContent, 'utf-8');
    return { targetPath: resolvedPath, format: 'toml', mergedContent };
  }

  let rootObj: Record<string, unknown> = {};
  if (fs.existsSync(resolvedPath)) {
    const raw = fs.readFileSync(resolvedPath, 'utf-8').trim();
    if (raw) {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`Existing JSON config at ${resolvedPath} must be a JSON object`);
      }
      rootObj = parsed as Record<string, unknown>;
    }
  }

  const generatedObj = JSON.parse(generated.content) as Record<string, Record<string, unknown>>;
  const containerKey = Object.keys(generatedObj)[0] ?? 'mcpServers';
  const generatedServers = generatedObj[containerKey] ?? {};

  const existingContainer = rootObj[containerKey];
  const existingServers =
    existingContainer && typeof existingContainer === 'object' && !Array.isArray(existingContainer)
      ? (existingContainer as Record<string, unknown>)
      : {};

  rootObj[containerKey] = {
    ...existingServers,
    ...generatedServers,
  };

  const mergedContent = `${JSON.stringify(rootObj, null, 2)}\n`;
  fs.writeFileSync(resolvedPath, mergedContent, 'utf-8');
  return { targetPath: resolvedPath, format: 'json', mergedContent };
}
