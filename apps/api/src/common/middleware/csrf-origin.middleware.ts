import type { NextFunction, Request, Response } from 'express';

/** The platform (dashboard) session cookie set by AuthController. */
export const PLATFORM_SESSION_COOKIE = 'skynode_session';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const SESSION_COOKIE_RE = new RegExp(`(?:^|;\\s*)${PLATFORM_SESSION_COOKIE}=`);

/** "https://App.example.com/path" -> "https://app.example.com"; anything unparsable -> null. */
export function normalizeOrigin(value: string): string | null {
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return `${url.protocol}//${url.host}`.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * CSRF protection for requests authenticated by the platform session cookie.
 *
 * The dashboard runs on another site than the API, so in production the cookie is
 * SameSite=None and browsers attach it to requests started by ANY site — including a plain
 * HTML form (application/x-www-form-urlencoded, which the API parses) that needs no CORS
 * preflight. CORS only hides the response; the action itself would still run.
 *
 * Browsers always send an Origin header with cross-site POST/PUT/PATCH/DELETE requests, so
 * a state-changing request that carries the session cookie is accepted only when:
 *  - its Origin is one of the trusted origins (dashboard origins from CORS_ORIGINS, the API itself), or
 *  - it has no Origin and the browser did not mark it cross-site (non-browser clients, same-origin).
 * Requests without the session cookie (API keys, bearer tokens) are not affected.
 */
export function csrfOriginGuard(trustedOrigins: readonly string[]) {
  const trusted = new Set(
    trustedOrigins.map((o) => normalizeOrigin(o)).filter((o): o is string => o !== null),
  );

  return (req: Request, res: Response, next: NextFunction): void => {
    if (SAFE_METHODS.has(req.method.toUpperCase())) return next();

    const cookieHeader = req.headers.cookie;
    if (typeof cookieHeader !== 'string' || !SESSION_COOKIE_RE.test(cookieHeader)) return next();

    const origin = req.headers.origin;
    if (typeof origin === 'string') {
      const normalized = normalizeOrigin(origin); // "null" (sandboxed/opaque) never matches
      if (normalized !== null && trusted.has(normalized)) return next();
      return refuse(req, res);
    }

    if (req.headers['sec-fetch-site'] === 'cross-site') return refuse(req, res);
    return next();
  };
}

function refuse(req: Request, res: Response): void {
  res.status(403).json({
    success: false,
    statusCode: 403,
    message: 'Cross-site request refused',
    error: 'Forbidden',
    path: req.originalUrl ?? req.url,
    timestamp: new Date().toISOString(),
  });
}
