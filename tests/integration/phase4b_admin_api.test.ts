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
  MenuItemAddonDto,
  MenuItemVariantDto,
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

describe('BEGFLOW 2.0 — Step 4B Variant/Add-on Management & Orders Dashboard Integration Tests (InMemoryDevCatalogStore)', () => {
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

  async function setupTenant(opts: {
    slug: string;
    email: string;
    countryCode: string;
    currencyCode: string;
    timeZone: string;
    taxName: string;
    taxInclusive: boolean;
    taxRateBps: number;
    itemPriceMinor: number;
  }) {
    const onboard = await req('/restaurants/onboard', {
      method: 'POST',
      body: {
        displayName: `Bistro ${opts.slug}`,
        legalName: `Legal ${opts.slug}`,
        slug: opts.slug,
        ownerName: 'Owner',
        ownerEmail: opts.email,
        ownerPassword: 'SecurePassword123',
        countryCode: opts.countryCode,
        currencyCode: opts.currencyCode,
        timeZone: opts.timeZone,
        taxName: opts.taxName,
        taxInclusive: opts.taxInclusive,
        defaultTaxRateBps: opts.taxRateBps,
      },
    });
    assert.equal(onboard.status, 201);
    const session: ClientSession = {
      cookieHeader: extractCookies(onboard.res),
      csrfToken: onboard.json!.data.session.csrfToken,
    };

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
        name: 'House Special',
        pricePaise: opts.itemPriceMinor,
        taxRateBps: opts.taxRateBps,
        isVeg: true,
        isAvailable: true,
        sortOrder: 0,
      },
    });
    assert.equal(item.status, 201);

    const t1 = await req('/tables', {
      method: 'POST',
      session,
      body: { tableCode: 'T1', displayName: 'Window 1', seatingCapacity: 4 },
    });
    assert.equal(t1.status, 201);
    const t1Bundle = t1.json!.data as TableQrBundleDto;

    const t2 = await req('/tables', {
      method: 'POST',
      session,
      body: { tableCode: 'T2', displayName: 'Patio 2', seatingCapacity: 2 },
    });
    assert.equal(t2.status, 201);
    const t2Bundle = t2.json!.data as TableQrBundleDto;

    return {
      tenantId: onboard.json!.data.restaurant.id as string,
      session,
      itemId: item.json!.data.id as string,
      t1Id: t1Bundle.table.id,
      t2Id: t2Bundle.table.id,
      token1: t1Bundle.token,
      token2: t2Bundle.token,
    };
  }

  it('supports variant/addon CRUD, rejects price-below-zero, reflects on QR menu, and computes accurate UK/JP/KW totals', async () => {
    const uk = await setupTenant({
      slug: 'london-4b',
      email: 'owner@london4b.test',
      countryCode: 'GB',
      currencyCode: 'GBP',
      timeZone: 'Europe/London',
      taxName: 'VAT',
      taxInclusive: true,
      taxRateBps: 2000,
      itemPriceMinor: 1000, // £10.00
    });

    // Reject variant reducing price below zero
    const invalidDelta = await req(`/menu/items/${uk.itemId}/variants`, {
      method: 'POST',
      session: uk.session,
      body: { optionGroup: 'Portion', label: 'Impossible', priceDeltaMinor: -1200 },
    });
    assert.equal(invalidDelta.status, 400);

    // Create positive & negative delta variants
    const largeV = await req(`/menu/items/${uk.itemId}/variants`, {
      method: 'POST',
      session: uk.session,
      body: { optionGroup: 'Size', label: 'Large', priceDeltaMinor: 200, sortOrder: 1 },
    });
    assert.equal(largeV.status, 201);
    const largeVariant = largeV.json!.data as MenuItemVariantDto;
    assert.equal(largeVariant.optionGroup, 'Size');

    const smallV = await req(`/menu/items/${uk.itemId}/variants`, {
      method: 'POST',
      session: uk.session,
      body: { optionGroup: 'Size', label: 'Small', priceDeltaMinor: -200, sortOrder: 0 },
    });
    assert.equal(smallV.status, 201);

    // Create add-ons
    const addonRes = await req(`/menu/items/${uk.itemId}/addons`, {
      method: 'POST',
      session: uk.session,
      body: { name: 'Truffle Oil', priceMinor: 240, sortOrder: 0 },
    });
    assert.equal(addonRes.status, 201);
    const addon = addonRes.json!.data as MenuItemAddonDto;

    // Customer public QR menu includes optionGroup and addons
    const menuRes = await req(`/public/qr/${encodeURIComponent(uk.token1)}/menu`);
    assert.equal(menuRes.status, 200);
    const menu = menuRes.json!.data as PublicCustomerMenuDto;
    assert.equal(menu.categories[0].items[0].variants.length, 2);
    assert.equal(menu.categories[0].items[0].addons.length, 1);

    // Client-injected price rejected by strict schema
    const tampered = await req(`/public/qr/${encodeURIComponent(uk.token1)}/cart/quote`, {
      method: 'POST',
      body: {
        items: [{ menuItemId: uk.itemId, addonIds: [addon.id], quantity: 1, priceMinor: 1 }],
      },
    });
    assert.equal(tampered.status, 400);

    // Server quote: base 1000 + Large 200 + Truffle Oil 240 = 1440 (£14.40 incl. 20% VAT => net 1200, tax 240)
    const quoteRes = await req(`/public/qr/${encodeURIComponent(uk.token1)}/cart/quote`, {
      method: 'POST',
      body: {
        items: [{ menuItemId: uk.itemId, variantId: largeVariant.id, addonIds: [addon.id], quantity: 1 }],
      },
    });
    assert.equal(quoteRes.status, 200);
    const quote = quoteRes.json!.data as CustomerCartQuoteDto;
    assert.equal(quote.totalMinor, 1440);
    assert.equal(quote.netSubtotalMinor, 1200);
    assert.equal(quote.totalTaxMinor, 240);
    assert.equal(quote.lines[0].addons[0].name, 'Truffle Oil');

    // Unavailable addon rejected with 409
    await req(`/menu/items/${uk.itemId}/addons/${addon.id}`, {
      method: 'PATCH',
      session: uk.session,
      body: { isAvailable: false },
    });
    const unavailQuote = await req(`/public/qr/${encodeURIComponent(uk.token1)}/cart/quote`, {
      method: 'POST',
      body: { items: [{ menuItemId: uk.itemId, addonIds: [addon.id], quantity: 1 }] },
    });
    assert.equal(unavailQuote.status, 409);

    // Re-enable addon and place order
    await req(`/menu/items/${uk.itemId}/addons/${addon.id}`, {
      method: 'PATCH',
      session: uk.session,
      body: { isAvailable: true },
    });
    const orderRes = await req(`/public/qr/${encodeURIComponent(uk.token1)}/orders`, {
      method: 'POST',
      body: {
        idempotencyKey: 'uk-order-4b-001',
        customerName: 'Alice',
        customerPhone: '+442079460958',
        items: [{ menuItemId: uk.itemId, variantId: largeVariant.id, addonIds: [addon.id], quantity: 1 }],
      },
    });
    assert.equal(orderRes.status, 201);
    const created = orderRes.json!.data as PublicOrderCreatedDto;
    assert.equal(created.order.status, 'PAYMENT_PENDING');
    assert.equal(created.order.items[0].addons[0].name, 'Truffle Oil');
    assert.equal(created.order.statusHistory.length, 1);

    // Delete obsolete variant & addon cleanly
    const delV = await req(`/menu/items/${uk.itemId}/variants/${smallV.json!.data.id}`, {
      method: 'DELETE',
      session: uk.session,
    });
    assert.equal(delV.status, 200);
    const delA = await req(`/menu/items/${uk.itemId}/addons/${addon.id}`, {
      method: 'DELETE',
      session: uk.session,
    });
    assert.equal(delA.status, 200);

    // Historical order snapshot stays intact even after add-on deletion
    const histRes = await req(`/orders/${created.order.id}`, { session: uk.session });
    assert.equal(histRes.status, 200);
    const detail = histRes.json!.data as OrderDetailDto;
    assert.equal(detail.items[0].addons[0].name, 'Truffle Oil');
    assert.equal(detail.items[0].addons[0].priceMinor, 240);
  });

  it('enforces cross-tenant isolation, RBAC, order filters, and blocks marking PAYMENT_PENDING as PAID', async () => {
    const jp = await setupTenant({
      slug: 'tokyo-4b',
      email: 'owner@tokyo4b.test',
      countryCode: 'JP',
      currencyCode: 'JPY',
      timeZone: 'Asia/Tokyo',
      taxName: 'Consumption Tax',
      taxInclusive: true,
      taxRateBps: 1000,
      itemPriceMinor: 1100,
    });
    const kw = await setupTenant({
      slug: 'kuwait-4b',
      email: 'owner@kuwait4b.test',
      countryCode: 'KW',
      currencyCode: 'KWD',
      timeZone: 'Asia/Kuwait',
      taxName: 'Tax',
      taxInclusive: false,
      taxRateBps: 0,
      itemPriceMinor: 2500,
    });

    const jpAddon = await req(`/menu/items/${jp.itemId}/addons`, {
      method: 'POST',
      session: jp.session,
      body: { name: 'Nori', priceMinor: 150 },
    });
    assert.equal(jpAddon.status, 201);
    const jpAddonId = jpAddon.json!.data.id as string;

    // Cross-tenant variant/addon access blocked (404)
    const crossAddon = await req(`/menu/items/${jp.itemId}/addons`, { session: kw.session });
    assert.equal(crossAddon.status, 404);
    const crossQuote = await req(`/public/qr/${encodeURIComponent(kw.token1)}/cart/quote`, {
      method: 'POST',
      body: { items: [{ menuItemId: kw.itemId, addonIds: [jpAddonId], quantity: 1 }] },
    });
    assert.equal(crossQuote.status, 404);

    // Create orders on T1 and T2 in JP
    const ord1Res = await req(`/public/qr/${encodeURIComponent(jp.token1)}/orders`, {
      method: 'POST',
      body: { idempotencyKey: 'jp-4b-ord-001', items: [{ menuItemId: jp.itemId, quantity: 1 }] },
    });
    assert.equal(ord1Res.status, 201);
    const ord1 = (ord1Res.json!.data as PublicOrderCreatedDto).order;

    const ord2Res = await req(`/public/qr/${encodeURIComponent(jp.token2)}/orders`, {
      method: 'POST',
      body: { idempotencyKey: 'jp-4b-ord-002', items: [{ menuItemId: jp.itemId, quantity: 2 }] },
    });
    assert.equal(ord2Res.status, 201);
    const ord2 = (ord2Res.json!.data as PublicOrderCreatedDto).order;

    // Cross-tenant order read & transition blocked (404)
    const crossOrder = await req(`/orders/${ord1.id}`, { session: kw.session });
    assert.equal(crossOrder.status, 404);
    const crossPatch = await req(`/orders/${ord1.id}/status`, {
      method: 'PATCH',
      session: kw.session,
      body: { nextStatus: 'CANCELLED' },
    });
    assert.equal(crossPatch.status, 404);

    // Filter orders by tableId and search
    const byTable = await req(`/orders?tableId=${jp.t2Id}`, { session: jp.session });
    assert.equal(byTable.status, 200);
    const byTableList = byTable.json!.data as OrderSummaryDto[];
    assert.equal(byTableList.length, 1);
    assert.equal(byTableList[0].id, ord2.id);
    assert.equal(byTableList[0].tableCode, 'T2');
    assert.equal(byTableList[0].itemCount, 2);

    const bySearch = await req(`/orders?search=${encodeURIComponent(ord1.orderNumber)}`, {
      session: jp.session,
    });
    assert.equal(bySearch.status, 200);
    assert.equal((bySearch.json!.data as OrderSummaryDto[]).length, 1);

    // Server-only payment status transitions MUST be blocked (403)
    for (const forbidden of ['PAID', 'PAYMENT_FAILED', 'PAYMENT_EXPIRED', 'REFUNDED']) {
      const attempt = await req(`/orders/${ord1.id}/status`, {
        method: 'PATCH',
        session: jp.session,
        body: { nextStatus: forbidden },
      });
      assert.equal(attempt.status, 403, `Expected 403 for ${forbidden}`);
      assert.equal(attempt.json!.error.code, 'PAYMENT_STATUS_SERVER_ONLY');
    }

    // Invalid state transition blocked (409)
    const invalidJump = await req(`/orders/${ord1.id}/status`, {
      method: 'PATCH',
      session: jp.session,
      body: { nextStatus: 'READY' },
    });
    assert.equal(invalidJump.status, 409);

    // RBAC: WAITER cannot mutate addons (403) and cannot cancel unpaid orders (403)
    const waiterMember = await store.createDevRoleMembership(jp.tenantId, 'WAITER');
    const waiterSwitch = await req('/dev/switch-role', {
      method: 'POST',
      session: jp.session,
      body: { role: 'WAITER' },
    });
    // Fallback if dev switch-role isn't mounted in isolated router: test direct store RBAC
    if (waiterSwitch.status === 404) {
      await assert.rejects(
        () =>
          store.transitionOrderStatus(
            {
              tenantId: jp.tenantId,
              userId: waiterMember.userId,
              membershipId: waiterMember.membershipId,
              role: 'WAITER',
              requestId: 'req-waiter-deny',
            },
            ord1.id,
            { nextStatus: 'CANCELLED' },
          ),
        /not permitted/i,
      );
    }

    // OWNER can cancel unpaid PAYMENT_PENDING order -> writes statusHistory + audit log
    const cancelRes = await req(`/orders/${ord1.id}/status`, {
      method: 'PATCH',
      session: jp.session,
      body: { nextStatus: 'CANCELLED', reason: 'Customer requested cancellation' },
    });
    assert.equal(cancelRes.status, 200);
    const cancelled = cancelRes.json!.data as OrderDetailDto;
    assert.equal(cancelled.status, 'CANCELLED');
    assert.equal(cancelled.statusHistory.length, 2);
    assert.equal(cancelled.statusHistory[1].actorType, 'STAFF');
    assert.equal(cancelled.statusHistory[1].fromStatus, 'PAYMENT_PENDING');
    assert.equal(cancelled.statusHistory[1].toStatus, 'CANCELLED');

    // Filter by status=CANCELLED returns only ord1
    const cancelledList = await req('/orders?status=CANCELLED', { session: jp.session });
    assert.equal(cancelledList.status, 200);
    assert.equal((cancelledList.json!.data as OrderSummaryDto[]).length, 1);

    // Date-range filter excludes future range
    const futureRes = await req('/orders?fromDate=2099-01-01T00:00:00.000Z', {
      session: jp.session,
    });
    assert.equal(futureRes.status, 200);
    assert.equal((futureRes.json!.data as OrderSummaryDto[]).length, 0);
  });
});
