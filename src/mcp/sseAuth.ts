/**
 * SSE Authentication Middleware
 *
 * Handles token-based authentication for SSE connections
 */

import type { NextFunction, Request, Response } from 'express';
import { verifyWebSessionToken } from '../account/password.js';
import { getAccountStore } from '../account/storage.js';
import { getAdminAuthConfig, verifySessionToken } from '../auth/adminAuth.js';
import { verifyToken } from '../auth/tokenManager.js';
import { getSessionSecret } from '../config.js';
import { getUserByToken, initUsersDb } from '../db/users.js';
import { logger } from '../utils/logger.js';

/**
 * Extended Request interface with auth property
 */
export interface AuthenticatedRequest extends Request {
  auth?: {
    userId: string;
    tokenId: string;
  };
}

/**
 * Extract bearer token from Authorization header or query param
 */
export function extractBearerToken(req: Request): string | null {
  // Try Authorization header first
  const authHeader = req.headers.authorization;

  if (authHeader) {
    const match = authHeader.match(/^Bearer\s+(\S+)$/i);
    if (match) return match[1];
  }

  // Fallback to query parameter (for clients that can't set headers)
  const tokenParam = req.query.token as string | undefined;
  if (tokenParam) {
    return tokenParam;
  }

  return null;
}

/**
 * Verify token and return user auth info if valid
 */
export function verifyRequestAuth(req: Request): { userId: string; tokenId: string } | null {
  const token = extractBearerToken(req);
  if (!token) return null;

  // First, check if the token is a user API token from Google OAuth
  try {
    const db = initUsersDb();
    const user = getUserByToken(db, token);
    db.close();
    if (user) {
      return {
        userId: user.id,
        tokenId: token,
      };
    }
  } catch (err) {
    logger.error({ error: (err as Error).message }, 'Error checking user token in database');
  }

  // Fallback to legacy token manager for generated service tokens
  const verification = verifyToken(token);
  if (verification.valid && verification.userId && verification.tokenId) {
    return {
      userId: verification.userId,
      tokenId: verification.tokenId,
    };
  }

  return null;
}

/**
 * Check whether request has a valid admin session cookie or Google OAuth session
 */
export function hasValidSessionAuth(req: Request): boolean {
  const passportReq = req as Request & { isAuthenticated?: () => boolean };
  if (passportReq.isAuthenticated?.()) {
    return true;
  }

  const cookies = (req as Request & { cookies?: Record<string, string> }).cookies;
  const userSessionToken = cookies?.ace_user_session;
  if (userSessionToken && verifyWebSessionToken(userSessionToken, getSessionSecret())) {
    return true;
  }

  const sessionToken = cookies?.ace_session;
  if (!sessionToken) {
    return false;
  }

  const adminConfig = getAdminAuthConfig();
  return Boolean(adminConfig.password && verifySessionToken(sessionToken, adminConfig.password));
}

/**
 * Verify authentication exclusively from the Authorization header.
 * Use this for APIs where query-string credentials are not acceptable.
 */
export function verifyHeaderAuth(req: Request): { userId: string; tokenId: string } | null {
  const authorization = req.headers.authorization;
  if (!authorization || !/^Bearer\s+\S+$/i.test(authorization)) {
    return null;
  }
  return verifyRequestAuth(req);
}

/**
 * Require a valid Authorization: Bearer credential.
 * Unlike requireAuth, this middleware never accepts ?token=...
 */
export function requireHeaderAuth(req: Request, res: Response, next: NextFunction): void {
  const syncAuth = verifyHeaderAuth(req);
  if (syncAuth?.userId) {
    (req as AuthenticatedRequest).auth = syncAuth;
    next();
    return;
  }

  const authHeader = req.headers.authorization;
  if (!authHeader || !/^Bearer\s+\S+$/i.test(authHeader)) {
    logger.warn({ path: req.path }, 'Unauthenticated request to header-protected endpoint');
    res.status(401).json({
      error: 'Unauthorized',
      message: 'Provide a valid Authorization: Bearer <token> header',
    });
    return;
  }

  import('../account/quotaGuard.js')
    .then(({ resolveBearerIdentityAsync }) =>
      resolveBearerIdentityAsync(authHeader, getAccountStore()),
    )
    .then((resolved) => {
      if (!resolved || !resolved.userId) {
        logger.warn({ path: req.path }, 'Unauthenticated request to header-protected endpoint');
        res.status(401).json({
          error: 'Unauthorized',
          message: 'Provide a valid Authorization: Bearer <token> header',
        });
        return;
      }
      (req as AuthenticatedRequest).auth = {
        userId: resolved.userId,
        tokenId: resolved.tokenId,
      };
      next();
    })
    .catch(() => {
      res.status(401).json({
        error: 'Unauthorized',
        message: 'Provide a valid Authorization: Bearer <token> header',
      });
    });
}

const PROTECTED_PREFIXES = [
  '/mcp',
  '/agents',
  '/api/tokens',
  '/context-canvas',
  '/search-external-sources',
  '/batch-upload',
  '/checkpoint-blobs',
  '/find-missing',
  '/save-chat',
  '/indexed-commits',
  '/chat/exchanges',
];

/**
 * Middleware to authenticate MCP, Agent, Token, and Context Sync requests
 */
export function authenticateMCP(req: Request, res: Response, next: NextFunction): void {
  const auth = verifyRequestAuth(req);
  if (auth) {
    (req as AuthenticatedRequest).auth = auth;
  }

  const fullPath = `${req.baseUrl}${req.path}`;
  const requiresAuth = PROTECTED_PREFIXES.some((prefix) => fullPath.startsWith(prefix));

  const authHeader = req.headers.authorization;
  if (!auth && authHeader && /^Bearer\s+\S+$/i.test(authHeader)) {
    import('../account/quotaGuard.js')
      .then(({ resolveBearerIdentityAsync }) =>
        resolveBearerIdentityAsync(authHeader, getAccountStore()),
      )
      .then((resolved) => {
        if (resolved) {
          (req as AuthenticatedRequest).auth = {
            userId: resolved.userId,
            tokenId: resolved.tokenId,
          };
          next();
          return;
        }
        if (!requiresAuth || hasValidSessionAuth(req)) {
          next();
          return;
        }
        res.status(401).json({
          error: 'Unauthorized',
          message:
            'Missing or invalid token. Provide via: Authorization: Bearer <token> header, ?token=<token> query parameter, or admin session',
        });
      })
      .catch(() => {
        if (!requiresAuth || hasValidSessionAuth(req)) {
          next();
          return;
        }
        res.status(401).json({ error: 'Unauthorized' });
      });
    return;
  }

  if (!requiresAuth) {
    next();
    return;
  }

  if (!auth && !hasValidSessionAuth(req)) {
    res.status(401).json({
      error: 'Unauthorized',
      message:
        'Missing or invalid token. Provide via: Authorization: Bearer <token> header, ?token=<token> query parameter, or admin session',
    });
    return;
  }

  next();
}

/**
 * Middleware requiring either a valid Bearer/API token or an authenticated admin/OAuth session
 */
export function requireApiAuth(req: Request, res: Response, next: NextFunction): void {
  let auth = (req as AuthenticatedRequest).auth;
  if (!auth) {
    auth = verifyRequestAuth(req) ?? undefined;
    if (auth) {
      (req as AuthenticatedRequest).auth = auth;
    }
  }

  if (!auth && !hasValidSessionAuth(req)) {
    res.status(401).json({
      error: 'Unauthorized',
      message: 'Authentication required',
    });
    return;
  }

  next();
}

/**
 * Middleware to require authentication (throws if not authenticated)
 */
export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  let auth = (req as AuthenticatedRequest).auth;
  if (!auth) {
    auth = verifyRequestAuth(req) ?? undefined;
    if (auth) {
      (req as AuthenticatedRequest).auth = auth;
    }
  }

  if (!auth || !auth.userId) {
    logger.warn({ path: req.path }, 'Unauthenticated request to protected endpoint');
    res.status(401).json({
      error: 'Unauthorized',
      message: 'Authentication required',
    });
    return;
  }

  next();
}

/**
 * Get authenticated user from request
 */
export function getAuthUser(req: Request): { userId: string; tokenId: string } | null {
  const auth = (req as AuthenticatedRequest).auth;

  if (!auth || !auth.userId) {
    return null;
  }

  return {
    userId: auth.userId,
    tokenId: auth.tokenId,
  };
}
