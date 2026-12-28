import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import cookieParser from 'cookie-parser';
import { createIsolatedMemoryStore } from '../../server/modules/catalog/factory.ts';
import { createPhase2Router } from '../../server/routes/phase2Routes.ts';
import { createMultiProviderWebhookHandler } from '../../server/routes/phase5Routes.ts';
import { StripePaymentAdapter } from '../../server/modules/payments/stripeAdapter.ts';
import { PaymentProviderRegistry } from '../../server/modules/payments/providerRegistry.ts';
import {
  errorHandlerMiddleware,
  notFoundApiHandler,
} from '../../server/middleware/errorHandler.ts';
import { requestIdMiddleware } from '../../server/middleware/security.ts';
import type {
  ActiveSessionDto,
  KdsBoardResponseDto,
  KdsTicketDto,
  OrderDetailDto,
  PaymentSessionCreatedDto,
  PaymentWebhookResultDto,
  PublicOrderCreatedDto,
  TableQrBundleDto,
} from '../../shared/types/contracts.ts';

interface ClientSession {
  cookieHeader: string;
  csrfToken: string;
  session: ActiveSessionDto;
}

function extractCookies(res: Response): string {
  const setCookies =
    typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  return setCookies.map((raw) => raw.split(';')[0]).join('; ');
}

function signStripe(rawBody: string, tsSec: number, secret: string): string {
  const sig = crypto
    .createHmac('sha256', secret)
    .update(`${tsSec}.${rawBody}`, 'utf8')
    .digest('hex');
  return `t=${tsSec},v1=${sig}`;
}

describe('BEGFLOW 2.0 — Phase 6A KDS API, Lifecycle, RBAC & Tenant Isolation (Mocked Stripe)', () => {
  const fakeStripeSecret = 'fake_stripe_secret_6a';
  const fakeStripeWebhook = 'fake_stripe_wh_6a';
  const stripeSessions = new Map<
    string,
    { id: string; currency: string; amountTotal: number; paymentStatus: string; status: string }
  >();
  let stripeSeq = 0;

  const stripeAdapter = new StripePaymentAdapter({
    env: 'SANDBOX',
    secretKey: fakeStripeSecret,
    webhookSecret: fakeStripeWebhook,
    apiVersion: '2025-02-24.acacia',
    timeoutMs: 5000,
    returnUrlBase: 'https://begflow-test.example.invalid',
    supportedCountries: ['DE', 'JP', 'US'],
    supportedCurrencies: ['EUR', 'JPY', 'USD'],
    fetchImpl: async (url, init) => {
      const urlStr = String(url);
      if (init?.method === 'POST' && urlStr.endsWith('/v1/checkout/sessions')) {
        const params = new URLSearchParams(String(init.body ?? ''));
        stripeSeq += 1;
        const id = `cs_6a_${stripeSeq}`;
        stripeSessions.set(id, {
          id,
          currency: String(params.get('line_items[0][price_data][currency]')),
          amountTotal: Number(params.get('line_items[0][price_data][unit_amount]')),
          paymentStatus: 'unpaid',
          status: 'open',
        });
        return new Response(
          JSON.stringify({
            id,
            url: `https://checkout.stripe.com/c/pay/${id}`,
            expires_at: Math.floor(Date.now() / 1000) + 1800,
          }),
          { status: 200 },
        );
      }
      if (init?.method === 'GET' && urlStr.includes('/v1/checkout/sessions/')) {
        const id = decodeURIComponent(urlStr.split('/v1/checkout/sessions/')[1].split('?')[0]);
        const sess = stripeSessions.get(id);
        if (!sess) return new Response('{}', { status: 404 });
        return new Response(
          JSON.stringify({
            id: sess.id,
            status: sess.status,
            payment_status: sess.paymentStatus,
            amount_total: sess.amountTotal,
            currency: sess.currency,
            payment_method_types: ['card'],
            payment_intent:
              sess.paymentStatus === 'paid'
                ? { id: `pi_${sess.id}`, status: 'succeeded', amount_received: sess.amountTotal }
                : undefined,
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    },
  });

  const registry = new PaymentProviderRegistry([stripeAdapter]);
  const store = createIsolatedMemoryStore();
  let server: http.Server;
  let baseUrl = '';

  before(async () => {
    const app = express();
    app.use(requestIdMiddleware);
    app.use(cookieParser());
    app.use(
      express.json({
        limit: '1mb',
        verify: (req, _res, buf) => {
          (req as express.Request).rawBody = buf.toString('utf8');
        },
      }),
    );

    const api = express.Router();
    api.post(
      '/webhooks/:provider',
      createMultiProviderWebhookHandler(store, {
        providerRegistry: registry,
      }),
    );
    api.use(
      createPhase2Router(store, {
        providerRegistry: registry,
        publicQrMaxRequests: 200,
        publicOrderMaxRequests: 200,
        onboardingMaxRequests: 50,
      }),
    );
    api.use(notFoundApiHandler);
    app.use('/api/v1', api);
    app.use(errorHandlerMiddleware);

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function apiReq<T>(
    path: string,
    opts: { method?: string; body?: unknown; session?: ClientSession } = {},
  ): Promise<{ status: number; data?: T; errorCode?: string }> {
    const headers: Record<string, string> = {};
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    if (opts.session) {
      headers.Cookie = opts.session.cookieHeader;
      if (opts.method && opts.method !== 'GET') {
        headers['X-CSRF-Token'] = opts.session.csrfToken;
      }
    }
    const res = await fetch(`${baseUrl}${path}`, {
      method: opts.method ?? 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const json = (await res.json()) as { data?: T; error?: { code?: string } };
    return { status: res.status, data: json.data, errorCode: json.error?.code };
  }

  async function switchRole(
    ownerSession: ClientSession,
    role: 'MANAGER' | 'WAITER' | 'CASHIER' | 'ORDER_MANAGER' | 'KITCHEN_STAFF',
  ): Promise<ClientSession> {
    const res = await fetch(`${baseUrl}/auth/dev-role-session`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: ownerSession.cookieHeader,
        'X-CSRF-Token': ownerSession.csrfToken,
      },
      body: JSON.stringify({ role }),
    });
    assert.equal(res.status, 200);
    const json = (await res.json()) as { data: ActiveSessionDto };
    return {
      cookieHeader: extractCookies(res),
      csrfToken: json.data.csrfToken,
      session: json.data,
    };
  }

  async function setupRestaurant(cfg: {
    slug: string;
    name: string;
    countryCode: string;
    currencyCode: string;
    timeZone: string;
    taxName: string;
    basePriceMinor: number;
    tableCode: string;
    tableDisplayName: string;
    itemName: string;
  }) {
    const onboardRes = await fetch(`${baseUrl}/restaurants/onboard`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        legalName: `${cfg.name} GmbH`,
        displayName: cfg.name,
        slug: cfg.slug,
        ownerName: 'Owner SixA',
        ownerEmail: `${cfg.slug}@example.invalid`,
        ownerPassword: 'StrongPassword!6A',
        countryCode: cfg.countryCode,
        currencyCode: cfg.currencyCode,
        timeZone: cfg.timeZone,
        taxRegistered: true,
        taxName: cfg.taxName,
        taxInclusive: false,
      }),
    });
    assert.equal(onboardRes.status, 201);
    const onboardJson = (await onboardRes.json()) as {
      data: { session: ActiveSessionDto; restaurant: { id: string } };
    };
    const ownerSession: ClientSession = {
      cookieHeader: extractCookies(onboardRes),
      csrfToken: onboardJson.data.session.csrfToken,
      session: onboardJson.data.session,
    };

    assert.equal(
      (
        await apiReq('/payments/settings', {
          method: 'PUT',
          session: ownerSession,
          body: { preferredProvider: 'STRIPE', enabledProviders: ['STRIPE'] },
        })
      ).status,
      200,
    );

    const cat = await apiReq<{ id: string }>('/menu/categories', {
      method: 'POST',
      session: ownerSession,
      body: { name: 'Kitchen Mains', sortOrder: 1, isActive: true },
    });
    assert.equal(cat.status, 201);

    const item = await apiReq<{ id: string }>('/menu/items', {
      method: 'POST',
      session: ownerSession,
      body: {
        categoryId: cat.data!.id,
        name: cfg.itemName,
        pricePaise: cfg.basePriceMinor,
        taxRateBps: 700,
        isVeg: true,
        isAvailable: true,
        sortOrder: 0,
      },
    });
    assert.equal(item.status, 201);

    const variant = await apiReq<{ id: string }>(`/menu/items/${item.data!.id}/variants`, {
      method: 'POST',
      session: ownerSession,
      body: {
        optionGroup: 'Portion',
        label: 'Large',
        priceDeltaMinor: 250,
        isAvailable: true,
      },
    });
    assert.equal(variant.status, 201);

    const addon = await apiReq<{ id: string }>(`/menu/items/${item.data!.id}/addons`, {
      method: 'POST',
      session: ownerSession,
      body: {
        name: 'Extra Chili',
        priceMinor: 100,
        isAvailable: true,
      },
    });
    assert.equal(addon.status, 201);

    const table = await apiReq<TableQrBundleDto>('/tables', {
      method: 'POST',
      session: ownerSession,
      body: {
        tableCode: cfg.tableCode,
        displayName: cfg.tableDisplayName,
        seatingCapacity: 4,
      },
    });
    assert.equal(table.status, 201);

    return {
      tenantId: onboardJson.data.restaurant.id,
      ownerSession,
      qrToken: table.data!.token,
      itemId: item.data!.id,
      variantId: variant.data!.id,
      addonId: addon.data!.id,
    };
  }

  async function createOrderAndOptionallyPay(
    r: Awaited<ReturnType<typeof setupRestaurant>>,
    idemKey: string,
    currency: string,
    payNow: boolean,
  ) {
    const orderRes = await apiReq<PublicOrderCreatedDto>(`/public/qr/${r.qrToken}/orders`, {
      method: 'POST',
      body: {
        idempotencyKey: idemKey,
        customerName: 'Guest Kitchen',
        customerPhone: '+491701234567',
        items: [
          {
            menuItemId: r.itemId,
            variantId: r.variantId,
            addonIds: [r.addonId],
            quantity: 2,
            notes: 'No peanuts please',
          },
        ],
      },
    });
    assert.equal(orderRes.status, 201);
    const order = orderRes.data!.order;

    if (!payNow) {
      return order;
    }

    const sessRes = await apiReq<PaymentSessionCreatedDto>(
      `/public/qr/${r.qrToken}/orders/${order.id}/payment-session`,
      { method: 'POST', body: {} },
    );
    assert.equal(sessRes.status, 201);

    const entry = stripeSessions.get(sessRes.data!.providerOrderId)!;
    entry.status = 'complete';
    entry.paymentStatus = 'paid';

    const tsSec = Math.floor(Date.now() / 1000);
    const whBody = JSON.stringify({
      id: `evt_6a_${idemKey}`,
      type: 'checkout.session.completed',
      data: {
        object: {
          id: sessRes.data!.providerOrderId,
          object: 'checkout.session',
          payment_status: 'paid',
          status: 'complete',
          amount_total: order.totalPaise,
          currency: currency.toLowerCase(),
          payment_intent: `pi_${sessRes.data!.providerOrderId}`,
        },
      },
    });
    const whRes = await fetch(`${baseUrl}/webhooks/stripe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'stripe-signature': signStripe(whBody, tsSec, fakeStripeWebhook),
      },
      body: whBody,
    });
    assert.equal(whRes.status, 200);
    const whJson = (await whRes.json()) as { data: PaymentWebhookResultDto };
    assert.equal(whJson.data.orderStatus, 'PAID');
    return order;
  }

  it('excludes unpaid orders, delivers minimal-PII verified PAID tickets, runs full KDS lifecycle with concurrency & audit, and syncs SERVED bump', async () => {
    const de = await setupRestaurant({
      slug: 'kds-de-bistro',
      name: 'Berlin Kitchen',
      countryCode: 'DE',
      currencyCode: 'EUR',
      timeZone: 'Europe/Berlin',
      taxName: 'VAT',
      basePriceMinor: 1500,
      tableCode: 'T4',
      tableDisplayName: 'Patio 4',
      itemName: 'Truffle Pasta',
    });

    const kitchenSession = await switchRole(de.ownerSession, 'KITCHEN_STAFF');

    // 1. Unpaid order MUST NOT appear in KDS or accept KDS actions
    const unpaidOrder = await createOrderAndOptionallyPay(de, 'kds-unpaid-1', 'EUR', false);
    const emptyBoard = await apiReq<KdsBoardResponseDto>('/kds/tickets', {
      session: kitchenSession,
    });
    assert.equal(emptyBoard.status, 200);
    assert.equal(emptyBoard.data!.tickets.length, 0);
    assert.equal(emptyBoard.data!.restaurant.timeZone, 'Europe/Berlin');

    const unpaidGet = await apiReq(`/kds/tickets/${unpaidOrder.id}`, { session: kitchenSession });
    assert.equal(unpaidGet.status, 409);
    assert.equal(unpaidGet.errorCode, 'ORDER_NOT_KDS_ELIGIBLE');

    const unpaidAction = await apiReq(`/kds/tickets/${unpaidOrder.id}/action`, {
      method: 'POST',
      session: kitchenSession,
      body: { action: 'ACCEPT' },
    });
    assert.equal(unpaidAction.status, 409);
    assert.equal(unpaidAction.errorCode, 'ORDER_NOT_KDS_ELIGIBLE');

    // 2. Verified PAID order enters KDS with minimal PII and ZERO payment/price secrets
    const paidOrder = await createOrderAndOptionallyPay(de, 'kds-paid-1', 'EUR', true);
    const board = await apiReq<KdsBoardResponseDto>('/kds/tickets', { session: kitchenSession });
    assert.equal(board.status, 200);
    assert.equal(board.data!.tickets.length, 1);
    assert.equal(board.data!.summary.newCount, 1);

    const ticket = board.data!.tickets[0];
    assert.equal(ticket.orderId, paidOrder.id);
    assert.equal(ticket.orderStatus, 'PAID');
    assert.equal(ticket.stage, 'NEW');
    assert.equal(ticket.ticketStatus, 'QUEUED');
    assert.equal(ticket.tableCode, 'T4');
    assert.equal(ticket.tableDisplayName, 'Patio 4');
    assert.equal(ticket.timeZone, 'Europe/Berlin');
    assert.ok(ticket.kotNumber.startsWith('KOT-'));
    assert.equal(ticket.version, 1);
    assert.equal(ticket.items.length, 1);
    assert.equal(ticket.items[0].itemName, 'Truffle Pasta');
    assert.equal(ticket.items[0].variantLabel, 'Large');
    assert.deepEqual(ticket.items[0].addonNames, ['Extra Chili']);
    assert.equal(ticket.items[0].quantity, 2);
    assert.equal(ticket.items[0].notes, 'No peanuts please');

    // Verify sensitive/payment/PII fields are completely absent from KDS DTO
    const rawTicket = ticket as unknown as Record<string, unknown>;
    for (const forbidden of [
      'customerPhone',
      'providerOrderId',
      'providerPaymentId',
      'paymentSessionId',
      'totalPaise',
      'subtotalPaise',
      'taxPaise',
      'clientSecret',
      'webhookSecret',
    ]) {
      assert.equal(forbidden in rawTicket, false, `KDS DTO leaked forbidden field: ${forbidden}`);
    }

    // 3. Reject untrusted payload properties & invalid skip transition
    const spoofed = await apiReq(`/kds/tickets/${paidOrder.id}/action`, {
      method: 'POST',
      session: kitchenSession,
      body: { action: 'ACCEPT', tenantId: de.tenantId, status: 'PAID' },
    });
    assert.equal(spoofed.status, 400);

    const skipped = await apiReq(`/kds/tickets/${paidOrder.id}/action`, {
      method: 'POST',
      session: kitchenSession,
      body: { action: 'MARK_READY', expectedVersion: 1 },
    });
    assert.equal(skipped.status, 409);
    assert.equal(skipped.errorCode, 'INVALID_KDS_TRANSITION');

    // 4. Concurrent duplicate ACCEPT calls with same expectedVersion: exactly 1 succeeds, 1 conflicts
    const [accA, accB] = await Promise.all([
      apiReq<KdsTicketDto>(`/kds/tickets/${paidOrder.id}/action`, {
        method: 'POST',
        session: kitchenSession,
        body: { action: 'ACCEPT', expectedVersion: 1 },
      }),
      apiReq<KdsTicketDto>(`/kds/tickets/${paidOrder.id}/action`, {
        method: 'POST',
        session: kitchenSession,
        body: { action: 'ACCEPT', expectedVersion: 1 },
      }),
    ]);
    const statuses = [accA.status, accB.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409]);
    const accepted = (accA.status === 200 ? accA.data : accB.data)!;
    assert.equal(accepted.orderStatus, 'ACCEPTED');
    assert.equal(accepted.stage, 'ACCEPTED');
    assert.equal(accepted.version, 2);
    assert.ok(accepted.acceptedAt);
    assert.equal(accepted.acceptedByMembershipId, kitchenSession.session.membershipId);

    // 5. Stale version rejected
    const stale = await apiReq(`/kds/tickets/${paidOrder.id}/action`, {
      method: 'POST',
      session: kitchenSession,
      body: { action: 'START_PREPARING', expectedVersion: 1 },
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.errorCode, 'KDS_VERSION_CONFLICT');

    // 6. Complete ACCEPT -> START_PREPARING -> MARK_READY
    const prepRes = await apiReq<KdsTicketDto>(`/kds/tickets/${paidOrder.id}/action`, {
      method: 'POST',
      session: kitchenSession,
      body: { action: 'START_PREPARING', expectedVersion: 2 },
    });
    assert.equal(prepRes.status, 200);
    assert.equal(prepRes.data!.orderStatus, 'PREPARING');
    assert.equal(prepRes.data!.ticketStatus, 'PREPARING');
    assert.equal(prepRes.data!.version, 3);
    assert.ok(prepRes.data!.preparingStartedAt);

    const readyRes = await apiReq<KdsTicketDto>(`/kds/tickets/${paidOrder.id}/action`, {
      method: 'POST',
      session: kitchenSession,
      body: { action: 'MARK_READY', expectedVersion: 3 },
    });
    assert.equal(readyRes.status, 200);
    assert.equal(readyRes.data!.orderStatus, 'READY');
    assert.equal(readyRes.data!.stage, 'READY');
    assert.equal(readyRes.data!.ticketStatus, 'READY');
    assert.equal(readyRes.data!.version, 4);
    assert.ok(readyRes.data!.readyAt);

    // Check includeReady=false filter hides READY ticket
    const activeOnly = await apiReq<KdsBoardResponseDto>('/kds/tickets?includeReady=false', {
      session: kitchenSession,
    });
    assert.equal(activeOnly.status, 200);
    assert.equal(activeOnly.data!.tickets.length, 0);
    assert.equal(activeOnly.data!.summary.readyCount, 1);

    // Verify order status history & audit logs captured every KDS transition
    const detail = await apiReq<OrderDetailDto>(`/orders/${paidOrder.id}`, {
      session: de.ownerSession,
    });
    assert.equal(detail.status, 200);
    assert.equal(detail.data!.status, 'READY');
    assert.ok(detail.data!.statusHistory.some((h) => h.toStatus === 'ACCEPTED'));
    assert.ok(detail.data!.statusHistory.some((h) => h.toStatus === 'PREPARING'));
    assert.ok(detail.data!.statusHistory.some((h) => h.toStatus === 'READY'));

    const auditLogs = await store.listAuditLogs(
      {
        tenantId: de.tenantId,
        userId: de.ownerSession.session.userId,
        membershipId: de.ownerSession.session.membershipId,
        role: 'OWNER',
        requestId: 'test-audit-check',
      },
      50,
    );
    const kdsActions = auditLogs
      .filter((a) => a.action.startsWith('KDS_TICKET_'))
      .map((a) => a.action);
    assert.deepEqual(kdsActions, [
      'KDS_TICKET_READY',
      'KDS_TICKET_PREPARING',
      'KDS_TICKET_ACCEPTED',
    ]);

    // 7. Orders Dashboard marks READY -> SERVED -> COMPLETED, bumping ticket off KDS
    const served = await apiReq<OrderDetailDto>(`/orders/${paidOrder.id}/status`, {
      method: 'PATCH',
      session: de.ownerSession,
      body: { nextStatus: 'SERVED', reason: 'Delivered to table' },
    });
    assert.equal(served.status, 200);
    assert.equal(served.data!.status, 'SERVED');

    const afterServed = await apiReq<KdsBoardResponseDto>('/kds/tickets', {
      session: kitchenSession,
    });
    assert.equal(afterServed.status, 200);
    assert.equal(afterServed.data!.tickets.length, 0);

    const completed = await apiReq<OrderDetailDto>(`/orders/${paidOrder.id}/status`, {
      method: 'PATCH',
      session: de.ownerSession,
      body: { nextStatus: 'COMPLETED' },
    });
    assert.equal(completed.status, 200);
    assert.equal(completed.data!.status, 'COMPLETED');
  });

  it('enforces RBAC and strict cross-tenant isolation across KDS endpoints', async () => {
    const de = await setupRestaurant({
      slug: 'kds-rbac-de',
      name: 'Munich Grill',
      countryCode: 'DE',
      currencyCode: 'EUR',
      timeZone: 'Europe/Berlin',
      taxName: 'VAT',
      basePriceMinor: 1800,
      tableCode: 'A1',
      tableDisplayName: 'Hall A1',
      itemName: 'Pretzel Burger',
    });
    const jp = await setupRestaurant({
      slug: 'kds-iso-jp',
      name: 'Tokyo Ramen',
      countryCode: 'JP',
      currencyCode: 'JPY',
      timeZone: 'Asia/Tokyo',
      taxName: 'Consumption Tax',
      basePriceMinor: 1200,
      tableCode: 'C2',
      tableDisplayName: 'Counter 2',
      itemName: 'Miso Ramen',
    });

    const deOrder = await createOrderAndOptionallyPay(de, 'kds-rbac-de-1', 'EUR', true);
    const jpOrder = await createOrderAndOptionallyPay(jp, 'kds-iso-jp-1', 'JPY', true);

    // View-only roles: WAITER, CASHIER, ORDER_MANAGER can read KDS but get 403 on mutations
    for (const viewOnlyRole of ['WAITER', 'CASHIER', 'ORDER_MANAGER'] as const) {
      const s = await switchRole(de.ownerSession, viewOnlyRole);
      const readRes = await apiReq<KdsBoardResponseDto>('/kds/tickets', { session: s });
      assert.equal(readRes.status, 200, `${viewOnlyRole} should be able to read KDS`);
      const actRes = await apiReq(`/kds/tickets/${deOrder.id}/action`, {
        method: 'POST',
        session: s,
        body: { action: 'ACCEPT', expectedVersion: 1 },
      });
      assert.equal(actRes.status, 403, `${viewOnlyRole} must be denied KDS mutation`);
    }

    // KITCHEN_STAFF cannot access Orders Dashboard, payment records, or provider settings
    const kitchenDe = await switchRole(de.ownerSession, 'KITCHEN_STAFF');
    assert.equal((await apiReq('/orders', { session: kitchenDe })).status, 403);
    assert.equal(
      (await apiReq(`/orders/${deOrder.id}/payments`, { session: kitchenDe })).status,
      403,
    );
    assert.equal(
      (
        await apiReq(`/orders/${deOrder.id}/status`, {
          method: 'PATCH',
          session: kitchenDe,
          body: { nextStatus: 'PAID' },
        })
      ).status,
      403,
    );
    assert.equal((await apiReq('/payments/providers', { session: kitchenDe })).status, 403);

    // Cross-tenant isolation: JP tenant sees only JP ticket with Asia/Tokyo time zone and cannot access DE ticket
    const kitchenJp = await switchRole(jp.ownerSession, 'KITCHEN_STAFF');
    const jpBoard = await apiReq<KdsBoardResponseDto>('/kds/tickets', { session: kitchenJp });
    assert.equal(jpBoard.status, 200);
    assert.equal(jpBoard.data!.tickets.length, 1);
    assert.equal(jpBoard.data!.tickets[0].orderId, jpOrder.id);
    assert.equal(jpBoard.data!.tickets[0].timeZone, 'Asia/Tokyo');

    const crossGet = await apiReq(`/kds/tickets/${deOrder.id}`, { session: kitchenJp });
    assert.equal(crossGet.status, 404);
    const crossAction = await apiReq(`/kds/tickets/${deOrder.id}/action`, {
      method: 'POST',
      session: kitchenJp,
      body: { action: 'ACCEPT', expectedVersion: 1 },
    });
    assert.equal(crossAction.status, 404);
  });
});
