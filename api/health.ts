import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import {
  checkEmbeddingEnv,
  checkRerankerEnv,
  getBootstrapApiTokens,
  getLinuxDoOAuthConfig,
  isRateLimiterConfigured,
  isSupabaseMode,
} from '../src/config.js';
import { applyApiSecurityHeaders } from '../src/security/httpSecurity.js';

let cachedHtml: string | null = null;

const NOT_IMPLEMENTED_ROUTES = new Set([
  '/context-canvas/list',
  '/search-external-sources',
  '/get-implicit-external-sources',
  '/batch-upload',
  '/checkpoint-blobs',
  '/find-missing',
  '/save-chat',
  '/indexed-commits/get-latest-blobset',
  '/indexed-commits/register-blobset',
  '/chat/exchanges/list',
  '/agents/list-remote-tools',
  '/agents/check-tool-safety',
  '/agents/revoke-tool-access',
  '/agents/run-remote-tool',
  '/agents/edit-file',
  '/get-models',
  '/augment/get-models',
]);

function getDashboardHtml(): string | null {
  if (cachedHtml) return cachedHtml;
  try {
    const htmlPath = path.join(process.cwd(), 'public', 'index.html');
    if (fs.existsSync(htmlPath)) {
      cachedHtml = fs.readFileSync(htmlPath, 'utf8');
      return cachedHtml;
    }
  } catch {
    // Dashboard is optional in serverless deployments.
  }
  return null;
}

function sendNotImplemented(res: ServerResponse, route: string): void {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.statusCode = 501;
  res.end(
    JSON.stringify({
      status: 'not_implemented',
      error: 'NOT_IMPLEMENTED',
      route,
      message: 'This endpoint is not implemented in the serverless deployment.',
    }),
  );
}

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (
    !applyApiSecurityHeaders(req, res, {
      methods: 'GET, POST, OPTIONS',
      headers:
        'Content-Type, Authorization, apikey, X-Session-Id, x-embeddings-api-key, x-embeddings-base-url, x-embeddings-model, x-embeddings-dimensions, x-rerank-api-key, x-rerank-base-url, x-rerank-model, x-supabase-url, x-supabase-key, x-supabase-service-role-key',
    })
  ) {
    return;
  }

  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }

  let pathname = new URL(req.url || '/', 'http://localhost').pathname;
  while (pathname.length > 1 && pathname.endsWith('/')) {
    pathname = pathname.slice(0, -1);
  }

  // Do not report simulated sync, memory, or agent operations as successful.
  if (NOT_IMPLEMENTED_ROUTES.has(pathname)) {
    sendNotImplemented(res, pathname);
    return;
  }

  if (pathname === '/api/health' || pathname === '/health' || pathname === '/') {
    const accept = req.headers?.accept || '';
    if (accept.includes('text/html')) {
      const html = getDashboardHtml();
      if (html) {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.statusCode = 200;
        res.end(html);
        return;
      }
    }

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.statusCode = 200;
    res.end(
      JSON.stringify({
        status: 'ok',
        engine: 'ACE (Awesome Context Engineering)',
        version: '0.2.0',
        mode: 'serverless',
        cloudReady: true,
        storage: isSupabaseMode() ? 'supabase' : 'local',
        capabilities: {
          supabase: isSupabaseMode(),
          rateLimiter: isRateLimiterConfigured(),
          bootstrapToken: getBootstrapApiTokens().length > 0,
          embeddingsConfigured: checkEmbeddingEnv().isValid,
          rerankerConfigured: checkRerankerEnv().isValid,
          authProviders: {
            email: true,
            linuxdo: Boolean(getLinuxDoOAuthConfig()),
          },
        },
        timestamp: new Date().toISOString(),
      }),
    );
    return;
  }

  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.statusCode = 404;
  res.end(JSON.stringify({ status: 'not_found', error: 'NOT_FOUND' }));
}
