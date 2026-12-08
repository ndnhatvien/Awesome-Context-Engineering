/**
 * ACE (Awesome Context Engineering) MCP HTTP Server
 *
 * Cung cấp MCP server qua HTTP/SSE thay vì stdio
 */

import fs from 'node:fs';
import path from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import express, { type Express, type Request, type Response } from 'express';
import session from 'express-session';
import passport from 'passport';
import { Strategy as GoogleStrategy } from 'passport-google-oauth20';
import { handleAdminHttpRequest, handleAuthHttpRequest } from '../account/httpHandlers.js';
import {
  generateSessionToken,
  getAdminAuthConfig,
  verifyAdminPassword,
  verifySessionToken,
} from '../auth/adminAuth.js';
import {
  getDashboardEnvSnapshot,
  getGoogleOAuthConfig,
  getHomeDir,
  getSessionSecret,
  getWorkspacePath,
  updateRuntimeEnv,
} from '../config.js';
import { createUser, getUserByEmail, initUsersDb, regenerateUserToken } from '../db/users.js';
import { logger } from '../utils/logger.js';
import { AVAILABLE_AGENT_TOOLS, createAgentRoutes } from './agentRoutes.js';
import { createContextSyncRoutes } from './contextSyncRoutes.js';
import { ADMIN_HTML_TEMPLATE, LOGIN_HTML_TEMPLATE } from './dashboardTemplates.js';
import { executeWithProgressHeartbeat } from './progressHeartbeat.js';
import { sessionManager } from './sessionManager.js';
import { authenticateMCP, getAuthUser, requireAuth, requireHeaderAuth } from './sseAuth.js';
import { dispatchMcpToolCall, isKnownMcpTool, MCP_TOOLS } from './toolRegistry.js';
import { handleCodebaseRetrieval } from './tools/index.js';

const SERVER_NAME = 'ace-recall';

/**
 * Tạo và cấu hình MCP server instance
 */
function createMcpServer(): Server {
  const server = new Server(
    {
      name: SERVER_NAME,
      version: '0.2.0',
    },
    {
      capabilities: {
        tools: {},
      },
    },
  );

  // Đăng ký tools list handler
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    logger.debug('HTTP: Nhận list_tools request');
    return { tools: [...MCP_TOOLS] };
  });

  // Đăng ký tool call handler
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const { name, arguments: args } = request.params;
    logger.info({ tool: name }, 'HTTP: Nhận call_tool request');

    try {
      return await executeWithProgressHeartbeat(
        extra,
        async (onProgress) => dispatchMcpToolCall(name, args, { onProgress }),
        { toolName: name },
      );
    } catch (err) {
      const error = err as { message?: string; stack?: string };
      logger.error({ error: error.message, stack: error.stack, tool: name }, 'Tool call thất bại');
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

  return server;
}

function getPreferredHomeEnvFilePath() {
  const home = getHomeDir();
  return path.join(home, '.ace', '.env');
}

function getDefaultEnvFilePath() {
  return path.join(process.cwd(), '.env');
}

function getActiveEnvFilePath(): string {
  const preferredHomeEnvPath = getPreferredHomeEnvFilePath();
  const fallbackEnvPath = getDefaultEnvFilePath();
  const localEnvPath = path.join(process.cwd(), '.env');

  // Find the first existing candidate
  if (fs.existsSync(localEnvPath)) return localEnvPath;
  if (fs.existsSync(preferredHomeEnvPath)) return preferredHomeEnvPath;
  if (fs.existsSync(fallbackEnvPath)) return fallbackEnvPath;

  // Default to write path
  const preferredDir = path.dirname(preferredHomeEnvPath);
  try {
    fs.mkdirSync(preferredDir, { recursive: true });
    return preferredHomeEnvPath;
  } catch {
    return fallbackEnvPath;
  }
}

function updateEnvFile(updates: Record<string, string>): void {
  const filePath = getActiveEnvFilePath();
  let content = '';
  if (fs.existsSync(filePath)) {
    content = fs.readFileSync(filePath, 'utf-8');
  }

  const lines = content.split('\n');
  const keysToUpdate = new Set(Object.keys(updates));

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line && !line.startsWith('#')) {
      const parts = line.split('=');
      const key = parts[0].trim();
      if (keysToUpdate.has(key)) {
        lines[i] = `${key}=${updates[key]}`;
        keysToUpdate.delete(key);
      }
    }
  }

  // Append new keys
  for (const key of keysToUpdate) {
    lines.push(`${key}=${updates[key]}`);
  }

  fs.writeFileSync(filePath, lines.join('\n'), 'utf-8');
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function _getSessionCookie(cookieHeader?: string): string | undefined {
  if (!cookieHeader) return undefined;
  const match = cookieHeader.match(/(?:^|; )ace_session=([^;]*)/);
  return match ? decodeURIComponent(match[1]) : undefined;
}

function maskApiKey(key: string): string {
  if (!key) return '';
  if (key.length <= 8) return '********';
  return key.slice(0, 5) + '*'.repeat(12) + key.slice(-4);
}

function maskApiKeys(keys: string): string {
  if (!keys) return '';
  return keys
    .split(',')
    .map((key) => maskApiKey(key.trim()))
    .join(', ');
}

function isAdminSessionRequest(req: Request): boolean {
  const config = getAdminAuthConfig();
  const sessionToken = (req as Request & { cookies?: Record<string, string> }).cookies?.ace_session;
  return Boolean(
    sessionToken && config.password && verifySessionToken(sessionToken, config.password),
  );
}

/**
 * Tạo và cấu hình HTTP server app
 */
export function createHttpServerApp(_host = '127.0.0.1'): Express {
  const app = express();
  const server = createMcpServer();

  // Body parser cho POST requests (moved to top of middleware chain)
  app.use(express.urlencoded({ extended: true }));
  app.use(express.json());

  // Setup session
  app.use(
    session({
      secret: getSessionSecret(),
      resave: false,
      saveUninitialized: false,
      cookie: { maxAge: 24 * 60 * 60 * 1000 },
    }),
  );

  app.use(passport.initialize());
  app.use(passport.session());

  passport.serializeUser((user: Express.User, done) => {
    done(null, (user as { id: string }).id);
  });

  passport.deserializeUser((id: string, done) => {
    try {
      const db = initUsersDb();
      const user = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
      db.close();
      done(null, user || null);
    } catch (err) {
      done(err, null);
    }
  });

  const googleOAuth = getGoogleOAuthConfig();
  if (googleOAuth) {
    passport.use(
      new GoogleStrategy(
        {
          clientID: googleOAuth.clientId,
          clientSecret: googleOAuth.clientSecret,
          callbackURL: '/auth/google/callback',
        },
        (_accessToken, _refreshToken, profile, done) => {
          try {
            const email = profile.emails?.[0]?.value;
            if (!email) {
              return done(new Error('No email found from Google'), undefined);
            }
            const db = initUsersDb();
            let user = getUserByEmail(db, email);
            if (!user) {
              user = createUser(db, email, profile.id);
            }
            db.close();
            return done(null, user);
          } catch (err) {
            return done(err, undefined);
          }
        },
      ),
    );
  }

  // Auth Routes
  app.get('/auth/google', (req, res, next) => {
    if (getGoogleOAuthConfig()) {
      passport.authenticate('google', { scope: ['profile', 'email'] })(req, res, next);
    } else {
      res
        .status(503)
        .send('Google OAuth is not configured. Missing GOOGLE_CLIENT_ID or GOOGLE_CLIENT_SECRET.');
    }
  });

  app.get(
    '/auth/google/callback',
    (req, res, next) => {
      if (getGoogleOAuthConfig()) {
        passport.authenticate('google', { failureRedirect: '/?error=1' })(req, res, next);
      } else {
        res.redirect('/?error=1');
      }
    },
    (_req, res) => {
      res.redirect('/');
    },
  );

  app.post('/auth/logout', (req, res, next) => {
    req.logout((err) => {
      if (err) return next(err);
      res.redirect('/');
    });
  });

  app.post('/auth/token/regenerate', (req, res) => {
    if (!req.isAuthenticated || !req.isAuthenticated()) {
      return res.status(401).send('Unauthorized');
    }
    const user = req.user as { id: string };
    try {
      const db = initUsersDb();
      regenerateUserToken(db, user.id);
      db.close();
      res.redirect('/?success=true');
    } catch (err) {
      logger.error({ error: (err as Error).message }, 'Error regenerating token');
      res.redirect('/?error=1');
    }
  });

  // Custom Cookie Parser Middleware (must run before authenticateMCP for session checks)
  app.use((req: Request, _res: Response, next) => {
    (req as Request & { cookies?: Record<string, string> }).cookies = {};
    const cookieHeader = req.headers.cookie;
    if (cookieHeader) {
      for (const cookie of cookieHeader.split(';')) {
        const parts = cookie.split('=');
        if (parts.length >= 2) {
          const name = parts[0].trim();
          const value = parts.slice(1).join('=').trim();
          (req as Request & { cookies: Record<string, string> }).cookies[name] =
            decodeURIComponent(value);
        }
      }
    }
    next();
  });

  // Mount unified multi-account Auth (Email + Linux.do + CDK) and Admin Quota APIs
  app.use('/api/auth', (req: Request, res: Response) => {
    void handleAuthHttpRequest(req, res);
  });
  app.use('/api/admin', (req: Request, res: Response) => {
    void handleAdminHttpRequest(req, res);
  });

  // Apply MCP/Agent/Token authentication middleware (skip public/dashboard endpoints)
  app.use(authenticateMCP);

  // Public health and compatibility endpoints
  app.get('/health', (_req: Request, res: Response) => {
    res.json({ status: 'ok', service: 'ace-mcp-http' });
  });

  app.get('/get-models', (_req: Request, res: Response) => {
    res.json({ status: 'ok', service: 'ace-mcp-http', version: '1.0.0' });
  });

  app.post('/get-models', (_req: Request, res: Response) => {
    res.json({ status: 'ok', service: 'ace-mcp-http', version: '1.0.0' });
  });

  app.get('/augment/get-models', (_req: Request, res: Response) => {
    res.json({ status: 'ok', service: 'ace-mcp-http', version: '1.0.0' });
  });

  app.post('/augment/get-models', (_req: Request, res: Response) => {
    res.json({ status: 'ok', service: 'ace-mcp-http', version: '1.0.0' });
  });

  // Mount Context, File & Blob Sync Routes (Group B endpoints)
  app.use(createContextSyncRoutes());

  // Direct Agent Codebase Retrieval endpoint for Augment Code and Agent Clients
  app.all(
    ['/agents/codebase-retrieval', '/agents/codebase-retrieval/'],
    async (req: Request, res: Response) => {
      const payload = (req.method === 'GET' ? req.query : req.body) || {};

      const query =
        (payload.information_request as string) ||
        (payload.query as string) ||
        (payload.q as string) ||
        (typeof payload.message === 'string' ? payload.message : '');

      if (!query) {
        return res.status(400).json({
          error: 'Bad Request',
          message: 'Missing required field: information_request or query',
        });
      }

      const repoPath =
        (payload.repo_path as string) ||
        (payload.project_id as string) ||
        (payload.workspace_root as string) ||
        (payload.workspacePath as string) ||
        process.cwd();

      try {
        const technicalTerms = Array.isArray(payload.technical_terms)
          ? (payload.technical_terms as string[])
          : undefined;

        const result = await handleCodebaseRetrieval({
          repo_path: repoPath,
          information_request: query,
          technical_terms: technicalTerms,
          cost_aware_ranking: Boolean(payload.cost_aware_ranking ?? true),
          response_mode:
            (payload.response_mode as 'overview' | 'raw' | 'skeleton' | undefined) || 'overview',
          raw_top_n: payload.raw_top_n ? Number(payload.raw_top_n) : undefined,
          include_globs: Array.isArray(payload.include_globs) ? payload.include_globs : undefined,
          exclude_globs: Array.isArray(payload.exclude_globs) ? payload.exclude_globs : undefined,
        });

        const text = result.content?.[0]?.text || '';
        return res.status(result.isError ? 500 : 200).json({
          status: result.isError ? 'error' : 'ok',
          formatted_retrieval: text,
          formattedRetrieval: text,
          result: text,
          content: result.content,
          isError: result.isError,
        });
      } catch (err) {
        const error = err as { message?: string };
        logger.error({ error: error.message }, 'Agent codebase-retrieval failed');
        return res.status(500).json({
          status: 'error',
          error: error.message,
        });
      }
    },
  );

  // Direct Raw Codebase Retrieval endpoint
  app.all(
    ['/agents/codebase-retrieval-raw', '/agents/codebase-retrieval-raw/'],
    async (req: Request, res: Response) => {
      const payload = (req.method === 'GET' ? req.query : req.body) || {};

      const query =
        (payload.information_request as string) ||
        (payload.query as string) ||
        (payload.q as string) ||
        (typeof payload.message === 'string' ? payload.message : '');

      if (!query) {
        return res.status(400).json({
          error: 'Bad Request',
          message: 'Missing required field: information_request or query',
        });
      }

      const repoPath =
        (payload.repo_path as string) ||
        (payload.project_id as string) ||
        (payload.workspace_root as string) ||
        (payload.workspacePath as string) ||
        process.cwd();

      try {
        const technicalTerms = Array.isArray(payload.technical_terms)
          ? (payload.technical_terms as string[])
          : undefined;

        const result = await handleCodebaseRetrieval({
          repo_path: repoPath,
          information_request: query,
          technical_terms: technicalTerms,
          cost_aware_ranking: Boolean(payload.cost_aware_ranking ?? true),
          response_mode: 'raw',
          raw_top_n: payload.raw_top_n ? Number(payload.raw_top_n) : undefined,
          include_globs: Array.isArray(payload.include_globs) ? payload.include_globs : undefined,
          exclude_globs: Array.isArray(payload.exclude_globs) ? payload.exclude_globs : undefined,
        });

        const text = result.content?.[0]?.text || '';
        return res.status(result.isError ? 500 : 200).json({
          status: result.isError ? 'error' : 'ok',
          response_mode: 'raw',
          formatted_retrieval: text,
          formattedRetrieval: text,
          result: text,
          content: result.content,
          isError: result.isError,
        });
      } catch (err) {
        const error = err as { message?: string };
        logger.error({ error: error.message }, 'Agent codebase-retrieval-raw failed');
        return res.status(500).json({
          status: 'error',
          error: error.message,
        });
      }
    },
  );

  // Direct List Remote Tools endpoint
  app.all(
    ['/agents/list-remote-tools', '/agents/list-remote-tools/'],
    (_req: Request, res: Response) => {
      res.json({
        status: 'ok',
        service: 'ace-mcp-http',
        version: '1.0.0',
        tools: AVAILABLE_AGENT_TOOLS,
        total: AVAILABLE_AGENT_TOOLS.length,
      });
    },
  );

  // Folder browser API
  app.get('/admin/browse', (req: Request, res: Response) => {
    if (!isAdminSessionRequest(req)) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    let currentPath = (req.query.path as string) || process.cwd();
    try {
      currentPath = path.resolve(currentPath);
      if (!fs.existsSync(currentPath)) {
        currentPath = process.cwd();
      }

      const files = fs.readdirSync(currentPath, { withFileTypes: true });
      const dirs = files
        .filter((f) => f.isDirectory() && !f.name.startsWith('.'))
        .map((f) => f.name)
        .sort();

      const parentPath = path.dirname(currentPath);

      res.json({
        currentPath,
        parentPath,
        directories: dirs,
      });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Admin dashboard (GET /)
  app.get('/', async (req: Request, res: Response) => {
    const success = req.query.success === 'true';
    const workspacePath = getWorkspacePath();
    const envFilePath = getActiveEnvFilePath();

    const isPasswordAuthenticated = isAdminSessionRequest(req);
    const isGoogleAuthenticated = req.isAuthenticated ? req.isAuthenticated() : false;
    const isAuthenticated = isPasswordAuthenticated || isGoogleAuthenticated;

    if (!isAuthenticated) {
      const error = req.query.error === '1';
      let loginHtml = LOGIN_HTML_TEMPLATE;
      if (error) {
        loginHtml = loginHtml.replace('{{#if error}}', '').replace('{{/if}}', '');
      } else {
        loginHtml = loginHtml.replace(/\{\{#if error\}\}[\s\S]*?\{\{\/if\}\}/, '');
      }
      if (getGoogleOAuthConfig()) {
        loginHtml = loginHtml.replace('{{#if googleConfigured}}', '').replace('{{/if}}', '');
      } else {
        loginHtml = loginHtml.replace(/\{\{#if googleConfigured\}\}[\s\S]*?\{\{\/if\}\}/, '');
      }

      return res.send(loginHtml);
    }

    const user = req.user as { api_token?: string; email?: string } | undefined;
    let apiToken = user?.api_token;
    const userEmail = user?.email || 'Admin User';

    // Fetch latest admin token if not Google authenticated
    if (!apiToken) {
      try {
        const { listTokens } = await import('../auth/tokenManager.js');
        const adminTokens = listTokens('admin');
        if (adminTokens.length > 0) {
          // Tokens are sorted by created_at DESC, so the first one is the newest
          apiToken = '*** (Token exists, click Generate to get a new one)';
        } else {
          apiToken = 'N/A (No token generated yet)';
        }
      } catch (_err) {
        apiToken = 'N/A (Logged in via Admin Password)';
      }
    }

    const regenerateHtml = isGoogleAuthenticated
      ? '<form action="/auth/token/regenerate" method="POST" style="position: absolute; right: 0; top: -28px;"><button type="submit" style="background: none; border: none; color: var(--warning); cursor: pointer; font-size: 0.8rem; text-decoration: underline;">Regenerate Token</button></form>'
      : '';

    const envSnapshot = getDashboardEnvSnapshot();
    const hasEmbeddingKey = Boolean(envSnapshot.embeddingsApiKeys);
    const hasRerankKey = Boolean(envSnapshot.rerankApiKeys);

    let html = ADMIN_HTML_TEMPLATE;

    // Replace success alert block
    if (success) {
      html = html.replace('{{#if success}}', '').replace('{{/if}}', '');
    } else {
      html = html.replace(/\{\{#if success\}\}[\s\S]*?\{\{\/if\}\}/, '');
    }

    // Replace HasEmbeddingKey badge block
    if (hasEmbeddingKey) {
      html = html.replace(
        /\{\{#if hasEmbeddingKey\}\}([\s\S]*?)\{\{else\}\}[\s\S]*?\{\{\/if\}\}/,
        '$1',
      );
    } else {
      html = html.replace(
        /\{\{#if hasEmbeddingKey\}\}[\s\S]*?\{\{else\}\}([\s\S]*?)\{\{\/if\}\}/,
        '$1',
      );
    }

    // Replace HasRerankKey badge block
    if (hasRerankKey) {
      html = html.replace(
        /\{\{#if hasRerankKey\}\}([\s\S]*?)\{\{else\}\}[\s\S]*?\{\{\/if\}\}/,
        '$1',
      );
    } else {
      html = html.replace(
        /\{\{#if hasRerankKey\}\}[\s\S]*?\{\{else\}\}([\s\S]*?)\{\{\/if\}\}/,
        '$1',
      );
    }

    let adminTokenHtml = '';
    if (!isGoogleAuthenticated) {
      adminTokenHtml = `
      <div style="margin-top: 12px; padding: 12px; background: rgba(0,0,0,0.2); border-radius: 8px;">
        <div style="font-size: 0.85rem; color: var(--text-secondary); margin-bottom: 8px;">Manage Admin Token:</div>
        <button type="button" class="btn" style="width: auto; padding: 6px 12px; font-size: 0.8rem;" onclick="generateAdminToken()">Generate New Token</button>
        <button type="button" class="btn" style="width: auto; padding: 6px 12px; font-size: 0.8rem; background: var(--danger); margin-left: 8px;" onclick="revokeTokens()">Revoke Tokens</button>
        <div id="new-admin-token" style="margin-top: 8px; color: var(--success); font-weight: bold;"></div>
      </div>
      <script>
        async function generateAdminToken() {
          const res = await fetch('/admin/tokens', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ userId: 'admin' }) });
          if (res.ok) {
            const data = await res.json();
            document.getElementById('new-admin-token').innerText = 'New Token: ' + data.token + ' (Copy now!)';
            document.getElementById('input-api-token').value = data.token;
          } else {
            alert('Error generating token');
          }
        }
        async function revokeTokens() {
          if (confirm('Are you sure you want to revoke all admin tokens?')) {
            const res = await fetch('/admin/tokens?userId=admin');
            if (res.ok) {
              const data = await res.json();
              for (const t of data.tokens) {
                await fetch('/admin/tokens/' + t.id, { method: 'DELETE' });
              }
              alert('Tokens revoked');
              document.getElementById('input-api-token').value = 'N/A';
            }
          }
        }
      </script>`;
    }

    // Replace escaped config values
    html = html
      .replace(/\{\{userEmail\}\}/g, escapeHtml(userEmail))
      .replace(/\{\{apiToken\}\}/g, escapeHtml(apiToken))
      .replace('{{regenerateButton}}', regenerateHtml)
      .replace('{{adminTokenHtml}}', adminTokenHtml)
      .replace(/\{\{embeddingsApiKeys\}\}/g, escapeHtml(maskApiKeys(envSnapshot.embeddingsApiKeys)))
      .replace(/\{\{embeddingsBaseUrl\}\}/g, escapeHtml(envSnapshot.embeddingsBaseUrl))
      .replace(/\{\{embeddingsModel\}\}/g, escapeHtml(envSnapshot.embeddingsModel))
      .replace(/\{\{rerankApiKeys\}\}/g, escapeHtml(maskApiKeys(envSnapshot.rerankApiKeys)))
      .replace(/\{\{rerankBaseUrl\}\}/g, escapeHtml(envSnapshot.rerankBaseUrl))
      .replace(/\{\{rerankModel\}\}/g, escapeHtml(envSnapshot.rerankModel))
      .replace(/\{\{googleClientId\}\}/g, escapeHtml(envSnapshot.googleClientId))
      .replace(
        /\{\{googleClientSecret\}\}/g,
        escapeHtml(maskApiKeys(envSnapshot.googleClientSecret)),
      )
      .replace(/\{\{workspacePath\}\}/g, escapeHtml(workspacePath))
      .replace(
        /\{\{entryFilePathJson\}\}/g,
        escapeHtml(path.join(workspacePath, 'dist', 'index.js').replace(/\\/g, '\\\\')),
      )
      .replace(/\{\{envFilePath\}\}/g, escapeHtml(envFilePath));

    res.send(html);
  });

  // Admin Login Action
  app.post('/admin/login', (req: Request, res: Response) => {
    const { password } = req.body;
    const config = getAdminAuthConfig();

    if (password && config.password && verifyAdminPassword(password, config.password)) {
      const sessionToken = generateSessionToken(config.password);
      res.setHeader(
        'Set-Cookie',
        `ace_session=${encodeURIComponent(sessionToken)}; Path=/; HttpOnly; Max-Age=86400`,
      );
      return res.redirect('/');
    } else {
      return res.redirect('/?error=1');
    }
  });

  // Admin Logout Action
  app.post('/admin/logout', (_req: Request, res: Response) => {
    res.setHeader('Set-Cookie', 'ace_session=; Path=/; HttpOnly; Max-Age=0');
    res.redirect('/');
  });

  // Admin Configuration Save Action
  app.post('/admin/configure', (req: Request, res: Response) => {
    if (!isAdminSessionRequest(req)) {
      return res.status(401).send('Unauthorized');
    }

    const {
      workspace_path,
      embeddings_api_keys,
      embeddings_base_url,
      embeddings_model,
      rerank_api_keys,
      rerank_base_url,
      rerank_model,
      google_client_id,
      google_client_secret,
      admin_password,
    } = req.body;

    const updates: Record<string, string> = {};

    if (workspace_path) {
      updates.WORKSPACE_PATH = workspace_path;
    }

    if (embeddings_api_keys !== undefined && !embeddings_api_keys.includes('*')) {
      updates.EMBEDDINGS_API_KEYS = embeddings_api_keys;
    }
    if (embeddings_base_url !== undefined) updates.EMBEDDINGS_BASE_URL = embeddings_base_url;
    if (embeddings_model !== undefined) updates.EMBEDDINGS_MODEL = embeddings_model;

    if (rerank_api_keys !== undefined && !rerank_api_keys.includes('*')) {
      updates.RERANK_API_KEYS = rerank_api_keys;
    }
    if (rerank_base_url !== undefined) updates.RERANK_BASE_URL = rerank_base_url;
    if (rerank_model !== undefined) updates.RERANK_MODEL = rerank_model;

    if (admin_password && admin_password.trim() !== '') {
      updates.ACE_ADMIN_PASSWORD = admin_password;
    }

    if (google_client_id !== undefined) updates.GOOGLE_CLIENT_ID = google_client_id;
    if (google_client_secret !== undefined && !google_client_secret.includes('*')) {
      updates.GOOGLE_CLIENT_SECRET = google_client_secret;
    }

    if (Object.keys(updates).length > 0) {
      updateEnvFile(updates);
      // Update current process env as well
      updateRuntimeEnv(updates);

      // Hot reload Google Strategy if it was added or updated
      const updatedGoogleOAuth = getGoogleOAuthConfig();
      if (updatedGoogleOAuth) {
        passport.use(
          new GoogleStrategy(
            {
              clientID: updatedGoogleOAuth.clientId,
              clientSecret: updatedGoogleOAuth.clientSecret,
              callbackURL: '/auth/google/callback',
            },
            (_accessToken, _refreshToken, profile, done) => {
              try {
                const email = profile.emails?.[0]?.value;
                if (!email) {
                  return done(new Error('No email found from Google'), undefined);
                }
                const db = initUsersDb();
                let user = getUserByEmail(db, email);
                if (!user) {
                  user = createUser(db, email, profile.id);
                }
                db.close();
                return done(null, user);
              } catch (err) {
                return done(err, undefined);
              }
            },
          ),
        );
      }
    }

    res.redirect('/?success=true');
  });

  // API Token Management Endpoints
  app.post('/admin/tokens', async (req: Request, res: Response) => {
    if (!isAdminSessionRequest(req)) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    try {
      const { createToken } = await import('../auth/tokenManager.js');
      const { userId, description, expiresInDays } = req.body;

      if (!userId || typeof userId !== 'string') {
        return res.status(400).json({ error: 'userId is required' });
      }

      const result = createToken({
        userId,
        description: description || undefined,
        expiresInDays: expiresInDays ? parseInt(expiresInDays, 10) : undefined,
      });

      res.json({
        success: true,
        token: result.token,
        tokenId: result.id,
        userId,
      });
    } catch (err) {
      logger.error({ error: (err as Error).message }, 'Failed to create token');
      res.status(500).json({ error: 'Failed to create token' });
    }
  });

  app.get('/admin/tokens', async (req: Request, res: Response) => {
    if (!isAdminSessionRequest(req)) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    try {
      const { listTokens } = await import('../auth/tokenManager.js');
      const { userId } = req.query;

      if (!userId || typeof userId !== 'string') {
        return res.status(400).json({ error: 'userId query parameter is required' });
      }

      const tokens = listTokens(userId);
      res.json({ success: true, tokens });
    } catch (err) {
      logger.error({ error: (err as Error).message }, 'Failed to list tokens');
      res.status(500).json({ error: 'Failed to list tokens' });
    }
  });

  app.delete('/admin/tokens/:tokenId', async (req: Request, res: Response) => {
    if (!isAdminSessionRequest(req)) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    try {
      const { revokeToken } = await import('../auth/tokenManager.js');
      const { tokenId } = req.params;

      const success = revokeToken(tokenId as string);
      res.json({ success });
    } catch (err) {
      logger.error({ error: (err as Error).message }, 'Failed to revoke token');
      res.status(500).json({ error: 'Failed to revoke token' });
    }
  });

  // Token-management APIs require a Bearer header, never a query-string token.
  app.use('/api/tokens', (req: Request, res: Response, next) => {
    if (!req.headers.authorization || !/^Bearer\s+\S+$/i.test(req.headers.authorization)) {
      return res.status(401).json({ error: 'Unauthorized', message: 'Bearer token required' });
    }
    // Discard any identity populated by earlier middleware from a query parameter.
    (req as Request & { auth?: unknown }).auth = undefined;
    return requireAuth(req, res, next);
  });

  // User-scoped API token management endpoints.
  app.post('/api/tokens', requireAuth, async (req: Request, res: Response) => {
    const auth = getAuthUser(req);
    if (!auth) return res.status(401).json({ error: 'Unauthorized' });

    const { userId, description, expiresInDays } = req.body || {};
    if (userId !== undefined && userId !== auth.userId) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    if (
      description !== undefined &&
      (typeof description !== 'string' || description.trim().length > 200)
    ) {
      return res.status(400).json({ error: 'Invalid description' });
    }
    if (
      expiresInDays !== undefined &&
      (!Number.isInteger(Number(expiresInDays)) ||
        Number(expiresInDays) < 1 ||
        Number(expiresInDays) > 365)
    ) {
      return res.status(400).json({ error: 'expiresInDays must be an integer from 1 to 365' });
    }
    try {
      const { createToken } = await import('../auth/tokenManager.js');
      const createdAt = Date.now();
      const result = createToken({
        userId: auth.userId,
        description: typeof description === 'string' ? description.trim() : undefined,
        expiresInDays: expiresInDays === undefined ? undefined : Number(expiresInDays),
      });
      return res.status(201).json({
        success: true,
        token: result.token,
        tokenId: result.id,
        userId: auth.userId,
        createdAt,
        expiresAt:
          expiresInDays === undefined ? null : createdAt + Number(expiresInDays) * 86400000,
      });
    } catch (err) {
      logger.error({ error: (err as Error).message }, 'Failed to create API token');
      return res.status(500).json({ error: 'Token creation failed' });
    }
  });

  app.get('/api/tokens', requireAuth, async (req: Request, res: Response) => {
    const auth = getAuthUser(req);
    if (!auth) return res.status(401).json({ error: 'Unauthorized' });
    if (req.query.userId !== undefined && req.query.userId !== auth.userId) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    try {
      const { listTokens } = await import('../auth/tokenManager.js');
      const tokens = listTokens(auth.userId);
      return res.json({ success: true, tokens });
    } catch (err) {
      logger.error({ error: (err as Error).message }, 'Failed to list API tokens');
      return res.status(500).json({ error: 'Token listing failed' });
    }
  });

  app.delete('/api/tokens/:tokenId', requireAuth, async (req: Request, res: Response) => {
    const auth = getAuthUser(req);
    if (!auth) return res.status(401).json({ error: 'Unauthorized' });
    const tokenId = req.params.tokenId as string;
    if (!/^[a-f0-9]{32}$/i.test(tokenId)) {
      return res.status(400).json({ error: 'Invalid token ID' });
    }
    try {
      const { revokeToken } = await import('../auth/tokenManager.js');
      const success = revokeToken(tokenId, auth.userId);
      return res.json({ success });
    } catch (err) {
      logger.error({ error: (err as Error).message }, 'Failed to revoke API token');
      return res.status(500).json({ error: 'Token revocation failed' });
    }
  });

  // Setup Streamable HTTPServer Transport
  const transport = new StreamableHTTPServerTransport();

  server.connect(transport).catch((err) => {
    logger.error({ error: err.message }, 'Failed to connect server to transport');
  });

  // ========================================
  // Agent Orchestration Endpoints
  // ========================================

  // Mount agent routes under /agents prefix (supports authenticateMCP)
  app.use('/agents', authenticateMCP, createAgentRoutes());

  // ========================================
  // MCP Session & SSE Endpoints
  // ========================================

  /**
   * POST /mcp/session - Create new MCP session (authenticated)
   */
  app.post('/mcp/session', requireAuth, (req: Request, res: Response) => {
    const auth = getAuthUser(req);
    if (!auth) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    try {
      const session = sessionManager.createSession({
        userId: auth.userId,
        tokenId: auth.tokenId,
      });

      res.json({
        sessionId: session.id,
        userId: session.userId,
        createdAt: session.createdAt,
        sseEndpoint: `/mcp/sse?sessionId=${session.id}`,
        mcpEndpoint: '/mcp',
      });
    } catch (err) {
      logger.error({ error: (err as Error).message }, 'Failed to create session');
      res.status(500).json({ error: 'Failed to create session' });
    }
  });

  /**
   * GET /mcp/sse - SSE connection endpoint
   */
  app.get('/mcp/sse', requireAuth, (req: Request, res: Response) => {
    const sessionId = req.query.sessionId as string;

    if (!sessionId) {
      return res.status(400).json({ error: 'Missing sessionId parameter' });
    }

    const session = sessionManager.getSession(sessionId);
    if (!session) {
      return res.status(404).json({ error: 'Session not found or expired' });
    }

    // Verify session belongs to authenticated user
    const auth = getAuthUser(req);
    if (!auth || session.userId !== auth.userId) {
      return res.status(403).json({ error: 'Session does not belong to authenticated user' });
    }

    // Setup SSE headers
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no'); // Disable nginx buffering

    // Attach SSE to session
    if (!sessionManager.attachSSE(sessionId, res)) {
      return res.status(500).json({ error: 'Failed to attach SSE' });
    }

    // Send initial connected event
    sessionManager.sendSSE(sessionId, 'connected', {
      sessionId,
      timestamp: Date.now(),
      message: 'SSE connection established',
    });

    logger.info({ sessionId, userId: session.userId }, 'SSE connection established');
  });

  /**
   * DELETE /mcp/session/:sessionId - Destroy session
   */
  app.delete('/mcp/session/:sessionId', requireAuth, (req: Request, res: Response) => {
    const sessionId = req.params.sessionId as string;
    const session = sessionManager.getSession(sessionId);

    if (!session) {
      return res.status(404).json({ error: 'Session not found' });
    }

    // Verify ownership
    const auth = getAuthUser(req);
    if (!auth || session.userId !== auth.userId) {
      return res.status(403).json({ error: 'Cannot destroy session owned by another user' });
    }

    const destroyed = sessionManager.destroySession(sessionId as string);
    res.json({ success: destroyed });
  });

  /**
   * GET /mcp/sessions - List user sessions
   */
  app.get('/mcp/sessions', requireAuth, (req: Request, res: Response) => {
    const auth = getAuthUser(req);
    if (!auth) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    const sessions = sessionManager.getUserSessions(auth.userId);

    res.json({
      sessions: sessions.map((s) => ({
        id: s.id,
        userId: s.userId,
        createdAt: s.createdAt,
        lastActivity: s.lastActivity,
        isConnected: s.isConnected,
      })),
    });
  });

  /**
   * GET /mcp/stats - Session statistics (authenticated)
   */
  app.get('/mcp/stats', requireHeaderAuth, (_req: Request, res: Response) => {
    const stats = sessionManager.getStats();
    res.json(stats);
  });

  /**
   * POST /mcp - MCP JSON-RPC endpoint (authenticated)
   */
  app.post('/mcp', requireHeaderAuth, async (req: Request, res: Response) => {
    try {
      // Update session activity if sessionId provided
      const sessionId = req.headers['x-session-id'] as string;
      if (sessionId) {
        const session = sessionManager.getSession(sessionId);
        if (session) {
          sessionManager.updateActivity(sessionId);
        }
      }

      const rpcRequest = req.body;

      // Validate JSON-RPC request
      if (!rpcRequest || typeof rpcRequest !== 'object') {
        return res.status(400).json({
          jsonrpc: '2.0',
          error: { code: -32600, message: 'Invalid Request' },
          id: null,
        });
      }

      const { method, params, id } = rpcRequest;

      // Handle tools/list
      if (method === 'tools/list') {
        return res.json({
          jsonrpc: '2.0',
          result: { tools: MCP_TOOLS },
          id,
        });
      }

      // Handle tools/call
      if (method === 'tools/call') {
        const { name, arguments: args } = params || {};

        if (!name) {
          return res.status(400).json({
            jsonrpc: '2.0',
            error: { code: -32602, message: 'Invalid params: missing tool name' },
            id,
          });
        }

        if (!isKnownMcpTool(name)) {
          return res.status(404).json({
            jsonrpc: '2.0',
            error: { code: -32602, message: `Unknown tool: ${name}` },
            id,
          });
        }

        try {
          const result = await dispatchMcpToolCall(name, args ?? {});

          return res.json({
            jsonrpc: '2.0',
            result,
            id,
          });
        } catch (err) {
          const error = err as { message?: string; stack?: string };
          logger.error(
            { error: error.message, stack: error.stack, tool: name },
            'Tool call failed',
          );

          return res.json({
            jsonrpc: '2.0',
            result: {
              content: [{ type: 'text', text: 'Internal error' }],
              isError: true,
            },
            id,
          });
        }
      }

      // Method not found
      return res.status(404).json({
        jsonrpc: '2.0',
        error: { code: -32601, message: `Method not found: ${method}` },
        id,
      });
    } catch (err) {
      logger.error(
        { error: (err as Error).message, stack: (err as Error).stack },
        'Error handling MCP request',
      );
      return res.status(500).json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Internal server error' },
        id: null,
      });
    }
  });

  return app;
}

/**
 * Khởi động HTTP server
 */
export async function startHttpServer(port = 3000, host = '127.0.0.1'): Promise<void> {
  const app = createHttpServerApp(host);

  return new Promise((resolve, reject) => {
    const server = app.listen(port, host, () => {
      logger.info(
        { port, host, endpoint: `http://${host}:${port}` },
        'ACE HTTP server đã khởi động',
      );
      resolve();
    });

    server.on('error', (err) => {
      logger.error({ error: err.message }, 'HTTP server error');
      reject(err);
    });
  });
}
