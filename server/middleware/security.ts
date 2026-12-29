import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { env } from '../config/env.ts';
import { getAppPool, isDatabaseConfigured } from '../db/tenantContext.ts';

declare global {
  namespace Express {
    interface Request {
      requestId: string;
      rawBody?: string;
    }
  }
}

export function requestIdMiddleware(req: Request, res: Response, next: NextFunction): void {
  const headerId = req.headers['x-request-id'];
  const requestId =
    typeof headerId === 'string' && /^[a-zA-Z0-9-]{8,64}$/.test(headerId)
      ? headerId
      : crypto.randomUUID();
  req.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);
  next();
}

export function securityHeadersMiddleware(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  if (env.isProduction) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    res.setHeader('X-Frame-Options', 'DENY');
  }
  next();
}

/**
 * Explicit CORS allowlist — never uses wildcard '*' with credentials.
 */
export function corsMiddleware(req: Request, res: Response, next: NextFunction): void {
  const origin = req.headers.origin;
  if (typeof origin === 'string' && env.allowedOrigins.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-CSRF-Token, Idempotency-Key');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  }

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
}

interface RateBucket {
  count: number;
  resetAt: number;
}

/** HMAC prevents offline guessing of low-entropy client IP addresses from stored bucket keys. */
export function createRateLimitKeyHash(
  namespace: string,
  clientAddress: string,
  secret: string = env.rateLimitHmacSecret,
): string {
  return crypto.createHmac('sha256', secret).update(namespace).update('\0').update(clientAddress).digest('hex');
}

function consumeMemoryRateLimit(
  buckets: Map<string, RateBucket>,
  key: string,
  now: number,
  windowMs: number,
): RateBucket {
  const existing = buckets.get(key);
  if (!existing || existing.resetAt <= now) {
    const bucket = { count: 1, resetAt: now + windowMs };
    buckets.set(key, bucket);
    if (buckets.size > 10_000) {
      for (const [storedKey, value] of buckets) {
        if (value.resetAt <= now) buckets.delete(storedKey);
      }
    }
    return bucket;
  }
  existing.count += 1;
  return existing;
}

/**
 * Shared fixed-window limiter.
 * PostgreSQL is the atomic shared store whenever DATABASE_URL is configured.
 * Memory is retained only for isolated demos/tests with no database configured.
 * A configured-but-unavailable database fails closed instead of silently weakening limits.
 */
export function createRateLimiter(options: {
  windowMs: number;
  maxRequests: number;
  namespace?: string;
}) {
  const namespace = options.namespace ?? 'default';
  // Isolated fallback buckets preserve test/demo isolation when no shared DB is configured.
  const memoryBuckets = new Map<string, RateBucket>();
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const now = Date.now();
    const clientAddress = req.ip || req.socket.remoteAddress || 'unknown';
    const keyHash = createRateLimitKeyHash(namespace, clientAddress);

    try {
      let count: number;
      let resetAt: number;

      if (isDatabaseConfigured()) {
        const result = await getAppPool().query<{
          request_count: number;
          reset_at: Date;
        }>(
          `INSERT INTO rate_limit_buckets (key_hash, request_count, reset_at, updated_at)
           VALUES ($1, 1, now() + ($2::bigint * interval '1 millisecond'), now())
           ON CONFLICT (key_hash) DO UPDATE
           SET request_count = CASE
                 WHEN rate_limit_buckets.reset_at <= now() THEN 1
                 ELSE rate_limit_buckets.request_count + 1
               END,
               reset_at = CASE
                 WHEN rate_limit_buckets.reset_at <= now()
                   THEN now() + ($2::bigint * interval '1 millisecond')
                 ELSE rate_limit_buckets.reset_at
               END,
               updated_at = now()
           RETURNING request_count, reset_at`,
          [keyHash, options.windowMs],
        );
        count = Number(result.rows[0].request_count);
        resetAt = new Date(result.rows[0].reset_at).getTime();

        // Opportunistic bounded cleanup avoids an unbounded table without a scheduler.
        if (Math.random() < 0.001) {
          await getAppPool().query(
            `DELETE FROM rate_limit_buckets
             WHERE ctid IN (
               SELECT ctid FROM rate_limit_buckets
               WHERE reset_at < now() - interval '1 hour'
               ORDER BY reset_at ASC
               LIMIT 500
             )`,
          );
        }
      } else {
        const bucket = consumeMemoryRateLimit(memoryBuckets, keyHash, now, options.windowMs);
        count = bucket.count;
        resetAt = bucket.resetAt;
      }

      if (count > options.maxRequests) {
        res.setHeader('Retry-After', String(Math.max(1, Math.ceil((resetAt - Date.now()) / 1000))));
        res.status(429).json({
          error: {
            code: 'RATE_LIMITED',
            message: 'Too many requests. Please slow down and try again shortly.',
            requestId: req.requestId,
          },
        });
        return;
      }
      next();
    } catch (error) {
      // Do not silently fall back to per-instance memory when shared storage was configured.
      if (isDatabaseConfigured()) {
        res.status(503).json({
          error: {
            code: 'RATE_LIMIT_STORE_UNAVAILABLE',
            message: 'Request protection is temporarily unavailable. Please retry shortly.',
            requestId: req.requestId,
          },
        });
        return;
      }
      next(error);
    }
  };
}
