import type { NextFunction, Request, Response } from 'express';
import { env } from '../config/env.ts';
import { hasPermission, type Permission } from '../../shared/constants/domain.ts';
import {
  generateOpaqueToken,
  safeEqualStrings,
  sha256Hex,
} from '../modules/security/crypto.ts';
import {
  CSRF_COOKIE_NAME,
  REFRESH_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  validateCsrfRequest,
} from './csrf.ts';
import type { ActorContext, CatalogStore, SessionRecord } from '../modules/catalog/store.ts';

declare global {
  namespace Express {
    interface Request {
      authSession?: SessionRecord;
      actor?: ActorContext;
    }
  }
}

export const SESSION_TTL_MS = 30 * 60 * 1000; // 30-minute access session cookie
export const REFRESH_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7-day rotating refresh family

function resolveCookieOptions(
  req: Request,
  httpOnly: boolean,
  options: { maxAge?: number; path?: string } = {},
) {
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
  const useCrossSitePreview = !env.isProduction && isHttps;
  return {
    httpOnly,
    secure: env.isProduction ? true : isHttps,
    sameSite: (useCrossSitePreview ? 'none' : 'lax') as 'lax' | 'none',
    ...(useCrossSitePreview ? { partitioned: true } : {}),
    path: options.path ?? '/',
    ...(options.maxAge !== undefined ? { maxAge: options.maxAge } : {}),
  };
}

export function setAuthCookies(
  req: Request,
  res: Response,
  tokens: { rawSessionToken: string; rawRefreshToken: string; rawCsrfToken: string },
): void {
  res.cookie(
    SESSION_COOKIE_NAME,
    tokens.rawSessionToken,
    resolveCookieOptions(req, true, { maxAge: SESSION_TTL_MS, path: '/' }),
  );
  res.cookie(
    REFRESH_COOKIE_NAME,
    tokens.rawRefreshToken,
    resolveCookieOptions(req, true, { maxAge: REFRESH_TOKEN_TTL_MS, path: '/api/v1/auth' }),
  );
  res.cookie(
    CSRF_COOKIE_NAME,
    tokens.rawCsrfToken,
    resolveCookieOptions(req, false, { maxAge: REFRESH_TOKEN_TTL_MS, path: '/' }),
  );
}

export async function issueSessionCookies(
  req: Request,
  res: Response,
  store: CatalogStore,
  params: { userId: string; tenantId: string; role: SessionRecord['role'] },
): Promise<{ session: SessionRecord; csrfToken: string }> {
  const rawSessionToken = generateOpaqueToken(32);
  const rawRefreshToken = generateOpaqueToken(48);
  const rawCsrfToken = generateOpaqueToken(32);
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  const refreshExpiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL_MS);

  const session = await store.createSession({
    userId: params.userId,
    tenantId: params.tenantId,
    tokenHash: sha256Hex(rawSessionToken),
    csrfTokenHash: sha256Hex(rawCsrfToken),
    role: params.role,
    expiresAt,
    userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined,
    ipAddress: req.ip || undefined,
    refreshTokenHash: sha256Hex(rawRefreshToken),
    refreshExpiresAt,
  });

  setAuthCookies(req, res, { rawSessionToken, rawRefreshToken, rawCsrfToken });

  return { session, csrfToken: rawCsrfToken };
}

export function clearSessionCookies(req: Request, res: Response): void {
  res.clearCookie(SESSION_COOKIE_NAME, resolveCookieOptions(req, true, { path: '/' }));
  res.clearCookie(REFRESH_COOKIE_NAME, resolveCookieOptions(req, true, { path: '/api/v1/auth' }));
  res.clearCookie(CSRF_COOKIE_NAME, resolveCookieOptions(req, false, { path: '/' }));
}

export function isAllowedOriginHeader(req: Request): boolean {
  const fetchSite = req.headers['sec-fetch-site'];
  if (typeof fetchSite === 'string' && fetchSite.toLowerCase() === 'cross-site') {
    return false;
  }
  const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
  if (!originHeader) return true;
  let parsed: URL;
  try {
    parsed = new URL(originHeader);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }
  const hostHeader =
    typeof req.headers['x-forwarded-host'] === 'string'
      ? req.headers['x-forwarded-host']
      : req.headers.host;
  if (hostHeader && parsed.host === hostHeader) {
    return true;
  }
  return env.allowedOrigins.has(originHeader);
}

export function createRequireAuth(store: CatalogStore) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const rawToken = req.cookies?.[SESSION_COOKIE_NAME];
      if (typeof rawToken !== 'string' || rawToken.length < 16) {
        res.status(401).json({
          error: {
            code: 'UNAUTHENTICATED',
            message: 'Active restaurant session required.',
            requestId: req.requestId,
          },
        });
        return;
      }

      const session = await store.findActiveSessionByTokenHash(sha256Hex(rawToken));
      if (!session) {
        res.status(401).json({
          error: {
            code: 'SESSION_INVALID',
            message: 'Session expired or revoked. Please sign in again.',
            requestId: req.requestId,
          },
        });
        return;
      }

      // Enforce Origin + double-submit CSRF + server-side CSRF hash on every mutating cookie route
      if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method.toUpperCase())) {
        const csrfCheck = validateCsrfRequest({
          method: req.method,
          originHeader: typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
          hostHeader:
            typeof req.headers['x-forwarded-host'] === 'string'
              ? req.headers['x-forwarded-host']
              : req.headers.host,
          csrfCookie: req.cookies?.[CSRF_COOKIE_NAME],
          csrfHeader:
            typeof req.headers['x-csrf-token'] === 'string'
              ? req.headers['x-csrf-token']
              : undefined,
          allowedOrigins: env.allowedOrigins,
        });

        if (!csrfCheck.ok) {
          res.status(403).json({
            error: {
              code: 'CSRF_VALIDATION_FAILED',
              message: `Request blocked by CSRF protection (${csrfCheck.reason}).`,
              requestId: req.requestId,
            },
          });
          return;
        }

        const headerToken = String(req.headers['x-csrf-token']);
        if (!safeEqualStrings(sha256Hex(headerToken), session.csrfTokenHash)) {
          res.status(403).json({
            error: {
              code: 'CSRF_SESSION_MISMATCH',
              message: 'CSRF token does not match the active session.',
              requestId: req.requestId,
            },
          });
          return;
        }
      }

      req.authSession = session;
      req.actor = {
        tenantId: session.tenantId,
        userId: session.userId,
        membershipId: session.membershipId,
        role: session.role,
        requestId: req.requestId,
      };
      next();
    } catch (err) {
      next(err);
    }
  };
}

export function requireAnyPermission(...permissions: Permission[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.actor) {
      res.status(401).json({
        error: {
          code: 'UNAUTHENTICATED',
          message: 'Active restaurant session required.',
          requestId: req.requestId,
        },
      });
      return;
    }

    const allowed = permissions.some((perm) => hasPermission(req.actor!.role, perm));
    if (!allowed) {
      res.status(403).json({
        error: {
          code: 'FORBIDDEN',
          message: `Role ${req.actor.role} lacks required permission (${permissions.join(' or ')}).`,
          requestId: req.requestId,
        },
      });
      return;
    }
    next();
  };
}
