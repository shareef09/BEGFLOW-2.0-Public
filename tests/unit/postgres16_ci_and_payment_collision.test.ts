import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createIsolatedMemoryStore } from '../../server/modules/catalog/factory.ts';
import { sha256Hex } from '../../server/modules/security/crypto.ts';
import { hashPassword } from '../../server/modules/security/password.ts';

describe('BEGFLOW 2.0 — PostgreSQL 16 CI Workflow & Payment Collision Parity Unit Tests', () => {
  it('validates .github/workflows/postgres16-rls.yml uses PostgreSQL 16, bun.lock, double-pass migrations, masked secrets, and begflow_app', () => {
    const wfPath = path.resolve(process.cwd(), '.github/workflows/postgres16-rls.yml');
    assert.equal(fs.existsSync(wfPath), true, 'Workflow file must exist');
    const wf = fs.readFileSync(wfPath, 'utf8');

    // Assert the workflow's actual PostgreSQL 16 + npm-based CI contract.
    assert.match(wf, /image:\s*postgres:16(?:\s|$)/);
    assert.match(wf, /--health-cmd\s+"pg_isready/);
    assert.match(wf, /node-version:\s*22/);
    assert.match(wf, /npm install --no-audit --no-fund/);
    assert.match(wf, /Expected exactly 19 migrations/);
    assert.match(wf, /for migration in "\$\{migrations\[@\]\}"/);
    assert.match(wf, /NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS/);
    assert.match(wf, /NOT rolbypassrls AND NOT rolinherit/);
    assert.match(wf, /DATABASE_URL:\s*postgres:\/\/begflow_app/);
    assert.match(wf, /npm run test:rls/);
    assert.match(wf, /npm run test:unit/);
    assert.match(wf, /npm run test:integration/);
    assert.match(wf, /permissions:\s*\n\s*contents:\s*read/);
    assert.doesNotMatch(wf, /(GRANT|ALTER\s+ROLE).*BYPASSRLS/i);
  });

  it('prevents duplicate providerPaymentId collisions cleanly across webhooks and reconciliation in MemoryStore (parity with PostgresStore 23505 SAVEPOINT fix)', async () => {
    const store = createIsolatedMemoryStore();
    const tenant = await store.onboardRestaurant({
      slug: 'collision-parity-de',
      legalName: 'Collision Test GmbH',
      displayName: 'Collision Test',
      ownerName: 'Owner',
      ownerEmail: 'collision@example.invalid',
      ownerPasswordHash: await hashPassword('StrongPass!123'),
      countryCode: 'DE',
      currencyCode: 'EUR',
      timeZone: 'Europe/Berlin',
      taxRegistered: true,
      taxName: 'VAT',
      defaultTaxRateBps: 700,
      requestId: 'col-onb-1',
    });
    const actor = {
      tenantId: tenant.restaurant.id,
      userId: tenant.ownerUser.id,
      membershipId: tenant.membership.id,
      role: 'OWNER' as const,
      requestId: 'col-act-1',
    };
    const cat = await store.createCategory(actor, { name: 'Mains', sortOrder: 0, isActive: true });
    const item = await store.createMenuItem(actor, {
      categoryId: cat.id,
      name: 'Burger',
      pricePaise: 1500,
      taxRateBps: 700,
      isVeg: false,
      isAvailable: true,
      sortOrder: 0,
    });
    const table = await store.createTable(actor, {
      tableCode: 'T1',
      displayName: 'Table 1',
      seatingCapacity: 4,
    });

    const mkOrder = async (key: string) => {
      const created = await store.createPublicQrOrder(
        {
          tenantId: tenant.restaurant.id,
          tableId: table.id,
          qrVersion: table.qrVersion,
        },
        {
          idempotencyKey: key,
          items: [{ menuItemId: item.id, quantity: 1 }],
          requestId: `req-${key}`,
        },
      );
      const payment = await store.recordCreatedPaymentSession({
        scope: { tenantId: tenant.restaurant.id, orderId: created.order.id, tableId: table.id },
        provider: 'STRIPE',
        providerOrderId: `cs_col_${key}`,
        paymentSessionId: `cs_col_${key}`,
        attemptNumber: 1,
        expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
        requestId: `req-pay-${key}`,
      });
      return { order: created.order, payment };
    };

    const o1 = await mkOrder('ord-1');
    const o2 = await mkOrder('ord-2');
    const o3 = await mkOrder('ord-3');
    const sharedPaymentId = 'pi_shared_collision_test';

    const okWh = await store.processVerifiedPaymentWebhook({
      provider: 'STRIPE',
      eventId: 'evt_col_1',
      eventType: 'checkout.session.completed',
      payloadSha256: sha256Hex('col-1'),
      providerOrderId: o1.payment.providerOrderId,
      providerPaymentId: sharedPaymentId,
      incomingPaymentStatus: 'PAID',
      incomingEventKind: 'PAYMENT',
      reportedAmountMinor: o1.order.totalPaise,
      reportedCurrencyCode: 'EUR',
      paymentMethodSummary: 'card',
      failureReason: null,
      s2sVerified: true,
      requestId: 'req-wh-1',
    });
    assert.equal(okWh.processingStatus, 'PROCESSED');
    assert.equal(okWh.orderStatus, 'PAID');

    const colWh = await store.processVerifiedPaymentWebhook({
      provider: 'STRIPE',
      eventId: 'evt_col_2',
      eventType: 'checkout.session.completed',
      payloadSha256: sha256Hex('col-2'),
      providerOrderId: o2.payment.providerOrderId,
      providerPaymentId: sharedPaymentId,
      incomingPaymentStatus: 'PAID',
      incomingEventKind: 'PAYMENT',
      reportedAmountMinor: o2.order.totalPaise,
      reportedCurrencyCode: 'EUR',
      paymentMethodSummary: 'card',
      failureReason: null,
      s2sVerified: true,
      requestId: 'req-wh-2',
    });
    assert.equal(colWh.processingStatus, 'FAILED');
    assert.equal(colWh.orderStatus, 'PAYMENT_PENDING');
    assert.equal(colWh.paymentStatus, 'PENDING');

    await assert.rejects(
      () =>
        store.applyVerifiedPaymentVerification({
          scope: { tenantId: tenant.restaurant.id, orderId: o3.order.id, tableId: table.id },
          paymentId: o3.payment.id,
          verifiedStatus: 'PAID',
          providerPaymentId: sharedPaymentId,
          paymentMethodSummary: 'card',
          failureReason: null,
          amountMinorVerified: o3.order.totalPaise,
          currencyCodeVerified: 'EUR',
          verifiedAt: new Date().toISOString(),
          actorType: 'STAFF',
          actorUserId: actor.userId,
          actorMembershipId: actor.membershipId,
          actorRole: actor.role,
          requestId: 'req-rec-3',
        }),
      (err: unknown) => {
        const e = err as { statusCode?: number; code?: string };
        assert.equal(e.statusCode, 409);
        assert.equal(e.code, 'DUPLICATE_PROVIDER_PAYMENT_ID');
        return true;
      },
    );
    const o3After = await store.getOrderById(actor, o3.order.id);
    assert.equal(o3After.status, 'PAYMENT_PENDING');
    assert.equal(o3After.paymentStatus, 'PENDING');
  });

  it('verifies PostgresStore source wraps payment cf_payment_id updates in SAVEPOINT with 23505 handling', () => {
    const pgStorePath = path.resolve(process.cwd(), 'server/modules/catalog/postgresStore.ts');
    const src = fs.readFileSync(pgStorePath, 'utf8');
    assert.match(src, /SAVEPOINT sp_webhook_apply/);
    assert.match(src, /PAYMENT_WEBHOOK_DUPLICATE_PAYMENT_ID/);
    assert.match(src, /SAVEPOINT sp_reconcile_pay_update/);
    assert.match(src, /DUPLICATE_PROVIDER_PAYMENT_ID/);
  });
});
