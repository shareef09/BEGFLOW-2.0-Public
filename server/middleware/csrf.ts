import type { NextFunction, Request, Response } from 'express';
import { safeEqualStrings } from '../modules/security/crypto.ts';
import { env } from '../config/env.ts';

export const CSRF_COOKIE_NAME = 'begflow_csrf';
export const SESSION_COOKIE_NAME = 'begflow_session';
export const REFRESH_COOKIE_NAME = 'begflow_refresh';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function validateCsrfRequest(params: {
  method: string;
  originHeader?: string;
  hostHeader?: string;
  csrfCookie?: string;
  csrfHeader?: string;
  allowedOrigins: ReadonlySet<string>;
}): { ok: true } | { ok: false; reason: 'invalid_origin' | 'missing_csrf' | 'csrf_mismatch' } {
  if (SAFE_METHODS.has(params.method.toUpperCase())) {
    return { ok: true };
  }

  // 1. Origin check when Origin header is present
  if (params.originHeader) {
    let originMatchesHost = false;
    let isHttpScheme = false;
    try {
      const parsed = new URL(params.originHeader);
      isHttpScheme = parsed.protocol === 'http:' || parsed.protocol === 'https:';
      if (isHttpScheme && params.hostHeader) {
        originMatchesHost = parsed.host === params.hostHeader;
      }
    } catch {
      originMatchesHost = false;
    }
    if (!isHttpScheme || (!originMatchesHost && !params.allowedOrigins.has(params.originHeader))) {
      return { ok: false, reason: 'invalid_origin' };
    }
  }

  // 2. Double-submit CSRF token check (timing-safe)
  if (!params.csrfCookie || !params.csrfHeader) {
    return { ok: false, reason: 'missing_csrf' };
  }
  if (!safeEqualStrings(params.csrfCookie, params.csrfHeader)) {
    return { ok: false, reason: 'csrf_mismatch' };
  }

  return { ok: true };
}

/**
 * Enforces CSRF protection on cookie-authenticated state-changing endpoints.
 * Non-cookie endpoints (Cashfree webhooks using HMAC, Print Bridge using Device Bearer Token)
 * are mounted separately and intentionally bypass this middleware.
 */
export function csrfProtectionMiddleware(req: Request, res: Response, next: NextFunction): void {
  const result = validateCsrfRequest({
    method: req.method,
    originHeader: typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
    hostHeader:
      typeof req.headers['x-forwarded-host'] === 'string'
        ? req.headers['x-forwarded-host']
        : req.headers.host,
    csrfCookie: req.cookies?.[CSRF_COOKIE_NAME],
    csrfHeader:
      typeof req.headers['x-csrf-token'] === 'string' ? req.headers['x-csrf-token'] : undefined,
    allowedOrigins: env.allowedOrigins,
  });

  if (!result.ok) {
    res.status(403).json({
      error: {
        code: 'CSRF_VALIDATION_FAILED',
        message: 'Request could not be verified. Please refresh and try again.',
        requestId: req.requestId,
      },
    });
    return;
  }

  next();
}
