import { Router } from 'express';
import { createRequireAuth, requireAnyPermission } from '../middleware/authContext.ts';
import type { CatalogStore } from '../modules/catalog/store.ts';
import type { ApiSuccessEnvelope } from '../../shared/types/contracts.ts';
import {
  kdsListQuerySchema,
  kdsTicketActionSchema,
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

/**
 * Phase 6A — Tenant-scoped Kitchen Display System (KDS) API routes.
 * Security guarantees:
 *  - Every route requires authenticated server session (tenantId strictly from session, never request body/query).
 *  - GET routes require `kitchen:read` (OWNER, ADMIN, MANAGER, ORDER_MANAGER, CASHIER, WAITER, KITCHEN_STAFF).
 *  - Action mutations require `kitchen:update` (OWNER, ADMIN, MANAGER, KITCHEN_STAFF).
 *  - Strictly rejects client-supplied tenantId, status, payment fields, or timestamps via `.strict()`.
 *  - Only verified PAID / ACCEPTED / PREPARING / READY orders appear or accept KDS actions.
 *  - Never exposes payment secrets, provider IDs, session IDs, prices, or customer phone PII.
 *  - Zero printing / local print bridge endpoints in Phase 6A.
 */
export function createPhase6aKdsRouter(store: CatalogStore) {
  const router = Router();
  const requireAuth = createRequireAuth(store);

  router.get(
    '/kds/tickets',
    requireAuth,
    requireAnyPermission('kitchen:read'),
    async (req, res, next) => {
      try {
        const query = kdsListQuerySchema.parse(req.query);
        const board = await store.listKdsTickets(req.actor!, {
          stage: query.stage,
          includeReady: query.includeReady,
          limit: query.limit,
        });
        res.json(ok(req.requestId, board));
      } catch (err) {
        next(err);
      }
    },
  );

  router.get(
    '/kds/tickets/:orderId',
    requireAuth,
    requireAnyPermission('kitchen:read'),
    async (req, res, next) => {
      try {
        const orderId = uuidSchema.parse(req.params.orderId);
        const ticket = await store.getKdsTicketByOrderId(req.actor!, orderId);
        res.json(ok(req.requestId, ticket));
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/kds/tickets/:orderId/action',
    requireAuth,
    requireAnyPermission('kitchen:update'),
    async (req, res, next) => {
      try {
        const orderId = uuidSchema.parse(req.params.orderId);
        const input = kdsTicketActionSchema.parse(req.body ?? {});
        const updated = await store.transitionKdsTicket(req.actor!, orderId, input);
        if (input.action === 'ACCEPT') {
          try {
            await store.tryAutoEnqueueKitchenPrintJobOnAccept(req.actor!, orderId);
          } catch {
            // Printing is strictly decoupled: a missing/offline printer must NEVER fail KDS accept or mutate order/payment state.
          }
        }
        res.json(ok(req.requestId, updated));
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
