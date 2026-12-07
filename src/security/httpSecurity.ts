import type { IncomingMessage, ServerResponse } from 'node:http';

export interface ApiCorsOptions {
  methods: string;
  headers: string;
}

function configuredOrigins(): Set<string> {
  return new Set(
    (process.env.ACE_CORS_ALLOWED_ORIGINS ?? '')
      .split(',')
      .map((origin) => origin.trim())
      .filter((origin) => {
        if (!origin || origin === '*') return false;
        try {
          const parsed = new URL(origin);
          return (
            parsed.origin === origin &&
            (parsed.protocol === 'https:' ||
              (parsed.protocol === 'http:' && parsed.hostname === 'localhost'))
          );
        } catch {
          return false;
        }
      }),
  );
}

/**
 * Apply API hardening headers and exact-origin CORS.
 * No wildcard origins or credentialed cross-origin requests are supported.
 */
export function applyApiSecurityHeaders(
  req: Pick<IncomingMessage, 'headers' | 'method'>,
  res: ServerResponse,
  cors: ApiCorsOptions,
): boolean {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (process.env.NODE_ENV === 'production') {
    res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload');
  }
  res.setHeader('Cache-Control', 'no-store');

  const rawOrigin = req.headers.origin;
  const origin = typeof rawOrigin === 'string' ? rawOrigin : undefined;
  const allowed = origin !== undefined && configuredOrigins().has(origin);

  if (allowed) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', cors.methods);
    res.setHeader('Access-Control-Allow-Headers', cors.headers);
    res.setHeader('Access-Control-Max-Age', '600');
    res.setHeader('Vary', 'Origin');
    return true;
  }

  if (req.method === 'OPTIONS' && rawOrigin !== undefined) {
    res.statusCode = 403;
    res.end();
    return false;
  }
  return true;
}
