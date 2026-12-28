import { Router, type RequestHandler } from 'express';
import { createRequireAuth, requireAnyPermission } from '../middleware/authContext.ts';
import { createRateLimiter } from '../middleware/security.ts';
import { AppError } from '../middleware/errorHandler.ts';
import { sha256Hex } from '../modules/security/crypto.ts';
import { listPrinterDriverCapabilities } from '../modules/printing/printerDrivers.ts';
import type { CatalogStore } from '../modules/catalog/store.ts';
import type { ApiSuccessEnvelope } from '../../shared/types/contracts.ts';
import {
  bridgeAckJobSchema,
  bridgeClaimJobsSchema,
  bridgeHealthReportSchema,
  cancelPrintJobSchema,
  createPrinterSchema,
  createReprintJobSchema,
  printJobListQuerySchema,
  registerPrintBridgeSchema,
  rotatePrintBridgeTokenSchema,
  updatePrinterSchema,
  uuidSchema,
} from '../../shared/validation/schemas.ts';

function ok<T>(requestId: string, data: T): ApiSuccessEnvelope<T> {
  return {
    data,
    meta: {
      requestId,
      timestamp: new Date().toISOString(),
    },
  };
}

function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  const match = authHeader.match(/^Bearer\s+(\S+)$/i);
  if (!match) return null;
  const token = match[1].trim();
  if (token.length < 16 || token.length > 256) return null;
  return token;
}

/**
 * Phase 6B — Local Print Bridge & Kitchen Printing API routes.
 *
 * Security guarantees:
 *  - Staff endpoints require authenticated server session + RBAC (`printers:manage` or `printers:reprint`).
 *  - Bridge device endpoints authenticate strictly via rotatable SHA-256 hashed Bearer device token
 *    (tenantId is resolved from the token record — NEVER from request body/query/headers).
 *  - Zero public QR routes expose bridge tokens, printer configuration, or print job queues.
 *  - Printing NEVER changes order status or payment status.
 */
export function createPhase6bPrintRouter(
  store: CatalogStore,
  options: { bridgePollMaxRequests?: number } = {},
) {
  const router = Router();
  const requireAuth = createRequireAuth(store);

  const bridgeLimiter = createRateLimiter({
    namespace: 'print-bridge-poll',
    windowMs: 60_000,
    maxRequests: options.bridgePollMaxRequests ?? 120,
  });

  const requirePrintBridgeAuth: RequestHandler = async (req, _res, next) => {
    try {
      const rawToken = extractBearerToken(req.headers.authorization);
      if (!rawToken) {
        throw new AppError(401, 'BRIDGE_AUTH_REQUIRED', 'Valid print bridge Bearer token required.');
      }
      const tokenHash = sha256Hex(rawToken);
      const auth = await store.authenticatePrintBridgeToken(tokenHash);
      if (!auth) {
        throw new AppError(
          401,
          'BRIDGE_TOKEN_INVALID',
          'Print bridge credential is invalid, expired, or revoked.',
        );
      }
      req.printBridge = {
        deviceId: auth.deviceId,
        tenantId: auth.tenantId,
        requestId: req.requestId,
      };
      next();
    } catch (err) {
      next(err);
    }
  };

  // ---------------------------------------------------------------------------
  // A. Driver Capabilities & Bridge Device Management (Staff RBAC)
  // ---------------------------------------------------------------------------
  router.get(
    '/printers/drivers',
    requireAuth,
    requireAnyPermission('printers:manage', 'printers:reprint'),
    (req, res) => {
      res.json(ok(req.requestId, listPrinterDriverCapabilities()));
    },
  );

  router.get(
    '/print-bridges',
    requireAuth,
    requireAnyPermission('printers:manage', 'printers:reprint'),
    async (req, res, next) => {
      try {
        const devices = await store.listPrintBridgeDevices(req.actor!);
        res.json(ok(req.requestId, devices));
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/print-bridges',
    requireAuth,
    requireAnyPermission('printers:manage'),
    async (req, res, next) => {
      try {
        const parsed = registerPrintBridgeSchema.parse(req.body ?? {});
        const provisioned = await store.registerPrintBridgeDevice(req.actor!, parsed);
        res.status(201).json(ok(req.requestId, provisioned));
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/print-bridges/:deviceId/rotate-token',
    requireAuth,
    requireAnyPermission('printers:manage'),
    async (req, res, next) => {
      try {
        const deviceId = uuidSchema.parse(req.params.deviceId);
        const parsed = rotatePrintBridgeTokenSchema.parse(req.body ?? {});
        const provisioned = await store.rotatePrintBridgeToken(
          req.actor!,
          deviceId,
          parsed.tokenTtlDays,
        );
        res.json(ok(req.requestId, provisioned));
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/print-bridges/:deviceId/revoke',
    requireAuth,
    requireAnyPermission('printers:manage'),
    async (req, res, next) => {
      try {
        const deviceId = uuidSchema.parse(req.params.deviceId);
        const revoked = await store.revokePrintBridgeDevice(req.actor!, deviceId);
        res.json(ok(req.requestId, revoked));
      } catch (err) {
        next(err);
      }
    },
  );

  // ---------------------------------------------------------------------------
  // B. Printer Configuration & Test Slips (Staff RBAC)
  // ---------------------------------------------------------------------------
  router.get(
    '/printers',
    requireAuth,
    requireAnyPermission('printers:manage', 'printers:reprint'),
    async (req, res, next) => {
      try {
        const printers = await store.listPrinters(req.actor!);
        res.json(ok(req.requestId, printers));
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/printers',
    requireAuth,
    requireAnyPermission('printers:manage'),
    async (req, res, next) => {
      try {
        const parsed = createPrinterSchema.parse(req.body ?? {});
        const printer = await store.createPrinter(req.actor!, parsed);
        res.status(201).json(ok(req.requestId, printer));
      } catch (err) {
        next(err);
      }
    },
  );

  router.patch(
    '/printers/:printerId',
    requireAuth,
    requireAnyPermission('printers:manage'),
    async (req, res, next) => {
      try {
        const printerId = uuidSchema.parse(req.params.printerId);
        const parsed = updatePrinterSchema.parse(req.body ?? {});
        const updated = await store.updatePrinter(req.actor!, printerId, parsed);
        res.json(ok(req.requestId, updated));
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/printers/:printerId/test-slip',
    requireAuth,
    requireAnyPermission('printers:manage'),
    async (req, res, next) => {
      try {
        const printerId = uuidSchema.parse(req.params.printerId);
        const job = await store.createPrinterTestSlipJob(req.actor!, printerId);
        res.status(201).json(ok(req.requestId, job));
      } catch (err) {
        next(err);
      }
    },
  );

  // ---------------------------------------------------------------------------
  // C. Print Jobs Queue, Reprint, Retry & Cancel (Staff RBAC)
  // ---------------------------------------------------------------------------
  router.get(
    '/print-jobs',
    requireAuth,
    requireAnyPermission('printers:manage', 'printers:reprint'),
    async (req, res, next) => {
      try {
        const query = printJobListQuerySchema.parse(req.query);
        const jobs = await store.listPrintJobs(req.actor!, query);
        res.json(ok(req.requestId, jobs));
      } catch (err) {
        next(err);
      }
    },
  );

  router.get(
    '/print-jobs/:jobId',
    requireAuth,
    requireAnyPermission('printers:manage', 'printers:reprint'),
    async (req, res, next) => {
      try {
        const jobId = uuidSchema.parse(req.params.jobId);
        const job = await store.getPrintJobById(req.actor!, jobId);
        res.json(ok(req.requestId, job));
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/print-jobs/reprint',
    requireAuth,
    requireAnyPermission('printers:reprint'),
    async (req, res, next) => {
      try {
        const parsed = createReprintJobSchema.parse(req.body ?? {});
        const result = await store.enqueueKitchenPrintJob(req.actor!, {
          orderId: parsed.orderId,
          printerId: parsed.printerId,
          idempotencyKey: parsed.idempotencyKey,
          reprint: true,
          reason: parsed.reason,
        });
        res.status(result.idempotentReplay ? 200 : 201).json(ok(req.requestId, result));
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/print-jobs/:jobId/retry',
    requireAuth,
    requireAnyPermission('printers:reprint'),
    async (req, res, next) => {
      try {
        const jobId = uuidSchema.parse(req.params.jobId);
        const job = await store.retryPrintJob(req.actor!, jobId);
        res.json(ok(req.requestId, job));
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/print-jobs/:jobId/cancel',
    requireAuth,
    requireAnyPermission('printers:manage'),
    async (req, res, next) => {
      try {
        const jobId = uuidSchema.parse(req.params.jobId);
        const parsed = cancelPrintJobSchema.parse(req.body ?? {});
        const job = await store.cancelPrintJob(req.actor!, jobId, parsed.reason);
        res.json(ok(req.requestId, job));
      } catch (err) {
        next(err);
      }
    },
  );

  // ---------------------------------------------------------------------------
  // D. Restaurant-Side Local Print Bridge Protocol (Bearer Device Token Auth ONLY)
  // ---------------------------------------------------------------------------
  router.post(
    '/print-bridge/health',
    bridgeLimiter,
    requirePrintBridgeAuth,
    async (req, res, next) => {
      try {
        const parsed = bridgeHealthReportSchema.parse(req.body ?? {});
        const device = await store.reportBridgeHealth(req.printBridge!, parsed);
        res.json(ok(req.requestId, device));
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/print-bridge/jobs/claim',
    bridgeLimiter,
    requirePrintBridgeAuth,
    async (req, res, next) => {
      try {
        const parsed = bridgeClaimJobsSchema.parse(req.body ?? {});
        const jobs = await store.claimPrintJobsForDevice(req.printBridge!, parsed.maxJobs);
        res.json(ok(req.requestId, jobs));
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/print-bridge/jobs/:jobId/ack',
    bridgeLimiter,
    requirePrintBridgeAuth,
    async (req, res, next) => {
      try {
        const jobId = uuidSchema.parse(req.params.jobId);
        const parsed = bridgeAckJobSchema.parse(req.body ?? {});
        const job = await store.acknowledgePrintJob(req.printBridge!, jobId, parsed);
        res.json(ok(req.requestId, job));
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}

declare global {
  namespace Express {
    interface Request {
      printBridge?: {
        deviceId: string;
        tenantId: string;
        requestId: string;
      };
    }
  }
}
