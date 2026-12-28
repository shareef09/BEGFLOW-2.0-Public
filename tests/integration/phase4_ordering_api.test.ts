import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import cookieParser from 'cookie-parser';
import { createIsolatedMemoryStore } from '../../server/modules/catalog/factory.ts';
import { createPhase2Router } from '../../server/routes/phase2Routes.ts';
import {
  errorHandlerMiddleware,
  notFoundApiHandler,
} from '../../server/middleware/errorHandler.ts';
import { requestIdMiddleware } from '../../server/middleware/security.ts';
import type {
  CustomerCartQuoteDto,
  OrderDetailDto,
  OrderSummaryDto,
  PublicCustomerMenuDto,
  PublicOrderCreatedDto,
  TableQrBundleDto,
} from '../../shared/types/contracts.ts';

interface ClientSession {
  cookieHeader: string;
  csrfToken: string;
}

function extractCookies(res: Response): string {
  const setCookies =
    typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  return setCookies.map((raw) => raw.split(';')[0]).join('; ');
}

describe('BEGFLOW 2.0 — Phase 4 Step 4A Ordering API Integration Tests (InMemoryDevCatalogStore)', () => {
  let server: http.Server;
  let baseUrl = '';
  const store = createIsolatedMemoryStore();

  before(async () => {
    const app = express();
    app.use(requestIdMiddleware);
    app.use(cookieParser());
    app.use(express.json({ limit: '1mb' }));
    app.use(
      '/api/v1',
      createPhase2Router(store, {
        publicQrMaxRequests: 100,
        publicOrderMaxRequests: 100,
        onboardingMaxRequests: 20,
      }),
    );
    app.use('/api/v1', notFoundApiHandler);
    app.use(errorHandlerMiddleware);

    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  async function req(
    urlPath: string,
    opts: { method?: string; body?: unknown; session?: ClientSession } = {},
  ) {
    const headers: Record<string, string> = {};
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    if (opts.session) {
      headers.Cookie = opts.session.cookieHeader;
      headers['X-CSRF-Token'] = opts.session.csrfToken;
    }
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method: opts.method ?? 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const json = (await res.json().catch(() => null)) as { data?: any; error?: any } | null;
    return { status: res.status, res, json };
  }

  async function onboardAndSetup(opts: {
    slug: string;
    email: string;
    countryCode?: string;
    currencyCode?: string | null;
    timeZone?: string;
    taxName?: string;
    taxInclusive?: boolean;
    defaultTaxRateBps: number;
    itemPriceMinor: number;
    allowOrderNotes?: boolean;
  }) {
    const onboard = await req('/restaurants/onboard', {
      method: 'POST',
      body: {
        displayName: `Resto ${opts.slug}`,
        legalName: `Legal ${opts.slug}`,
        slug: opts.slug,
        ownerName: 'Owner Test',
        ownerEmail: opts.email,
        ownerPassword: 'SecurePassword123',
        ...(opts.countryCode ? { countryCode: opts.countryCode } : {}),
        ...(opts.currencyCode ? { currencyCode: opts.currencyCode } : {}),
        ...(opts.timeZone ? { timeZone: opts.timeZone } : {}),
        ...(opts.taxName ? { taxName: opts.taxName } : {}),
        taxInclusive: opts.taxInclusive ?? false,
        defaultTaxRateBps: opts.defaultTaxRateBps,
      },
    });
    assert.equal(onboard.status, 201);
    const session: ClientSession = {
      cookieHeader: extractCookies(onboard.res),
      csrfToken: onboard.json!.data.session.csrfToken,
    };

    if (opts.allowOrderNotes === false) {
      await req('/restaurant/profile', {
        method: 'PATCH',
        session,
        body: { settings: { allowOrderNotes: false } },
      });
    }

    const cat = await req('/menu/categories', {
      method: 'POST',
      session,
      body: { name: 'Mains', sortOrder: 0, isActive: true },
    });
    assert.equal(cat.status, 201);

    const item = await req('/menu/items', {
      method: 'POST',
      session,
      body: {
        categoryId: cat.json!.data.id,
        name: 'Signature Dish',
        pricePaise: opts.itemPriceMinor,
        taxRateBps: opts.defaultTaxRateBps,
        isVeg: true,
        isAvailable: true,
        sortOrder: 0,
      },
    });
    assert.equal(item.status, 201);

    const t1 = await req('/tables', {
      method: 'POST',
      session,
      body: { tableCode: 'T1', displayName: 'Table 1', seatingCapacity: 4 },
    });
    assert.equal(t1.status, 201);

    const t2 = await req('/tables', {
      method: 'POST',
      session,
      body: { tableCode: 'T2', displayName: 'Table 2', seatingCapacity: 2 },
    });
    assert.equal(t2.status, 201);

    return {
      session,
      itemId: item.json!.data.id as string,
      t1Qr: t1.json!.data as TableQrBundleDto,
      t2Qr: t2.json!.data as TableQrBundleDto,
    };
  }

  it('quotes and creates an idempotent PAYMENT_PENDING prepaid order strictly from server prices', async () => {
    const us = await onboardAndSetup({
      slug: 'order-us-bistro',
      email: 'us-owner@order.example',
      countryCode: 'US',
      currencyCode: 'USD',
      timeZone: 'America/New_York',
      taxName: 'Sales Tax',
      taxInclusive: false,
      defaultTaxRateBps: 863,
      itemPriceMinor: 1250,
    });

    // Tampered QR token rejected
    const badQr = await req(`/public/qr/not-a-valid-token/cart/quote`, {
      method: 'POST',
      body: { items: [{ menuItemId: us.itemId, quantity: 1 }] },
    });
    assert.equal(badQr.status, 403);

    // Client-tampered price rejected by strict schema
    const tamperedPrice = await req(`/public/qr/${encodeURIComponent(us.t1Qr.token)}/orders`, {
      method: 'POST',
      body: {
        idempotencyKey: 'tamper-test-key-01',
        items: [{ menuItemId: us.itemId, quantity: 1, unitPricePaise: 1 }],
      },
    });
    assert.equal(tamperedPrice.status, 400);

    // Menu includes variants array
    const menuRes = await req(`/public/qr/${encodeURIComponent(us.t1Qr.token)}/menu`);
    assert.equal(menuRes.status, 200);
    const menu = menuRes.json!.data as PublicCustomerMenuDto;
    assert.ok(Array.isArray(menu.categories[0].items[0].variants));

    // Server-side quote
    const quoteRes = await req(`/public/qr/${encodeURIComponent(us.t1Qr.token)}/cart/quote`, {
      method: 'POST',
      body: { items: [{ menuItemId: us.itemId, quantity: 2, notes: 'Less spicy' }] },
    });
    assert.equal(quoteRes.status, 200);
    const quote = quoteRes.json!.data as CustomerCartQuoteDto;
    assert.equal(quote.currencyCode, 'USD');
    assert.equal(quote.netSubtotalMinor, 2500);
    assert.equal(quote.totalTaxMinor, 216);
    assert.equal(quote.primaryTaxMinor, 216);
    assert.equal(quote.secondaryTaxMinor, 0);
    assert.equal(quote.totalMinor, 2716);
    assert.equal(quote.tableCode, 'T1');
    assert.ok(quote.estimatedReadyTime);

    // Create prepaid order (strictly PAYMENT_PENDING, never PAID)
    const createRes = await req(`/public/qr/${encodeURIComponent(us.t1Qr.token)}/orders`, {
      method: 'POST',
      body: {
        idempotencyKey: 'us-order-key-0001',
        customerName: 'Jordan Lee',
        customerPhone: '+1 415 555 0199',
        items: [{ menuItemId: us.itemId, quantity: 2, notes: 'Less spicy' }],
      },
    });
    assert.equal(createRes.status, 201);
    const created = createRes.json!.data as PublicOrderCreatedDto;
    assert.equal(created.idempotentReplay, false);
    assert.equal(created.paymentRequired, true);
    assert.equal(created.paymentMode, 'prepaid_only');
    assert.equal(created.paymentProviderStatus, 'PHASE_5_NOT_CONFIGURED');
    assert.equal(created.order.status, 'PAYMENT_PENDING');
    assert.equal(created.order.paymentStatus, 'NOT_INITIATED');
    assert.equal(created.order.currency, 'USD');
    assert.equal(created.order.totalPaise, 2716);
    assert.equal(created.order.customerPhone, '+14155550199');
    assert.equal(created.order.items[0].notes, 'Less spicy');

    // Duplicate idempotencyKey returns exact same order (200 replay, zero duplicates)
    const replayRes = await req(`/public/qr/${encodeURIComponent(us.t1Qr.token)}/orders`, {
      method: 'POST',
      body: {
        idempotencyKey: 'us-order-key-0001',
        items: [{ menuItemId: us.itemId, quantity: 2 }],
      },
    });
    assert.equal(replayRes.status, 200);
    assert.equal(replayRes.json!.data.idempotentReplay, true);
    assert.equal(replayRes.json!.data.order.id, created.order.id);
    assert.equal(replayRes.json!.data.order.orderNumber, created.order.orderNumber);

    // Same table QR can inspect order status; different table T2 CANNOT
    const statusOk = await req(
      `/public/qr/${encodeURIComponent(us.t1Qr.token)}/orders/${created.order.id}`,
    );
    assert.equal(statusOk.status, 200);
    assert.equal((statusOk.json!.data as OrderDetailDto).id, created.order.id);

    const statusCrossTable = await req(
      `/public/qr/${encodeURIComponent(us.t2Qr.token)}/orders/${created.order.id}`,
    );
    assert.equal(statusCrossTable.status, 404);

    // Owner sees order in /api/v1/orders
    const staffList = await req('/orders', { session: us.session });
    assert.equal(staffList.status, 200);
    const list = staffList.json!.data as OrderSummaryDto[];
    assert.equal(list.length, 1);
    assert.equal(list[0].id, created.order.id);

    // KITCHEN_STAFF does NOT have orders:read permission -> 403
    const kitchenSwitch = await req('/auth/dev-role-session', {
      method: 'POST',
      session: us.session,
      body: { role: 'KITCHEN_STAFF' },
    });
    assert.equal(kitchenSwitch.status, 200);
    const kitchenSession: ClientSession = {
      cookieHeader: extractCookies(kitchenSwitch.res),
      csrfToken: kitchenSwitch.json!.data.csrfToken,
    };
    const kitchenOrders = await req('/orders', { session: kitchenSession });
    assert.equal(kitchenOrders.status, 403);
  });

  it('enforces cross-tenant isolation, sold-out rejection, disabled notes, unset currency, and 0/2-decimal tax-inclusive pricing', async () => {
    const jp = await onboardAndSetup({
      slug: 'order-jp-ramen',
      email: 'jp-owner@order.example',
      countryCode: 'JP',
      currencyCode: 'JPY',
      timeZone: 'Asia/Tokyo',
      taxName: 'Consumption Tax',
      taxInclusive: true,
      defaultTaxRateBps: 1000,
      itemPriceMinor: 1100,
      allowOrderNotes: false,
    });

    const unset = await onboardAndSetup({
      slug: 'order-unset-cur',
      email: 'unset@order.example',
      defaultTaxRateBps: 0,
      itemPriceMinor: 500,
    });

    // Unset currency fails closed (409)
    const unsetQuote = await req(`/public/qr/${encodeURIComponent(unset.t1Qr.token)}/cart/quote`, {
      method: 'POST',
      body: { items: [{ menuItemId: unset.itemId, quantity: 1 }] },
    });
    assert.equal(unsetQuote.status, 409);

    // Cross-tenant item ID in Japan cart rejected (404)
    const crossItem = await req(`/public/qr/${encodeURIComponent(jp.t1Qr.token)}/cart/quote`, {
      method: 'POST',
      body: { items: [{ menuItemId: unset.itemId, quantity: 1 }] },
    });
    assert.equal(crossItem.status, 404);

    // Notes rejected when restaurant disables allowOrderNotes (400)
    const notesDenied = await req(`/public/qr/${encodeURIComponent(jp.t1Qr.token)}/cart/quote`, {
      method: 'POST',
      body: { items: [{ menuItemId: jp.itemId, quantity: 1, notes: 'Extra egg' }] },
    });
    assert.equal(notesDenied.status, 400);

    // Valid Japan 0-decimal tax-inclusive order
    const jpOrder = await req(`/public/qr/${encodeURIComponent(jp.t1Qr.token)}/orders`, {
      method: 'POST',
      body: {
        idempotencyKey: 'jp-order-key-0001',
        items: [{ menuItemId: jp.itemId, quantity: 3 }],
      },
    });
    assert.equal(jpOrder.status, 201);
    assert.equal(jpOrder.json!.data.order.currency, 'JPY');
    assert.equal(jpOrder.json!.data.order.totalPaise, 3300);
    assert.equal(jpOrder.json!.data.order.subtotalPaise, 3000);
    assert.equal(jpOrder.json!.data.order.cgstPaise, 300);
    assert.equal(jpOrder.json!.data.order.sgstPaise, 0);

    // Unset tenant CANNOT read Japan order by ID (404)
    const crossOrder = await req(`/orders/${jpOrder.json!.data.order.id}`, {
      session: unset.session,
    });
    assert.equal(crossOrder.status, 404);

    // Mark item sold out -> new orders rejected (409)
    await req(`/menu/items/${jp.itemId}/availability`, {
      method: 'PATCH',
      session: jp.session,
      body: { isAvailable: false },
    });
    const soldOutRes = await req(`/public/qr/${encodeURIComponent(jp.t1Qr.token)}/orders`, {
      method: 'POST',
      body: {
        idempotencyKey: 'jp-order-key-0002',
        items: [{ menuItemId: jp.itemId, quantity: 1 }],
      },
    });
    assert.equal(soldOutRes.status, 409);
  });
});
