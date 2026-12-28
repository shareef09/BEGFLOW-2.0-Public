import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  buildKotNumber,
  computeKdsTiming,
  getKdsActionRule,
  isKdsEligibleOrderStatus,
  KDS_VISIBLE_ORDER_STATUSES,
  mapOrderStatusToKdsStage,
  mapOrderStatusToTicketDbStatus,
} from '../../server/modules/kds/kdsState.ts';
import {
  kdsListQuerySchema,
  kdsTicketActionSchema,
} from '../../shared/validation/schemas.ts';
import {
  hasPermission,
  ORDER_STATUSES,
} from '../../shared/constants/domain.ts';

describe('BEGFLOW 2.0 — Phase 6A KDS Unit Tests', () => {
  it('allows only verified PAID / ACCEPTED / PREPARING / READY orders into KDS', () => {
    assert.deepEqual([...KDS_VISIBLE_ORDER_STATUSES], ['PAID', 'ACCEPTED', 'PREPARING', 'READY']);
    for (const status of ORDER_STATUSES) {
      const expected =
        status === 'PAID' ||
        status === 'ACCEPTED' ||
        status === 'PREPARING' ||
        status === 'READY';
      assert.equal(
        isKdsEligibleOrderStatus(status),
        expected,
        `Unexpected KDS eligibility for order status ${status}`,
      );
    }

    // Explicitly verify unpaid/terminal statuses never enter kitchen preparation.
    for (const blocked of [
      'PAYMENT_PENDING',
      'PAYMENT_FAILED',
      'PAYMENT_EXPIRED',
      'SERVED',
      'COMPLETED',
      'CANCELLED',
      'REFUNDED',
    ] as const) {
      assert.equal(isKdsEligibleOrderStatus(blocked), false);
    }
  });

  it('maps order statuses cleanly to KDS display stages and DB kitchen_tickets statuses', () => {
    assert.equal(mapOrderStatusToKdsStage('PAID'), 'NEW');
    assert.equal(mapOrderStatusToKdsStage('ACCEPTED'), 'ACCEPTED');
    assert.equal(mapOrderStatusToKdsStage('PREPARING'), 'PREPARING');
    assert.equal(mapOrderStatusToKdsStage('READY'), 'READY');

    assert.equal(mapOrderStatusToTicketDbStatus('PAID'), 'QUEUED');
    assert.equal(mapOrderStatusToTicketDbStatus('ACCEPTED'), 'QUEUED');
    assert.equal(mapOrderStatusToTicketDbStatus('PREPARING'), 'PREPARING');
    assert.equal(mapOrderStatusToTicketDbStatus('READY'), 'READY');
    assert.equal(mapOrderStatusToTicketDbStatus('SERVED'), 'BUMPED');
    assert.equal(mapOrderStatusToTicketDbStatus('COMPLETED'), 'BUMPED');
    assert.equal(mapOrderStatusToTicketDbStatus('CANCELLED'), 'BUMPED');
  });

  it('enforces strict sequential KDS action transition rules and audit actions', () => {
    assert.deepEqual(
      {
        from: getKdsActionRule('ACCEPT').requiredFromStatus,
        to: getKdsActionRule('ACCEPT').targetOrderStatus,
        db: getKdsActionRule('ACCEPT').targetTicketStatus,
        audit: getKdsActionRule('ACCEPT').auditAction,
      },
      {
        from: 'PAID',
        to: 'ACCEPTED',
        db: 'QUEUED',
        audit: 'KDS_TICKET_ACCEPTED',
      },
    );
    assert.deepEqual(
      {
        from: getKdsActionRule('START_PREPARING').requiredFromStatus,
        to: getKdsActionRule('START_PREPARING').targetOrderStatus,
        db: getKdsActionRule('START_PREPARING').targetTicketStatus,
        audit: getKdsActionRule('START_PREPARING').auditAction,
      },
      {
        from: 'ACCEPTED',
        to: 'PREPARING',
        db: 'PREPARING',
        audit: 'KDS_TICKET_PREPARING',
      },
    );
    assert.deepEqual(
      {
        from: getKdsActionRule('MARK_READY').requiredFromStatus,
        to: getKdsActionRule('MARK_READY').targetOrderStatus,
        db: getKdsActionRule('MARK_READY').targetTicketStatus,
        audit: getKdsActionRule('MARK_READY').auditAction,
      },
      {
        from: 'PREPARING',
        to: 'READY',
        db: 'READY',
        audit: 'KDS_TICKET_READY',
      },
    );
  });

  it('sanitizes KOT numbers and computes elapsed/delayed timing accurately', () => {
    assert.equal(buildKotNumber('ORD-2026-0001'), 'KOT-ORD-2026-0001');
    assert.equal(buildKotNumber('ORD/bad spaces!#99'), 'KOT-ORDbadspaces99');

    const createdAtIso = '2026-12-27T10:00:00.000Z';
    const createdMs = Date.parse(createdAtIso);

    const fresh = computeKdsTiming({
      createdAtIso,
      readyAtIso: null,
      defaultPrepMinutes: 15,
      nowMs: createdMs + 5 * 60_000,
      orderStatus: 'PAID',
    });
    assert.equal(fresh.elapsedSeconds, 300);
    assert.equal(fresh.isDelayed, false);

    const delayed = computeKdsTiming({
      createdAtIso,
      readyAtIso: null,
      defaultPrepMinutes: 15,
      nowMs: createdMs + 16 * 60_000,
      orderStatus: 'PREPARING',
    });
    assert.equal(delayed.elapsedSeconds, 960);
    assert.equal(delayed.isDelayed, true);

    // READY orders freeze elapsed time at readyAt and are never flagged delayed.
    const readyFrozen = computeKdsTiming({
      createdAtIso,
      readyAtIso: '2026-12-27T10:12:00.000Z',
      defaultPrepMinutes: 15,
      nowMs: createdMs + 60 * 60_000,
      orderStatus: 'READY',
    });
    assert.equal(readyFrozen.elapsedSeconds, 720);
    assert.equal(readyFrozen.isDelayed, false);
  });

  it('rejects untrusted fields in strict KDS query and action schemas', () => {
    assert.equal(kdsTicketActionSchema.safeParse({ action: 'ACCEPT' }).success, true);
    assert.equal(
      kdsTicketActionSchema.safeParse({ action: 'MARK_READY', expectedVersion: 3, reason: 'Plated' })
        .success,
      true,
    );
    assert.equal(
      kdsTicketActionSchema.safeParse({ action: 'ACCEPT', tenantId: 'evil-tenant' }).success,
      false,
    );
    assert.equal(
      kdsTicketActionSchema.safeParse({ action: 'ACCEPT', status: 'PAID' }).success,
      false,
    );
    assert.equal(
      kdsTicketActionSchema.safeParse({ action: 'ACCEPT', paymentStatus: 'PAID' }).success,
      false,
    );
    assert.equal(
      kdsTicketActionSchema.safeParse({ action: 'ACCEPT', acceptedAt: '2026-01-01T00:00:00Z' })
        .success,
      false,
    );
    assert.equal(
      kdsTicketActionSchema.safeParse({ action: 'SERVED' }).success,
      false,
    );
    assert.equal(
      kdsListQuerySchema.safeParse({ stage: 'NEW', tenantId: 'other-tenant' }).success,
      false,
    );
    assert.deepEqual(kdsListQuerySchema.parse({ stage: 'PREPARING', includeReady: 'false' }), {
      stage: 'PREPARING',
      includeReady: false,
      limit: 60,
    });
  });

  it('enforces least-privilege RBAC for KDS permissions without exposing orders/payments to KITCHEN_STAFF', () => {
    assert.equal(hasPermission('KITCHEN_STAFF', 'kitchen:read'), true);
    assert.equal(hasPermission('KITCHEN_STAFF', 'kitchen:update'), true);
    assert.equal(hasPermission('KITCHEN_STAFF', 'orders:read'), false);
    assert.equal(hasPermission('KITCHEN_STAFF', 'payments:read'), false);
    assert.equal(hasPermission('KITCHEN_STAFF', 'payments:refund'), false);
    assert.equal(hasPermission('KITCHEN_STAFF', 'tenant:settings:manage'), false);

    assert.equal(hasPermission('WAITER', 'kitchen:read'), true);
    assert.equal(hasPermission('WAITER', 'kitchen:update'), false);

    assert.equal(hasPermission('CASHIER', 'kitchen:read'), true);
    assert.equal(hasPermission('CASHIER', 'kitchen:update'), false);

    assert.equal(hasPermission('SUPER_ADMIN', 'kitchen:read'), false);
    assert.equal(hasPermission('SUPER_ADMIN', 'kitchen:update'), false);
  });

  it('keeps migration 0017 strictly additive, FORCE RLS enabled, and free of printing tables', () => {
    const migrationsDir = path.resolve(process.cwd(), 'db/migrations');
    const files = fs.readdirSync(migrationsDir).sort();
    assert.equal(files.includes('0017_phase6a_kds_foundation.sql'), true);

    const sql = fs.readFileSync(
      path.join(migrationsDir, '0017_phase6a_kds_foundation.sql'),
      'utf8',
    );
    assert.match(sql, /ALTER TABLE public\.kitchen_tickets/i);
    assert.match(sql, /ADD COLUMN IF NOT EXISTS accepted_at/i);
    assert.match(sql, /ADD COLUMN IF NOT EXISTS preparing_started_at/i);
    assert.match(sql, /ADD COLUMN IF NOT EXISTS ready_at/i);
    assert.match(sql, /ADD COLUMN IF NOT EXISTS version/i);
    assert.match(sql, /FOREIGN KEY \(tenant_id, accepted_by_membership_id\)/i);
    assert.match(sql, /REFERENCES public\.tenant_memberships\(tenant_id, id\)/i);
    assert.match(sql, /ENABLE ROW LEVEL SECURITY/i);
    assert.match(sql, /FORCE ROW LEVEL SECURITY/i);
    assert.doesNotMatch(sql, /\b(DROP|TRUNCATE)\b/i);
    assert.doesNotMatch(sql, /\bCREATE TABLE\b.*\bprint/i);
    assert.doesNotMatch(sql, /printer_bridge|print_jobs/i);
  });
});
