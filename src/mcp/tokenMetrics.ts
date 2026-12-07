/**
 * MCP Token 成本度量模块
 *
 * 用于测量 tools/list 工具声明的上下文开销，以及每次工具调用返回的
 * 文本内容与结构化内容 (structuredContent) 的 Token 占用。
 */

import { SavingsLedger } from '../ledger/SavingsLedger.js';

/** 优化前 stdio 端 6 个工具声明的基线测量值（用于回归对比） */
export const LEGACY_STDIO_TOOLS_BASELINE = Object.freeze({
  toolCount: 6,
  chars: 9384,
  tokens: 2470,
});

/** 优化前 HTTP 端 6 个工具声明的基线测量值 */
export const LEGACY_HTTP_TOOLS_BASELINE = Object.freeze({
  toolCount: 6,
  chars: 8284,
  tokens: 2180,
});

export interface McpToolDefinitionLike {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

export interface ToolTokenBreakdown {
  name: string;
  chars: number;
  tokens: number;
}

export interface ToolsListTokenReport {
  toolCount: number;
  totalChars: number;
  totalTokens: number;
  savedCharsVsBaseline: number;
  savedTokensVsBaseline: number;
  reductionPctVsBaseline: number;
  perTool: ToolTokenBreakdown[];
}

export interface ToolResponseTokenMetrics {
  textChars: number;
  textTokens: number;
  structuredChars: number;
  structuredTokens: number;
  totalChars: number;
  totalResponseTokens: number;
}

/**
 * 测量 MCP tools/list 返回载荷的字符数与估算 Token 数
 */
export function measureToolsListTokens(
  tools: readonly McpToolDefinitionLike[],
): ToolsListTokenReport {
  const payloadJson = JSON.stringify({ tools });
  const totalChars = payloadJson.length;
  const totalTokens = SavingsLedger.estimateTokens(payloadJson);

  const perTool: ToolTokenBreakdown[] = tools.map((tool) => {
    const serialized = JSON.stringify(tool);
    return {
      name: tool.name,
      chars: serialized.length,
      tokens: SavingsLedger.estimateTokens(serialized),
    };
  });

  const savedCharsVsBaseline = Math.max(0, LEGACY_STDIO_TOOLS_BASELINE.chars - totalChars);
  const savedTokensVsBaseline = Math.max(0, LEGACY_STDIO_TOOLS_BASELINE.tokens - totalTokens);
  const reductionPctVsBaseline =
    LEGACY_STDIO_TOOLS_BASELINE.tokens > 0
      ? Math.round((savedTokensVsBaseline / LEGACY_STDIO_TOOLS_BASELINE.tokens) * 1000) / 10
      : 0;

  return {
    toolCount: tools.length,
    totalChars,
    totalTokens,
    savedCharsVsBaseline,
    savedTokensVsBaseline,
    reductionPctVsBaseline,
    perTool,
  };
}

/**
 * 测量单次 MCP CallToolResult 响应（文本 + structuredContent）的 Token 开销
 */
export function measureToolResponseTokens(response: {
  content?: ReadonlyArray<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
}): ToolResponseTokenMetrics {
  const combinedText = (response.content ?? [])
    .map((item) => item.text ?? '')
    .filter(Boolean)
    .join('\n');

  const textChars = combinedText.length;
  const textTokens = textChars > 0 ? SavingsLedger.estimateTokens(combinedText) : 0;

  const structuredJson = response.structuredContent
    ? JSON.stringify(response.structuredContent)
    : '';
  const structuredChars = structuredJson.length;
  const structuredTokens = structuredChars > 0 ? SavingsLedger.estimateTokens(structuredJson) : 0;

  return {
    textChars,
    textTokens,
    structuredChars,
    structuredTokens,
    totalChars: textChars + structuredChars,
    totalResponseTokens: textTokens + structuredTokens,
  };
}
