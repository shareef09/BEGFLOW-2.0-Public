import { Router } from 'express';
import { z } from 'zod';
import { env } from '../config/env.ts';
import {
  clearSessionCookies,
  createRequireAuth,
  isAllowedOriginHeader,
  issueSessionCookies,
  requireAnyPermission,
} from '../middleware/authContext.ts';
import { SESSION_COOKIE_NAME } from '../middleware/csrf.ts';
import { createRateLimiter } from '../middleware/security.ts';
import { AppError } from '../middleware/errorHandler.ts';
import { sha256Hex, verifyTableQrToken } from '../modules/security/crypto.ts';
import { hashPassword } from '../modules/security/password.ts';
import { buildTableQrBundle } from '../modules/catalog/qrService.ts';
import type { CatalogStore } from '../modules/catalog/store.ts';
import { createPhase3Router } from './phase3Routes.ts';
import { createPhase4Router } from './phase4Routes.ts';
import { createPhase5Router } from './phase5Routes.ts';
import { createPhase6aKdsRouter } from './phase6aKdsRoutes.ts';
import { createPhase6bPrintRouter } from './phase6bPrintRoutes.ts';
import type { PaymentProviderRegistry } from '../modules/payments/providerRegistry.ts';
import { ROLE_KEYS, ROLE_PERMISSION_MATRIX } from '../../shared/constants/domain.ts';
import type {
  ActiveSessionDto,
  ApiSuccessEnvelope,
  PaymentProviderAdapter,
} from '../../shared/types/contracts.ts';
import {
  createCategorySchema,
  createMenuItemSchema,
  createTableSchema,
  onboardRestaurantSchema,
  reorderIdsSchema,
  toggleAvailabilitySchema,
  updateCategorySchema,
  updateMenuItemSchema,
  updateRestaurantProfileSchema,
  updateRestaurantStatusSchema,
  updateTableSchema,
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

export interface Phase2RouterOptions {
  publicQrMaxRequests?: number;
  publicOrderMaxRequests?: number;
  onboardingMaxRequests?: number;
  loginMaxRequests?: number;
  resetMaxRequests?: number;
  paymentAdapter?: PaymentProviderAdapter;
  providerRegistry?: PaymentProviderRegistry;
  webhookSecret?: string;
  webhookSecrets?: Record<string, string>;
  bridgePollMaxRequests?: number;
}

export function createPhase2Router(store: CatalogStore, options: Phase2RouterOptions = {}) {
  const router = Router();
  const requireAuth = createRequireAuth(store);

  const onboardingLimiter = createRateLimiter({
    namespace: 'restaurant-onboarding',
    windowMs: 60_000,
    maxRequests: options.onboardingMaxRequests ?? 15,
  });
  const publicQrLimiter = createRateLimiter({
    namespace: 'public-qr-menu',
    windowMs: 60_000,
    maxRequests: options.publicQrMaxRequests ?? 40,
  });

  // ---------------------------------------------------------------------------
  // A. Public Restaurant Onboarding & Session Lifecycle
  // ---------------------------------------------------------------------------
  router.post('/restaurants/onboard', onboardingLimiter, async (req, res, next) => {
    try {
      if (!isAllowedOriginHeader(req)) {
        throw new AppError(403, 'INVALID_ORIGIN', 'Request origin is not permitted.');
      }
      const parsed = onboardRestaurantSchema.parse(req.body);
      const { ownerPassword, ...rest } = parsed;
      const ownerPasswordHash = await hashPassword(ownerPassword);
      const created = await store.onboardRestaurant({
        ...rest,
        ownerPasswordHash,
        requestId: req.requestId,
      });

      const { session, csrfToken } = await issueSessionCookies(req, res, store, {
        userId: created.ownerUser.id,
        tenantId: created.restaurant.id,
        role: 'OWNER',
      });

      const sessionDto: ActiveSessionDto = {
        sessionId: session.id,
        userId: session.userId,
        userEmail: session.userEmail,
        userName: session.userName,
        membershipId: session.membershipId,
        tenantId: session.tenantId,
        tenantSlug: session.tenantSlug,
        role: session.role,
        permissions: ROLE_PERMISSION_MATRIX[session.role],
        csrfToken,
        persistenceMode: store.mode,
        expiresAt: session.expiresAt,
      };

      res.status(201).json(ok(req.requestId, { restaurant: created.restaurant, session: sessionDto }));
    } catch (err) {
      next(err);
    }
  });

  router.get('/auth/me', requireAuth, (req, res) => {
    const s = req.authSession!;
    const csrfCookie =
      typeof req.cookies?.begflow_csrf === 'string' ? req.cookies.begflow_csrf : '';
    const sessionDto: ActiveSessionDto = {
      sessionId: s.id,
      userId: s.userId,
      userEmail: s.userEmail,
      userName: s.userName,
      membershipId: s.membershipId,
      tenantId: s.tenantId,
      tenantSlug: s.tenantSlug,
      role: s.role,
      permissions: ROLE_PERMISSION_MATRIX[s.role],
      csrfToken: csrfCookie,
      persistenceMode: store.mode,
      expiresAt: s.expiresAt,
    };
    res.json(ok(req.requestId, sessionDto));
  });

  router.post('/auth/logout', requireAuth, async (req, res, next) => {
    try {
      const rawToken = req.cookies?.[SESSION_COOKIE_NAME];
      if (typeof rawToken === 'string') {
        await store.revokeSessionByTokenHash(sha256Hex(rawToken));
      }
      clearSessionCookies(req, res);
      res.json(ok(req.requestId, { loggedOut: true }));
    } catch (err) {
      next(err);
    }
  });

  // Dev-only role switcher for testing RBAC matrix in preview WITHOUT PostgreSQL.
  // Strictly requires an active authenticated session on the same tenant (cannot hop tenants!)
  // and is disabled in production and whenever real PostgreSQL is connected.
  const devRoleSchema = z
    .object({
      role: z.enum(ROLE_KEYS).refine((r) => r !== 'SUPER_ADMIN', {
        message: 'SUPER_ADMIN role cannot be assumed via tenant switcher',
      }),
    })
    .strict();

  router.post('/auth/dev-role-session', requireAuth, async (req, res, next) => {
    try {
      if (env.isProduction || store.mode === 'postgresql') {
        throw new AppError(404, 'NOT_FOUND', 'Endpoint unavailable.');
      }
      const parsed = devRoleSchema.parse(req.body);
      const actor = req.actor!;
      const devMember = await store.createDevRoleMembership(
        actor.tenantId,
        parsed.role as Exclude<(typeof ROLE_KEYS)[number], 'SUPER_ADMIN'>,
      );
      const { session, csrfToken } = await issueSessionCookies(req, res, store, {
        userId: devMember.userId,
        tenantId: actor.tenantId,
        role: parsed.role,
      });

      const sessionDto: ActiveSessionDto = {
        sessionId: session.id,
        userId: session.userId,
        userEmail: session.userEmail,
        userName: session.userName,
        membershipId: session.membershipId,
        tenantId: session.tenantId,
        tenantSlug: session.tenantSlug,
        role: session.role,
        permissions: ROLE_PERMISSION_MATRIX[session.role],
        csrfToken,
        persistenceMode: store.mode,
        expiresAt: session.expiresAt,
      };
      res.json(ok(req.requestId, sessionDto));
    } catch (err) {
      next(err);
    }
  });

  // ---------------------------------------------------------------------------
  // B. Restaurant Profile & Settings (Tenant strictly from verified session!)
  // ---------------------------------------------------------------------------
  router.get(
    '/restaurant/profile',
    requireAuth,
    requireAnyPermission('orders:read', 'tenant:settings:manage', 'kitchen:read'),
    async (req, res, next) => {
      try {
        const profile = await store.getRestaurantProfile(req.actor!);
        res.json(ok(req.requestId, profile));
      } catch (err) {
        next(err);
      }
    },
  );

  router.patch(
    '/restaurant/profile',
    requireAuth,
    requireAnyPermission('tenant:settings:manage'),
    async (req, res, next) => {
      try {
        const parsed = updateRestaurantProfileSchema.parse(req.body);
        const updated = await store.updateRestaurantProfile(req.actor!, parsed);
        res.json(ok(req.requestId, updated));
      } catch (err) {
        next(err);
      }
    },
  );

  router.patch(
    '/restaurant/status',
    requireAuth,
    requireAnyPermission('tenant:settings:manage'),
    async (req, res, next) => {
      try {
        const parsed = updateRestaurantStatusSchema.parse(req.body);
        const updated = await store.setRestaurantActiveStatus(
          req.actor!,
          parsed.isActive,
          parsed.reason,
        );
        res.json(ok(req.requestId, updated));
      } catch (err) {
        next(err);
      }
    },
  );

  router.get(
    '/restaurant/audit-logs',
    requireAuth,
    requireAnyPermission('audit:read'),
    async (req, res, next) => {
      try {
        const limitRaw = Number(req.query.limit ?? 50);
        const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.trunc(limitRaw), 1), 200) : 50;
        const logs = await store.listAuditLogs(req.actor!, limit);
        res.json(ok(req.requestId, logs));
      } catch (err) {
        next(err);
      }
    },
  );

  // ---------------------------------------------------------------------------
  // C. Menu Categories Management
  // ---------------------------------------------------------------------------
  router.get(
    '/menu/categories',
    requireAuth,
    requireAnyPermission('menu:manage', 'menu:stock:toggle', 'orders:read'),
    async (req, res, next) => {
      try {
        const includeArchived = req.query.includeArchived === 'true';
        const categories = await store.listCategories(req.actor!, includeArchived);
        res.json(ok(req.requestId, categories));
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/menu/categories',
    requireAuth,
    requireAnyPermission('menu:manage'),
    async (req, res, next) => {
      try {
        const parsed = createCategorySchema.parse(req.body);
        const category = await store.createCategory(req.actor!, parsed);
        res.status(201).json(ok(req.requestId, category));
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/menu/categories/reorder',
    requireAuth,
    requireAnyPermission('menu:manage'),
    async (req, res, next) => {
      try {
        const parsed = reorderIdsSchema.parse(req.body);
        const categories = await store.reorderCategories(req.actor!, parsed.orderedIds);
        res.json(ok(req.requestId, categories));
      } catch (err) {
        next(err);
      }
    },
  );

  router.patch(
    '/menu/categories/:categoryId',
    requireAuth,
    requireAnyPermission('menu:manage'),
    async (req, res, next) => {
      try {
        const categoryId = uuidSchema.parse(req.params.categoryId);
        const parsed = updateCategorySchema.parse(req.body);
        const category = await store.updateCategory(req.actor!, categoryId, parsed);
        res.json(ok(req.requestId, category));
      } catch (err) {
        next(err);
      }
    },
  );

  router.delete(
    '/menu/categories/:categoryId',
    requireAuth,
    requireAnyPermission('menu:manage'),
    async (req, res, next) => {
      try {
        const categoryId = uuidSchema.parse(req.params.categoryId);
        const result = await store.deleteOrArchiveCategory(req.actor!, categoryId);
        res.json(ok(req.requestId, result));
      } catch (err) {
        next(err);
      }
    },
  );

  // ---------------------------------------------------------------------------
  // D. Menu Items Management
  // ---------------------------------------------------------------------------
  router.get(
    '/menu/items',
    requireAuth,
    requireAnyPermission('menu:manage', 'menu:stock:toggle', 'orders:read'),
    async (req, res, next) => {
      try {
        const includeArchived = req.query.includeArchived === 'true';
        const categoryId =
          typeof req.query.categoryId === 'string' && req.query.categoryId.length > 0
            ? uuidSchema.parse(req.query.categoryId)
            : undefined;
        const items = await store.listMenuItems(req.actor!, { categoryId, includeArchived });
        res.json(ok(req.requestId, items));
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/menu/items',
    requireAuth,
    requireAnyPermission('menu:manage'),
    async (req, res, next) => {
      try {
        const parsed = createMenuItemSchema.parse(req.body);
        const item = await store.createMenuItem(req.actor!, parsed);
        res.status(201).json(ok(req.requestId, item));
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/menu/items/reorder',
    requireAuth,
    requireAnyPermission('menu:manage'),
    async (req, res, next) => {
      try {
        const parsed = reorderIdsSchema.parse(req.body);
        const items = await store.reorderMenuItems(req.actor!, parsed.orderedIds);
        res.json(ok(req.requestId, items));
      } catch (err) {
        next(err);
      }
    },
  );

  router.patch(
    '/menu/items/:itemId',
    requireAuth,
    requireAnyPermission('menu:manage'),
    async (req, res, next) => {
      try {
        const itemId = uuidSchema.parse(req.params.itemId);
        const parsed = updateMenuItemSchema.parse(req.body);
        const item = await store.updateMenuItem(req.actor!, itemId, parsed);
        res.json(ok(req.requestId, item));
      } catch (err) {
        next(err);
      }
    },
  );

  router.patch(
    '/menu/items/:itemId/availability',
    requireAuth,
    requireAnyPermission('menu:stock:toggle'),
    async (req, res, next) => {
      try {
        const itemId = uuidSchema.parse(req.params.itemId);
        const parsed = toggleAvailabilitySchema.parse(req.body);
        const item = await store.setMenuItemAvailability(req.actor!, itemId, parsed.isAvailable);
        res.json(ok(req.requestId, item));
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/menu/items/:itemId/archive',
    requireAuth,
    requireAnyPermission('menu:manage'),
    async (req, res, next) => {
      try {
        const itemId = uuidSchema.parse(req.params.itemId);
        const item = await store.archiveMenuItem(req.actor!, itemId);
        res.json(ok(req.requestId, item));
      } catch (err) {
        next(err);
      }
    },
  );

  // ---------------------------------------------------------------------------
  // E. Table Management & Cryptographically Signed QR Lifecycle
  // ---------------------------------------------------------------------------
  router.get(
    '/tables',
    requireAuth,
    requireAnyPermission('tables:manage', 'orders:read'),
    async (req, res, next) => {
      try {
        const tables = await store.listTables(req.actor!);
        res.json(ok(req.requestId, tables));
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/tables',
    requireAuth,
    requireAnyPermission('tables:manage'),
    async (req, res, next) => {
      try {
        const parsed = createTableSchema.parse(req.body);
        const table = await store.createTable(req.actor!, parsed);
        const qr = await buildTableQrBundle(table, req.authSession!.tenantSlug);
        res.status(201).json(ok(req.requestId, qr));
      } catch (err) {
        next(err);
      }
    },
  );

  router.patch(
    '/tables/:tableId',
    requireAuth,
    requireAnyPermission('tables:manage'),
    async (req, res, next) => {
      try {
        const tableId = uuidSchema.parse(req.params.tableId);
        const parsed = updateTableSchema.parse(req.body);
        const table = await store.updateTable(req.actor!, tableId, parsed);
        res.json(ok(req.requestId, table));
      } catch (err) {
        next(err);
      }
    },
  );

  router.get(
    '/tables/:tableId/qr',
    requireAuth,
    requireAnyPermission('tables:manage'),
    async (req, res, next) => {
      try {
        const tableId = uuidSchema.parse(req.params.tableId);
        const table = await store.getTable(req.actor!, tableId);
        if (table.qrRevokedAt !== null) {
          throw new AppError(
            409,
            'QR_REVOKED',
            'This table QR code is revoked. Regenerate a new QR token to reactivate.',
          );
        }
        const qr = await buildTableQrBundle(table, req.authSession!.tenantSlug);
        res.json(ok(req.requestId, qr));
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/tables/:tableId/qr/rotate',
    requireAuth,
    requireAnyPermission('tables:qr:rotate'),
    async (req, res, next) => {
      try {
        const tableId = uuidSchema.parse(req.params.tableId);
        const table = await store.rotateTableQr(req.actor!, tableId);
        const qr = await buildTableQrBundle(table, req.authSession!.tenantSlug);
        res.json(ok(req.requestId, qr));
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/tables/:tableId/qr/revoke',
    requireAuth,
    requireAnyPermission('tables:qr:rotate'),
    async (req, res, next) => {
      try {
        const tableId = uuidSchema.parse(req.params.tableId);
        const table = await store.revokeTableQr(req.actor!, tableId);
        res.json(ok(req.requestId, table));
      } catch (err) {
        next(err);
      }
    },
  );

  // ---------------------------------------------------------------------------
  // F. Public Customer QR Menu Access (Rate-Limited; ZERO manual table input!)
  // ---------------------------------------------------------------------------
  router.get('/public/qr/:token/menu', publicQrLimiter, async (req, res, next) => {
    try {
      const token = String(req.params.token ?? '');
      const verified = verifyTableQrToken(token, env.qrSigningSecret);
      if (!verified.valid) {
        res.status(403).json({
          error: {
            code: 'INVALID_QR_TOKEN',
            message: 'This table QR code could not be verified.',
            requestId: req.requestId,
          },
        });
        return;
      }

      const menu = await store.getPublicMenuByVerifiedQr({
        tenantId: verified.payload.tenantId,
        tableId: verified.payload.tableId,
        qrVersion: verified.payload.qrVersion,
      });

      res.json(ok(req.requestId, menu));
    } catch (err) {
      next(err);
    }
  });

  router.use(
    createPhase3Router(store, {
      loginMaxRequests: options.loginMaxRequests,
      resetMaxRequests: options.resetMaxRequests,
    }),
  );

  router.use(
    createPhase4Router(store, {
      publicOrderMaxRequests: options.publicOrderMaxRequests,
    }),
  );

  router.use(
    createPhase5Router(store, {
      paymentAdapter: options.paymentAdapter,
      providerRegistry: options.providerRegistry,
      webhookSecret: options.webhookSecret,
      webhookSecrets: options.webhookSecrets,
      publicOrderMaxRequests: options.publicOrderMaxRequests,
    }),
  );

  router.use(createPhase6aKdsRouter(store));
  router.use(
    createPhase6bPrintRouter(store, {
      bridgePollMaxRequests: options.bridgePollMaxRequests,
    }),
  );

  return router;
}
