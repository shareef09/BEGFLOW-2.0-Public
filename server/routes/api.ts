import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { env } from '../config/env.ts';
import { getAppPool, isDatabaseConfigured } from '../db/tenantContext.ts';
import { evaluateDatabaseReadiness } from '../modules/health/readiness.ts';
import {
  generateOpaqueToken,
  signTableQrToken,
  verifyTableQrToken,
} from '../modules/security/crypto.ts';
import { CSRF_COOKIE_NAME } from '../middleware/csrf.ts';
import { createRateLimiter } from '../middleware/security.ts';
import { notFoundApiHandler } from '../middleware/errorHandler.ts';
import { computeGlobalOrderPricing } from '../../shared/money.ts';
import { currencyCodeSchema } from '../../shared/validation/schemas.ts';
import { PRINTER_TRANSPORTS } from '../../shared/constants/domain.ts';
import { getCatalogStore } from '../modules/catalog/factory.ts';
import { createPhase2Router } from './phase2Routes.ts';
import {
  createCashfreeWebhookHandler,
  createDefaultPaymentProviderRegistry,
  createMultiProviderWebhookHandler,
} from './phase5Routes.ts';
import type { ApiSuccessEnvelope, HealthReadinessResponse } from '../../shared/types/contracts.ts';

export const apiRouter = Router();

const standardLimiter = createRateLimiter({ namespace: 'api-standard', windowMs: 60_000, maxRequests: 120 });
const webhookLimiter = createRateLimiter({ namespace: 'payment-webhooks', windowMs: 60_000, maxRequests: 60 });

function ok<T>(requestId: string, data: T): ApiSuccessEnvelope<T> {
  return {
    data,
    meta: {
      requestId,
      timestamp: new Date().toISOString(),
    },
  };
}

apiRouter.use(standardLimiter);

const paymentRegistry = createDefaultPaymentProviderRegistry();

apiRouter.get('/health/live', (req, res) => {
  res.json(
    ok(req.requestId, {
      status: 'alive',
      phase: 'Step 5F: Global Multi-Provider Prepaid Payments',
    }),
  );
});

apiRouter.get('/health/ready', async (req, res) => {
  const providerSummary = paymentRegistry.healthSummary();
  const database = await evaluateDatabaseReadiness(isDatabaseConfigured(), async () => {
    await getAppPool().query('SELECT 1');
  });
  const payload: HealthReadinessResponse = {
    service: 'BEGFLOW 2.0 API',
    phase: 'Step 5F: Global Multi-Provider Prepaid Payments',
    status: database.reachable ? 'ok' : 'degraded',
    database: {
      ...database,
      engine: 'postgresql',
      rlsVerification: 'ci_verified',
    },
    payments: {
      provider: 'multi_provider',
      mode: 'prepaid_only',
      configured: providerSummary.some((p) => p.configured),
      env: env.cashfree.env,
      supportedCurrencies: env.cashfree.supportedCurrencies,
      providers: providerSummary,
    },
    printers: {
      architecture: 'local_print_bridge',
      transports: PRINTER_TRANSPORTS,
    },
    // Database backup creation and non-destructive validation are implemented; restore execution remains a separate controlled operation.
    backups: {
      status: env.backupConfigured ? 'configured' : 'not_configured',
      configured: env.backupConfigured,
      mode: env.backupStorageProvider,
      cloudProviderCommitted: false,
    },
    auth: {
      mechanism: 'http_only_secure_samesite_cookies',
      serverSideSessions: true,
      refreshTokenRotation: true,
      csrfProtection: true,
    },
  };

  res.status(database.reachable ? 200 : 503).json(ok(req.requestId, payload));
});

/**
 * Issues a fresh double-submit CSRF cookie (non-HttpOnly by design so SPA echoes it in X-CSRF-Token).
 * Session & refresh cookies in Phase 3 will ALWAYS be HttpOnly + Secure + SameSite.
 */
apiRouter.get('/auth/csrf', (req, res) => {
  const csrfToken = generateOpaqueToken(32);
  res.cookie(CSRF_COOKIE_NAME, csrfToken, {
    httpOnly: false,
    secure: env.cookieSecure,
    sameSite: 'lax',
    path: '/',
  });
  res.json(ok(req.requestId, { csrfToken }));
});

/**
 * Raw-body Cashfree webhook ingress (Phase 5 idempotent HMAC-SHA256 + S2S verification).
 * NO cookie auth / NO CSRF middleware — authenticated strictly by HMAC-SHA256 over timestamp + rawBody.
 */
const catalogStore = getCatalogStore();
apiRouter.post(
  '/webhooks/cashfree',
  webhookLimiter,
  createCashfreeWebhookHandler(catalogStore, { providerRegistry: paymentRegistry }),
);
apiRouter.post(
  '/webhooks/:provider',
  webhookLimiter,
  createMultiProviderWebhookHandler(catalogStore, { providerRegistry: paymentRegistry }),
);

const pricingPreviewItemSchema = z
  .object({
    unitPriceMinor: z.number().int().min(0).max(100_000_000).optional(),
    unitPricePaise: z.number().int().min(0).max(100_000_000).optional(),
    quantity: z.number().int().min(1).max(100),
    taxRateBps: z.number().int().min(0).max(10000),
  })
  .refine((item) => item.unitPriceMinor !== undefined || item.unitPricePaise !== undefined, {
    message: 'Each item must include unitPriceMinor or unitPricePaise',
  });

const pricingPreviewSchema = z.object({
  currencyCode: currencyCodeSchema.optional(),
  taxInclusive: z.boolean().optional(),
  splitTaxEvenly: z.boolean().optional(),
  items: z.array(pricingPreviewItemSchema).min(1).max(50),
});

/**
 * Stateless integer minor-unit global tax pricing verification endpoint (no DB needed).
 * Backward compatible with legacy Phase 1 `unitPricePaise` INR/GST payloads.
 */
apiRouter.post('/foundation/pricing-preview', (req, res, next) => {
  try {
    const parsed = pricingPreviewSchema.parse(req.body);
    const currencyCode = parsed.currencyCode ?? null;
    const taxInclusive = parsed.taxInclusive ?? false;
    const splitTaxEvenly =
      parsed.splitTaxEvenly ?? (!currencyCode || currencyCode === 'INR');

    const globalResult = computeGlobalOrderPricing(
      parsed.items.map((item) => ({
        unitPriceMinor: item.unitPriceMinor ?? item.unitPricePaise ?? 0,
        quantity: item.quantity,
        taxRateBps: item.taxRateBps,
      })),
      {
        currencyCode,
        taxInclusive,
        splitTaxEvenly,
      },
    );

    res.json(
      ok(req.requestId, {
        ...globalResult,
        // Legacy Phase 1 response fields preserved for backward compatibility
        subtotalPaise: globalResult.netSubtotalMinor,
        totalTaxPaise: globalResult.totalTaxMinor,
        cgstPaise: globalResult.primaryTaxMinor,
        sgstPaise: globalResult.secondaryTaxMinor,
        totalPaise: globalResult.totalMinor,
        lines: globalResult.lines.map((line) => ({
          ...line,
          unitPricePaise: line.unitPriceMinor,
          lineSubtotalPaise: line.lineNetMinor,
          lineTaxPaise: line.lineTaxMinor,
          lineTotalPaise: line.lineTotalMinor,
        })),
      }),
    );
  } catch (err) {
    next(err);
  }
});

const qrTestSchema = z.object({
  tenantId: z.string().uuid(),
  tableId: z.string().uuid(),
  qrVersion: z.number().int().min(1).max(9999).default(1),
});

// Isolated ephemeral key used strictly by the non-production QR format demo endpoint.
// Never uses env.qrSigningSecret so sample tokens can never verify against real tables.
const sampleDemoQrSecret = crypto.randomBytes(32).toString('base64url');

/**
 * Stateless signed QR generation & tamper-check demo (non-production only).
 * Uses an isolated ephemeral key so callers cannot forge valid restaurant table QR tokens.
 */
apiRouter.post('/foundation/qr-sample', (req, res, next) => {
  try {
    if (env.isProduction) {
      res.status(404).json({
        error: {
          code: 'NOT_FOUND',
          message: 'Endpoint unavailable.',
          requestId: req.requestId,
        },
      });
      return;
    }
    const parsed = qrTestSchema.parse(req.body);
    const token = signTableQrToken(
      {
        kid: 'demo-ephemeral',
        tenantId: parsed.tenantId,
        tableId: parsed.tableId,
        qrVersion: parsed.qrVersion,
        issuedAt: Math.floor(Date.now() / 1000),
      },
      sampleDemoQrSecret,
    );
    const verified = verifyTableQrToken(token, sampleDemoQrSecret);
    res.json(ok(req.requestId, { token, verified, demoOnly: true }));
  } catch (err) {
    next(err);
  }
});

apiRouter.use(createPhase2Router(catalogStore, { providerRegistry: paymentRegistry }));

apiRouter.use(notFoundApiHandler);
