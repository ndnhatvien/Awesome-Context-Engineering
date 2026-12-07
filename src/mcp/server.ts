/**
 * ACE MCP Server (stdio)
 *
 * 提供代码库检索能力的 Model Context Protocol 服务器
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { logger } from '../utils/logger.js';
import { executeWithProgressHeartbeat } from './progressHeartbeat.js';
import { dispatchMcpToolCall, MCP_TOOLS } from './toolRegistry.js';

const SERVER_NAME = 'ace';

/**
 * 启动 MCP 服务器
 */
export async function startMcpServer(): Promise<void> {
  logger.info({ name: SERVER_NAME }, 'Starting MCP server');

  const server = new Server(
    {
      name: SERVER_NAME,
      version: '1.0.0',
    },
    {
      capabilities: {
        tools: {},
      },
    },
  );

  // 注册工具列表处理器（统一使用精简注册表）
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    logger.debug('Received list_tools request');
    return { tools: [...MCP_TOOLS] };
  });

  // 注册工具调用处理器
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const { name, arguments: args } = request.params;
    logger.info({ tool: name }, 'Received call_tool request');

    try {
      return await executeWithProgressHeartbeat(
        extra,
        async (onProgress) => dispatchMcpToolCall(name, args, { onProgress }),
        { toolName: name },
      );
    } catch (err) {
      const error = err as { message?: string; stack?: string };
      logger.error({ error: error.message, stack: error.stack, tool: name }, 'Tool call failed');
      return {
        content: [
          {
            type: 'text',
            text: `Error: ${error.message}`,
          },
        ],
        isError: true,
      };
    }
  });

  // 启动 stdio 传输
  const transport = new StdioServerTransport();
  logger.info('MCP server started, awaiting connections...');
  await server.connect(transport);
}
