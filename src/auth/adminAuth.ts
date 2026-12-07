/**
 * Admin Authentication for Web UI
 *
 * Provides simple admin password protection for the HTTP server
 */

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { getAdminPasswordConfig } from '../config.js';
import { logger } from '../utils/logger.js';

export interface AdminAuthConfig {
  /** Admin password (plain text or hashed) */
  password?: string;
  /** Whether authentication is enabled */
  enabled: boolean;
}

/**
 * Hash password using SHA-256
 */
export function hashPassword(password: string): string {
  return createHash('sha256').update(password).digest('hex');
}

/**
 * Verify admin password
 */
export function verifyAdminPassword(providedPassword: string, storedPassword: string): boolean {
  if (!providedPassword || !storedPassword) {
    return false;
  }

  // If stored password looks like a hash (64 hex chars), compare hashes
  const providedHash = hashPassword(providedPassword);
  const expectedHash = /^[a-f0-9]{64}$/i.test(storedPassword)
    ? storedPassword.toLowerCase()
    : hashPassword(storedPassword);

  const a = Buffer.from(providedHash, 'utf8');
  const b = Buffer.from(expectedHash, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

let warnedEphemeralAdmin = false;

/**
 * Get admin auth config from centralized config module
 */
export function getAdminAuthConfig(): AdminAuthConfig {
  const { password, isEphemeral } = getAdminPasswordConfig();
  if (isEphemeral && !warnedEphemeralAdmin) {
    warnedEphemeralAdmin = true;
    logger.warn(
      'ACE_ADMIN_PASSWORD is not configured; using an ephemeral random per-process admin password',
    );
  }

  return {
    password,
    enabled: true,
  };
}

/**
 * Express middleware for admin authentication
 */
export function createAdminAuthMiddleware() {
  const config = getAdminAuthConfig();

  if (!config.enabled) {
    // No authentication required
    return (_req: Request, _res: Response, next: NextFunction) => next();
  }

  return (req: Request, res: Response, next: NextFunction) => {
    // Skip auth for health check and public endpoints
    if (req.path === '/health' || req.path === '/api/health') {
      return next();
    }

    // Check for Authorization header (Basic Auth)
    const authHeader = req.headers.authorization;

    if (authHeader?.startsWith('Basic ') && config.password) {
      const base64Credentials = authHeader.split(' ')[1];
      const credentials = Buffer.from(base64Credentials, 'base64').toString('ascii');
      const [username, password] = credentials.split(':');

      if (username === 'admin' && verifyAdminPassword(password, config.password)) {
        return next();
      }
    }

    // Check for session-based auth (simple token in cookie)
    const sessionToken = req.cookies?.ace_session;
    if (sessionToken && config.password && verifySessionToken(sessionToken, config.password)) {
      return next();
    }

    // Authentication failed
    res.set('WWW-Authenticate', 'Basic realm="ACE Admin"');
    res.status(401).json({
      error: 'Authentication required',
      message: 'Please provide admin credentials',
    });
  };
}

function signSessionTimestamp(timestampStr: string, secret: string): string {
  return createHmac('sha256', secret).update(timestampStr).digest('hex');
}

/**
 * Generate HMAC-signed session token (no password material stored in cookie)
 */
export function generateSessionToken(password: string): string {
  const timestampStr = String(Date.now());
  const sig = signSessionTimestamp(timestampStr, password);
  return `${timestampStr}.${sig}`;
}

/**
 * Verify HMAC-signed session token
 */
export function verifySessionToken(token: string, adminPassword: string): boolean {
  try {
    if (!token || !adminPassword) {
      return false;
    }

    const dotIdx = token.indexOf('.');
    if (dotIdx <= 0) {
      return false;
    }

    const timestampStr = token.slice(0, dotIdx);
    const providedSig = token.slice(dotIdx + 1);
    const expectedSig = signSessionTimestamp(timestampStr, adminPassword);

    const sigBuf = Buffer.from(providedSig, 'utf8');
    const expectedBuf = Buffer.from(expectedSig, 'utf8');
    if (sigBuf.length !== expectedBuf.length || !timingSafeEqual(sigBuf, expectedBuf)) {
      return false;
    }

    // Check token age (valid for 24 hours, reject future timestamps)
    const timestamp = Number.parseInt(timestampStr, 10);
    if (!Number.isFinite(timestamp)) {
      return false;
    }
    const age = Date.now() - timestamp;
    const maxAge = 24 * 60 * 60 * 1000; // 24 hours

    return age >= 0 && age < maxAge;
  } catch {
    return false;
  }
}
