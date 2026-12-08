import type { IncomingMessage, ServerResponse } from 'node:http';
import '../src/config.js';
import { ZodError } from 'zod';
import {
  detectByokRequest,
  QuotaExceededError,
  resolveBearerIdentityAsync,
} from '../src/account/quotaGuard.js';
import { runWithAccountContext } from '../src/account/requestContext.js';
import { getAccountStore } from '../src/account/storage.js';
import { applyRequestOverrides } from '../src/cloud/overrides.js';
import { type RequestConfigOverrides, runWithRequestConfig } from '../src/cloud/requestConfig.js';
import {
  dispatchMcpToolCall,
  isKnownMcpTool,
  MCP_TOOLS,
  type McpToolCallResult,
} from '../src/mcp/toolRegistry.js';
import { writeSecurityAuditEvent } from '../src/security/auditLog.js';
import { applyApiSecurityHeaders } from '../src/security/httpSecurity.js';
import { checkRateLimit } from '../src/security/rateLimit.js';
import { parseBoundedJsonBody, RequestBodyError } from '../src/security/requestBody.js';
import { logger } from '../src/utils/logger.js';

interface JsonRpcRequest {
  jsonrpc: string;
  id: string | number;
  method: string;
  params?: {
    name?: string;
    arguments?: Record<string, unknown>;
  };
}

/**
 * Vercel Serverless Function Handler for MCP Protocol
 */
export default async function handler(
  req: IncomingMessage & { body?: unknown },
  res: ServerResponse,
): Promise<void> {
  if (
    !applyApiSecurityHeaders(req, res, {
      methods: 'GET, POST, OPTIONS',
      headers:
        'Content-Type, Authorization, apikey, X-Session-Id, x-embeddings-api-key, x-embeddings-base-url, x-embeddings-model, x-embeddings-dimensions, x-rerank-api-key, x-rerank-base-url, x-rerank-model, x-supabase-url, x-supabase-key, x-supabase-service-role-key',
    })
  )
    return;

  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }

  if (req.method !== 'GET' && req.method !== 'POST') {
    res.statusCode = 405;
    res.setHeader('Allow', 'GET, POST, OPTIONS');
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: 'METHOD_NOT_ALLOWED' }));
    return;
  }

  // GET discovery metadata is public; all JSON-RPC operations require identity.
  const auth =
    req.method === 'POST'
      ? await resolveBearerIdentityAsync(req.headers.authorization, getAccountStore())
      : null;
  if (req.method === 'POST' && !auth) {
    await writeSecurityAuditEvent({
      surface: 'mcp_api',
      action: 'authentication',
      outcome: 'denied',
      reason: 'missing_or_invalid_credential',
    });
    res.statusCode = 401;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    res.end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32001, message: 'Unauthorized: valid Bearer token required' },
      }),
    );
    return;
  }

  if (req.method === 'POST' && auth) {
    await writeSecurityAuditEvent({
      surface: 'mcp_api',
      action: 'authentication',
      outcome: 'success',
      reason: 'authentication_succeeded',
      actorId: auth.userId,
    });
    const rate = await checkRateLimit(auth.userId, 'mcp');
    if (!rate.allowed) {
      await writeSecurityAuditEvent({
        surface: 'mcp_api',
        action: 'rate_limit',
        outcome: rate.unavailable ? 'unavailable' : 'throttled',
        reason: rate.unavailable ? 'rate_limiter_unavailable' : 'rate_limit_exceeded',
        actorId: auth.userId,
      });
      res.statusCode = rate.unavailable ? 503 : 429;
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'no-store');
      if (!rate.unavailable) res.setHeader('Retry-After', String(rate.retryAfterSeconds));
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: {
            code: rate.unavailable ? -32003 : -32005,
            message: rate.unavailable ? 'Rate limiting service unavailable' : 'Rate limit exceeded',
            ...(rate.unavailable ? {} : { data: { retryAfterSeconds: rate.retryAfterSeconds } }),
          },
        }),
      );
      return;
    }
  }

  // GET: Server Information & Discovery
  if (req.method === 'GET') {
    res.setHeader('Content-Type', 'application/json');
    res.statusCode = 200;
    res.end(
      JSON.stringify({
        name: 'ace-recall',
        version: '0.2.0',
        protocol: 'mcp-streamable-http',
        transport: 'serverless-http',
        tools: MCP_TOOLS.map((t) => t.name),
        status: 'ready',
      }),
    );
    return;
  }

  // POST: JSON-RPC 2.0 Handler
  if (req.method === 'POST') {
    let rpc: JsonRpcRequest;
    try {
      rpc = (await parseBoundedJsonBody(req)) as unknown as JsonRpcRequest;
    } catch (error) {
      const bodyError =
        error instanceof RequestBodyError ? error : new RequestBodyError('INVALID_BODY');
      res.statusCode = bodyError.statusCode;
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'no-store');
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: {
            code: bodyError.code === 'PAYLOAD_TOO_LARGE' ? -32013 : -32700,
            message:
              bodyError.code === 'PAYLOAD_TOO_LARGE'
                ? 'Request body exceeds the 1 MiB limit'
                : 'Parse error',
          },
        }),
      );
      return;
    }

    if (
      rpc.jsonrpc !== '2.0' ||
      typeof rpc.method !== 'string' ||
      (rpc.id !== undefined && typeof rpc.id !== 'string' && typeof rpc.id !== 'number') ||
      (rpc.params !== undefined &&
        (!rpc.params || typeof rpc.params !== 'object' || Array.isArray(rpc.params)))
    ) {
      res.statusCode = 400;
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'no-store');
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request' },
        }),
      );
      return;
    }

    const { id, method, params } = rpc;

    try {
      // 1. tools/list
      if (method === 'tools/list') {
        res.setHeader('Content-Type', 'application/json');
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            result: { tools: MCP_TOOLS },
          }),
        );
        return;
      }

      // 2. tools/call
      if (method === 'tools/call') {
        const toolName = params?.name;
        const toolArgs = params?.arguments ?? {};

        // Provider credentials are isolated to this invocation.
        let requestOverrides: RequestConfigOverrides;
        try {
          requestOverrides = await applyRequestOverrides(req.headers, toolArgs);
        } catch {
          await writeSecurityAuditEvent({
            surface: 'mcp_api',
            action: 'request_validation',
            outcome: 'denied',
            reason: 'invalid_provider_url',
            actorId: auth?.userId,
          });
          res.statusCode = 400;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: 'INVALID_PROVIDER_CONFIGURATION' }));
          return;
        }
        if (!isKnownMcpTool(toolName)) {
          res.statusCode = 404;
          res.setHeader('Content-Type', 'application/json');
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id,
              error: { code: -32601, message: `Tool '${toolName}' not found` },
            }),
          );
          return;
        }

        let toolResult: McpToolCallResult = { content: [] };
        const isByok = detectByokRequest(req.headers, toolArgs);
        try {
          await runWithRequestConfig(requestOverrides, async () => {
            await runWithAccountContext(
              {
                accountId: auth?.userId ?? 'anonymous',
                tokenId: auth?.tokenId,
                role: auth?.account?.role ?? 'user',
                isByok,
                isBootstrap: auth?.isBootstrap ?? true,
              },
              async () => {
                toolResult = await dispatchMcpToolCall(toolName, toolArgs);
              },
            );
          });
        } catch (err) {
          if (err instanceof QuotaExceededError) {
            res.statusCode = err.statusCode;
            res.setHeader('Content-Type', 'application/json');
            res.setHeader('Cache-Control', 'no-store');
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id,
                error: {
                  code: -32004,
                  message: err.message,
                  data: { error: err.code, ...(err.details ?? {}) },
                },
              }),
            );
            return;
          }
          if (err instanceof ZodError) {
            res.statusCode = 400;
            res.setHeader('Content-Type', 'application/json');
            res.setHeader('Cache-Control', 'no-store');
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id,
                error: { code: -32602, message: 'Invalid tool arguments' },
              }),
            );
            return;
          }
          throw err;
        }
        res.setHeader('Content-Type', 'application/json');
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            result: toolResult,
          }),
        );
        return;
      }

      // Method not handled
      res.setHeader('Content-Type', 'application/json');
      res.statusCode = 404;
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method '${method}' not found` },
        }),
      );
    } catch (err) {
      await writeSecurityAuditEvent({
        surface: 'mcp_api',
        action: 'request_validation',
        outcome: 'failure',
        reason: 'internal_error',
        actorId: auth?.userId,
      });
      const error = err as Error;
      logger.error({ error: error.message, stack: error.stack }, 'MCP serverless invocation error');
      res.setHeader('Content-Type', 'application/json');
      res.statusCode = 500;
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          error: { code: -32603, message: 'Internal server error' },
        }),
      );
    }
  }
}
