import { Router } from 'express';
import { env } from '../config/env.ts';
import { createRequireAuth, requireAnyPermission } from '../middleware/authContext.ts';
import { createRateLimiter } from '../middleware/security.ts';
import { verifyTableQrToken } from '../modules/security/crypto.ts';
import type { CatalogStore } from '../modules/catalog/store.ts';
import type { ApiSuccessEnvelope } from '../../shared/types/contracts.ts';
import {
  createAddonSchema,
  createPublicQrOrderSchema,
  createVariantSchema,
  orderListQuerySchema,
  publicCartQuoteSchema,
  updateAddonSchema,
  updateOrderStatusSchema,
  updateVariantSchema,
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

export interface Phase4RouterOptions {
  publicOrderMaxRequests?: number;
}

export function createPhase4Router(store: CatalogStore, options: Phase4RouterOptions = {}) {
  const router = Router();
  const requireAuth = createRequireAuth(store);

  const publicOrderLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: options.publicOrderMaxRequests ?? 30,
  });

  function verifyQrOrRespond(
    tokenRaw: string,
    requestId: string,
    res: import('express').Response,
  ): { tenantId: string; tableId: string; qrVersion: number } | null {
    const verified = verifyTableQrToken(tokenRaw, env.qrSigningSecret);
    if (!verified.valid) {
      res.status(403).json({
        error: {
          code: 'INVALID_QR_TOKEN',
          message: 'This table QR code could not be verified.',
          requestId,
        },
      });
      return null;
    }
    return {
      tenantId: verified.payload.tenantId,
      tableId: verified.payload.tableId,
      qrVersion: verified.payload.qrVersion,
    };
  }

  // ---------------------------------------------------------------------------
  // A. Public Customer QR Cart Quote & Prepaid Order Creation (Zero Manual Table Entry)
  // ---------------------------------------------------------------------------
  router.post('/public/qr/:token/cart/quote', publicOrderLimiter, async (req, res, next) => {
    try {
      const verified = verifyQrOrRespond(String(req.params.token ?? ''), req.requestId, res);
      if (!verified) return;

      const parsed = publicCartQuoteSchema.parse(req.body);
      const quote = await store.quotePublicQrOrder(verified, parsed.items);
      res.json(ok(req.requestId, quote));
    } catch (err) {
      next(err);
    }
  });

  router.post('/public/qr/:token/orders', publicOrderLimiter, async (req, res, next) => {
    try {
      const verified = verifyQrOrRespond(String(req.params.token ?? ''), req.requestId, res);
      if (!verified) return;

      const parsed = createPublicQrOrderSchema.parse(req.body);
      const result = await store.createPublicQrOrder(verified, {
        ...parsed,
        requestId: req.requestId,
      });

      res.status(result.idempotentReplay ? 200 : 201).json(ok(req.requestId, result));
    } catch (err) {
      next(err);
    }
  });

  router.get('/public/qr/:token/orders/:orderId', publicOrderLimiter, async (req, res, next) => {
    try {
      const verified = verifyQrOrRespond(String(req.params.token ?? ''), req.requestId, res);
      if (!verified) return;

      const orderId = uuidSchema.parse(req.params.orderId);
      const order = await store.getPublicQrOrderStatus(verified, orderId);
      res.json(ok(req.requestId, order));
    } catch (err) {
      next(err);
    }
  });

  // ---------------------------------------------------------------------------
  // B. Tenant-Scoped Menu Item Variants & Add-ons CRUD (Step 4B, RBAC: menu:manage)
  // ---------------------------------------------------------------------------
  router.get(
    '/menu/items/:itemId/variants',
    requireAuth,
    requireAnyPermission('menu:manage', 'menu:stock:toggle'),
    async (req, res, next) => {
      try {
        const itemId = uuidSchema.parse(req.params.itemId);
        const variants = await store.listItemVariants(req.actor!, itemId);
        res.json(ok(req.requestId, variants));
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/menu/items/:itemId/variants',
    requireAuth,
    requireAnyPermission('menu:manage'),
    async (req, res, next) => {
      try {
        const itemId = uuidSchema.parse(req.params.itemId);
        const input = createVariantSchema.parse(req.body);
        const created = await store.createItemVariant(req.actor!, itemId, input);
        res.status(201).json(ok(req.requestId, created));
      } catch (err) {
        next(err);
      }
    },
  );

  router.patch(
    '/menu/items/:itemId/variants/:variantId',
    requireAuth,
    requireAnyPermission('menu:manage'),
    async (req, res, next) => {
      try {
        const itemId = uuidSchema.parse(req.params.itemId);
        const variantId = uuidSchema.parse(req.params.variantId);
        const input = updateVariantSchema.parse(req.body);
        const updated = await store.updateItemVariant(req.actor!, itemId, variantId, input);
        res.json(ok(req.requestId, updated));
      } catch (err) {
        next(err);
      }
    },
  );

  router.delete(
    '/menu/items/:itemId/variants/:variantId',
    requireAuth,
    requireAnyPermission('menu:manage'),
    async (req, res, next) => {
      try {
        const itemId = uuidSchema.parse(req.params.itemId);
        const variantId = uuidSchema.parse(req.params.variantId);
        const result = await store.deleteItemVariant(req.actor!, itemId, variantId);
        res.json(ok(req.requestId, result));
      } catch (err) {
        next(err);
      }
    },
  );

  router.get(
    '/menu/items/:itemId/addons',
    requireAuth,
    requireAnyPermission('menu:manage', 'menu:stock:toggle'),
    async (req, res, next) => {
      try {
        const itemId = uuidSchema.parse(req.params.itemId);
        const addons = await store.listItemAddons(req.actor!, itemId);
        res.json(ok(req.requestId, addons));
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/menu/items/:itemId/addons',
    requireAuth,
    requireAnyPermission('menu:manage'),
    async (req, res, next) => {
      try {
        const itemId = uuidSchema.parse(req.params.itemId);
        const input = createAddonSchema.parse(req.body);
        const created = await store.createItemAddon(req.actor!, itemId, input);
        res.status(201).json(ok(req.requestId, created));
      } catch (err) {
        next(err);
      }
    },
  );

  router.patch(
    '/menu/items/:itemId/addons/:addonId',
    requireAuth,
    requireAnyPermission('menu:manage'),
    async (req, res, next) => {
      try {
        const itemId = uuidSchema.parse(req.params.itemId);
        const addonId = uuidSchema.parse(req.params.addonId);
        const input = updateAddonSchema.parse(req.body);
        const updated = await store.updateItemAddon(req.actor!, itemId, addonId, input);
        res.json(ok(req.requestId, updated));
      } catch (err) {
        next(err);
      }
    },
  );

  router.delete(
    '/menu/items/:itemId/addons/:addonId',
    requireAuth,
    requireAnyPermission('menu:manage'),
    async (req, res, next) => {
      try {
        const itemId = uuidSchema.parse(req.params.itemId);
        const addonId = uuidSchema.parse(req.params.addonId);
        const result = await store.deleteItemAddon(req.actor!, itemId, addonId);
        res.json(ok(req.requestId, result));
      } catch (err) {
        next(err);
      }
    },
  );

  // ---------------------------------------------------------------------------
  // C. Tenant-Scoped Staff Order Reads & Validated Status Transitions
  // ---------------------------------------------------------------------------
  router.get(
    '/orders',
    requireAuth,
    requireAnyPermission('orders:read'),
    async (req, res, next) => {
      try {
        const query = orderListQuerySchema.parse(req.query);
        const orders = await store.listOrders(req.actor!, query);
        res.json(ok(req.requestId, orders));
      } catch (err) {
        next(err);
      }
    },
  );

  router.get(
    '/orders/:orderId',
    requireAuth,
    requireAnyPermission('orders:read'),
    async (req, res, next) => {
      try {
        const orderId = uuidSchema.parse(req.params.orderId);
        const order = await store.getOrderById(req.actor!, orderId);
        res.json(ok(req.requestId, order));
      } catch (err) {
        next(err);
      }
    },
  );

  router.patch(
    '/orders/:orderId/status',
    requireAuth,
    requireAnyPermission('orders:read'),
    async (req, res, next) => {
      try {
        const orderId = uuidSchema.parse(req.params.orderId);
        const input = updateOrderStatusSchema.parse(req.body);
        const updated = await store.transitionOrderStatus(req.actor!, orderId, input);
        res.json(ok(req.requestId, updated));
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
