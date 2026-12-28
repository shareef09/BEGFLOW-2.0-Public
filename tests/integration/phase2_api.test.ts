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

interface ClientSession {
  cookieHeader: string;
  csrfToken: string;
  tenantId: string;
  slug: string;
}

function extractCookies(res: Response): Map<string, string> {
  const jar = new Map<string, string>();
  const setCookies =
    typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  for (const raw of setCookies) {
    const pair = raw.split(';')[0];
    const eq = pair.indexOf('=');
    if (eq > 0) {
      jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }
  return jar;
}

function toCookieHeader(jar: Map<string, string>): string {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

describe('BEGFLOW 2.0 — Phase 2 API Integration Tests (InMemoryDevCatalogStore)', () => {
  let server: http.Server;
  let baseUrl = '';

  const store = createIsolatedMemoryStore();

  let tenantA: ClientSession;
  let tenantB: ClientSession;
  let catA1Id = '';
  let catA2Id = '';
  let itemA1Id = '';
  let tableA1Id = '';
  let tableA2Id = '';
  let tableA1Token = '';

  async function req(
    path: string,
    opts: {
      method?: string;
      body?: unknown;
      session?: ClientSession;
      csrfOverride?: string | null;
      origin?: string;
      rawBody?: string;
    } = {},
  ) {
    const headers: Record<string, string> = {};
    if (opts.body !== undefined || opts.rawBody !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (opts.session) {
      headers.Cookie = opts.session.cookieHeader;
      const csrf = opts.csrfOverride === undefined ? opts.session.csrfToken : opts.csrfOverride;
      if (csrf !== null) {
        headers['X-CSRF-Token'] = csrf;
      }
    }
    if (opts.origin) {
      headers.Origin = opts.origin;
    }
    const res = await fetch(`${baseUrl}${path}`, {
      method: opts.method ?? 'GET',
      headers,
      body:
        opts.rawBody !== undefined
          ? opts.rawBody
          : opts.body !== undefined
            ? JSON.stringify(opts.body)
            : undefined,
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, res, json };
  }

  before(async () => {
    const app = express();
    app.use(requestIdMiddleware);
    app.use(cookieParser());
    app.use(express.json({ limit: '1mb' }));
    app.use('/api/v1', createPhase2Router(store, { publicQrMaxRequests: 20, onboardingMaxRequests: 20 }));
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

  it('1. Onboards Restaurant A & B, issues HttpOnly session cookie, and rejects duplicate slug', async () => {
    const resA = await req('/restaurants/onboard', {
      method: 'POST',
      body: {
        slug: 'spice-route-hyd',
        legalName: 'Spice Route Foods Pvt Ltd',
        displayName: 'Spice Route',
        ownerName: 'Aarav Rao',
        ownerEmail: 'aarav@spiceroute.in',
        ownerPassword: 'SpiceRouteOwner123',
        contactPhone: '+919876543210',
        countryCode: 'IN',
        currencyCode: 'INR',
        timeZone: 'Asia/Kolkata',
        city: 'Hyderabad',
        state: 'Telangana',
        postalCode: '500034',
        taxRegistered: true,
        taxName: 'GST',
        taxId: '36ABCDE1234F1Z5',
        gstRegistered: true,
        gstin: '36ABCDE1234F1Z5',
        defaultTaxRateBps: 500,
      },
    });
    assert.equal(resA.status, 201);
    const setCookieA = resA.res.headers.getSetCookie().join('; ');
    assert.match(setCookieA, /begflow_session=.*HttpOnly/i);
    assert.match(setCookieA, /begflow_refresh=.*HttpOnly/i);
    const jarA = extractCookies(resA.res);
    tenantA = {
      cookieHeader: toCookieHeader(jarA),
      csrfToken: resA.json.data.session.csrfToken,
      tenantId: resA.json.data.restaurant.id,
      slug: resA.json.data.restaurant.slug,
    };

    // 2. Duplicate restaurant identifier must fail 409
    const dup = await req('/restaurants/onboard', {
      method: 'POST',
      body: {
        slug: 'spice-route-hyd',
        legalName: 'Fake Clone Pvt Ltd',
        displayName: 'Clone',
        ownerName: 'Bob',
        ownerEmail: 'bob@clone.in',
        ownerPassword: 'ClonePassword123',
        gstRegistered: false,
      },
    });
    assert.equal(dup.status, 409);
    assert.equal(dup.json.error.code, 'DUPLICATE_SLUG');

    // 2b. Duplicate ownerEmail with a NEW slug must fail 409 without hijacking/overwriting existing owner
    const dupEmail = await req('/restaurants/onboard', {
      method: 'POST',
      body: {
        slug: 'attacker-clone-hyd',
        legalName: 'Attacker Clone Pvt Ltd',
        displayName: 'Attacker Clone',
        ownerName: 'Overwritten Name',
        ownerEmail: 'aarav@spiceroute.in',
        ownerPassword: 'AttackerPassword123',
        gstRegistered: false,
      },
    });
    assert.equal(dupEmail.status, 409);
    assert.equal(dupEmail.json.error.code, 'EMAIL_ALREADY_REGISTERED');

    const meA = await req('/auth/me', { session: tenantA });
    assert.equal(meA.status, 200);
    assert.equal(meA.json.data.userName, 'Aarav Rao');

    // Onboard second isolated restaurant B
    const resB = await req('/restaurants/onboard', {
      method: 'POST',
      body: {
        slug: 'malabar-bay-kochi',
        legalName: 'Malabar Bay LLP',
        displayName: 'Malabar Bay',
        ownerName: 'Meera Nair',
        ownerEmail: 'meera@malabarbay.in',
        ownerPassword: 'MalabarOwner123',
        gstRegistered: false,
      },
    });
    assert.equal(resB.status, 201);
    tenantB = {
      cookieHeader: toCookieHeader(extractCookies(resB.res)),
      csrfToken: resB.json.data.session.csrfToken,
      tenantId: resB.json.data.restaurant.id,
      slug: resB.json.data.restaurant.slug,
    };
  });

  it('2. Updates restaurant profile & enforces strict field validation / no tenantId injection', async () => {
    const upd = await req('/restaurant/profile', {
      method: 'PATCH',
      session: tenantA,
      body: {
        displayName: 'Spice Route Kitchen',
        settings: { defaultPrepMinutes: 25, allowOrderNotes: true },
      },
    });
    assert.equal(upd.status, 200);
    assert.equal(upd.json.data.displayName, 'Spice Route Kitchen');
    assert.equal(upd.json.data.settings.defaultPrepMinutes, 25);

    const injected = await req('/restaurant/profile', {
      method: 'PATCH',
      session: tenantA,
      body: {
        displayName: 'Hijack',
        tenantId: tenantB.tenantId,
      },
    });
    assert.equal(injected.status, 400);

    // Turning off gstRegistered must automatically clear stored gstin to null
    const gstOff = await req('/restaurant/profile', {
      method: 'PATCH',
      session: tenantA,
      body: { gstRegistered: false },
    });
    assert.equal(gstOff.status, 200);
    assert.equal(gstOff.json.data.gstRegistered, false);
    assert.equal(gstOff.json.data.gstin, null);

    // Re-enable GST with valid GSTIN
    const gstOn = await req('/restaurant/profile', {
      method: 'PATCH',
      session: tenantA,
      body: { gstRegistered: true, gstin: '36ABCDE1234F1Z5' },
    });
    assert.equal(gstOn.status, 200);
    assert.equal(gstOn.json.data.gstRegistered, true);
    assert.equal(gstOn.json.data.gstin, '36ABCDE1234F1Z5');
  });

  it('3. Performs Category CRUD, duplicate check, and reordering', async () => {
    const c1 = await req('/menu/categories', {
      method: 'POST',
      session: tenantA,
      body: { name: 'Starters', sortOrder: 0, isActive: true },
    });
    assert.equal(c1.status, 201);
    catA1Id = c1.json.data.id;

    const dupCat = await req('/menu/categories', {
      method: 'POST',
      session: tenantA,
      body: { name: 'starters', sortOrder: 1, isActive: true },
    });
    assert.equal(dupCat.status, 409);

    const c2 = await req('/menu/categories', {
      method: 'POST',
      session: tenantA,
      body: { name: 'Biryani', sortOrder: 1, isActive: true },
    });
    assert.equal(c2.status, 201);
    catA2Id = c2.json.data.id;

    const reorder = await req('/menu/categories/reorder', {
      method: 'POST',
      session: tenantA,
      body: { orderedIds: [catA2Id, catA1Id] },
    });
    assert.equal(reorder.status, 200);
    assert.equal(reorder.json.data[0].id, catA2Id);
  });

  it('4. Performs Menu Item CRUD, availability toggle, non-empty category guard & soft archive', async () => {
    const item = await req('/menu/items', {
      method: 'POST',
      session: tenantA,
      body: {
        categoryId: catA1Id,
        name: 'Gobi 65',
        description: 'Crispy cauliflower tossed in curry leaves',
        pricePaise: 24900,
        taxRateBps: 500,
        isVeg: true,
        isAvailable: true,
        sortOrder: 0,
      },
    });
    assert.equal(item.status, 201);
    itemA1Id = item.json.data.id;

    // Cannot delete category while active item exists
    const delBlocked = await req(`/menu/categories/${catA1Id}`, {
      method: 'DELETE',
      session: tenantA,
    });
    assert.equal(delBlocked.status, 409);
    assert.equal(delBlocked.json.error.code, 'CATEGORY_NOT_EMPTY');

    const edit = await req(`/menu/items/${itemA1Id}`, {
      method: 'PATCH',
      session: tenantA,
      body: { pricePaise: 26900 },
    });
    assert.equal(edit.status, 200);
    assert.equal(edit.json.data.pricePaise, 26900);

    const toggle = await req(`/menu/items/${itemA1Id}/availability`, {
      method: 'PATCH',
      session: tenantA,
      body: { isAvailable: false },
    });
    assert.equal(toggle.status, 200);
    assert.equal(toggle.json.data.isAvailable, false);
  });

  it('5. Creates tables, blocks duplicates, and generates real scannable QR bundles', async () => {
    const t1 = await req('/tables', {
      method: 'POST',
      session: tenantA,
      body: { tableCode: 'T1', displayName: 'Window 1', seatingCapacity: 4 },
    });
    assert.equal(t1.status, 201);
    tableA1Id = t1.json.data.table.id;
    tableA1Token = t1.json.data.token;
    assert.match(t1.json.data.qrDataUrl, /^data:image\/png;base64,/);

    const dupTbl = await req('/tables', {
      method: 'POST',
      session: tenantA,
      body: { tableCode: 't1', displayName: 'Duplicate', seatingCapacity: 2 },
    });
    assert.equal(dupTbl.status, 409);

    const t2 = await req('/tables', {
      method: 'POST',
      session: tenantA,
      body: { tableCode: 'T2', displayName: 'Corner 2', seatingCapacity: 6 },
    });
    assert.equal(t2.status, 201);
    tableA2Id = t2.json.data.table.id;
  });

  it('6. Resolves shared restaurant menu from signed QR without manual table input & blocks tamper/rotate/revoke', async () => {
    const pub1 = await req(`/public/qr/${encodeURIComponent(tableA1Token)}/menu`);
    assert.equal(pub1.status, 200);
    assert.equal(pub1.json.data.table.tableCode, 'T1');
    assert.equal(pub1.json.data.restaurant.slug, 'spice-route-hyd');
    assert.equal(pub1.json.data.categories[0].id, catA2Id); // respects reorder!

    // Tampered token rejected
    const tampered = await req(`/public/qr/${encodeURIComponent(`${tableA1Token}x`)}/menu`);
    assert.equal(tampered.status, 403);
    assert.equal(tampered.json.error.code, 'INVALID_QR_TOKEN');

    // Rotate QR version -> old token invalidated immediately
    const rotated = await req(`/tables/${tableA1Id}/qr/rotate`, {
      method: 'POST',
      session: tenantA,
    });
    assert.equal(rotated.status, 200);
    const oldAfterRotate = await req(`/public/qr/${encodeURIComponent(tableA1Token)}/menu`);
    assert.equal(oldAfterRotate.status, 403);
    assert.equal(oldAfterRotate.json.error.code, 'QR_VERSION_EXPIRED');

    const newToken = rotated.json.data.token as string;
    const pubNew = await req(`/public/qr/${encodeURIComponent(newToken)}/menu`);
    assert.equal(pubNew.status, 200);

    // Revoke QR -> even newest token rejected immediately
    const revoked = await req(`/tables/${tableA1Id}/qr/revoke`, {
      method: 'POST',
      session: tenantA,
    });
    assert.equal(revoked.status, 200);
    const afterRevoke = await req(`/public/qr/${encodeURIComponent(newToken)}/menu`);
    assert.equal(afterRevoke.status, 403);
    assert.equal(afterRevoke.json.error.code, 'QR_REVOKED');

    // Table deactivate/reactivate blocks and restores public QR menu access
    const t2Qr = await req(`/tables/${tableA2Id}/qr`, { session: tenantA });
    assert.equal(t2Qr.status, 200);
    const t2Token = t2Qr.json.data.token as string;

    const deactivateT2 = await req(`/tables/${tableA2Id}`, {
      method: 'PATCH',
      session: tenantA,
      body: { isActive: false, displayName: 'Corner Patio 2' },
    });
    assert.equal(deactivateT2.status, 200);
    assert.equal(deactivateT2.json.data.isActive, false);
    assert.equal(deactivateT2.json.data.displayName, 'Corner Patio 2');

    const t2Blocked = await req(`/public/qr/${encodeURIComponent(t2Token)}/menu`);
    assert.equal(t2Blocked.status, 403);
    assert.equal(t2Blocked.json.error.code, 'TABLE_INACTIVE');

    const reactivateT2 = await req(`/tables/${tableA2Id}`, {
      method: 'PATCH',
      session: tenantA,
      body: { isActive: true },
    });
    assert.equal(reactivateT2.status, 200);

    // Reorder items in catA1Id and verify public QR menu returns new item order
    const item2 = await req('/menu/items', {
      method: 'POST',
      session: tenantA,
      body: {
        categoryId: catA1Id,
        name: 'Paneer Tikka',
        pricePaise: 29900,
        taxRateBps: 500,
        isVeg: true,
        isAvailable: true,
        sortOrder: 1,
      },
    });
    assert.equal(item2.status, 201);
    const itemA2Id = item2.json.data.id as string;

    const reorderItems = await req('/menu/items/reorder', {
      method: 'POST',
      session: tenantA,
      body: { orderedIds: [itemA2Id, itemA1Id] },
    });
    assert.equal(reorderItems.status, 200);

    const t2Restored = await req(`/public/qr/${encodeURIComponent(t2Token)}/menu`);
    assert.equal(t2Restored.status, 200);
    const startersCat = t2Restored.json.data.categories.find(
      (c: { id: string }) => c.id === catA1Id,
    );
    assert.ok(startersCat);
    assert.equal(startersCat.items[0].id, itemA2Id);
    assert.equal(startersCat.items[1].id, itemA1Id);
  });

  it('7. Enforces strict cross-tenant isolation between Restaurant A and Restaurant B', async () => {
    // Tenant B cannot see or mutate Tenant A's categories, items, or tables
    const bListItems = await req('/menu/items', { session: tenantB });
    assert.equal(bListItems.status, 200);
    assert.equal(bListItems.json.data.length, 0);

    const bEditAItem = await req(`/menu/items/${itemA1Id}`, {
      method: 'PATCH',
      session: tenantB,
      body: { name: 'Stolen' },
    });
    assert.equal(bEditAItem.status, 404);

    const bCreateInACategory = await req('/menu/items', {
      method: 'POST',
      session: tenantB,
      body: { categoryId: catA1Id, name: 'Cross-Tenant Hack', pricePaise: 10000 },
    });
    assert.equal(bCreateInACategory.status, 404);

    const bRotateATable = await req(`/tables/${tableA2Id}/qr/rotate`, {
      method: 'POST',
      session: tenantB,
    });
    assert.equal(bRotateATable.status, 404);

    const bLogs = await req('/restaurant/audit-logs', { session: tenantB });
    assert.equal(bLogs.status, 200);
    assert.ok(bLogs.json.data.every((l: { tenantId: string }) => l.tenantId === tenantB.tenantId));
  });

  it('8. Blocks unauthenticated, missing CSRF, bad Origin, and revoked sessions', async () => {
    const noAuth = await req('/restaurant/profile');
    assert.equal(noAuth.status, 401);

    const noCsrf = await req('/menu/categories', {
      method: 'POST',
      session: tenantA,
      csrfOverride: null,
      body: { name: 'Drinks' },
    });
    assert.equal(noCsrf.status, 403);

    const badOrigin = await req('/menu/categories', {
      method: 'POST',
      session: tenantA,
      origin: 'https://malicious.example',
      body: { name: 'Drinks' },
    });
    assert.equal(badOrigin.status, 403);

    // Logout revokes session server-side
    const logoutRes = await req('/auth/logout', { method: 'POST', session: tenantB });
    assert.equal(logoutRes.status, 200);
    const afterLogout = await req('/auth/me', { session: tenantB });
    assert.equal(afterLogout.status, 401);
  });

  it('9. Enforces role-based permissions across WAITER, KITCHEN_STAFF, and MANAGER', async () => {
    // Switch session to KITCHEN_STAFF on Tenant A
    const ksRes = await req('/auth/dev-role-session', {
      method: 'POST',
      session: tenantA,
      body: { role: 'KITCHEN_STAFF' },
    });
    assert.equal(ksRes.status, 200);
    const ksSession: ClientSession = {
      cookieHeader: toCookieHeader(extractCookies(ksRes.res)),
      csrfToken: ksRes.json.data.csrfToken,
      tenantId: tenantA.tenantId,
      slug: tenantA.slug,
    };

    // Kitchen staff CAN toggle item availability
    const availOk = await req(`/menu/items/${itemA1Id}/availability`, {
      method: 'PATCH',
      session: ksSession,
      body: { isAvailable: true },
    });
    assert.equal(availOk.status, 200);

    // Kitchen staff CANNOT edit prices, rotate QR, or read audit logs
    assert.equal(
      (
        await req(`/menu/items/${itemA1Id}`, {
          method: 'PATCH',
          session: ksSession,
          body: { pricePaise: 100 },
        })
      ).status,
      403,
    );
    assert.equal(
      (await req(`/tables/${tableA2Id}/qr/rotate`, { method: 'POST', session: ksSession })).status,
      403,
    );
    assert.equal((await req('/restaurant/audit-logs', { session: ksSession })).status, 403);

    // WAITER role: read-only access to profile, categories, items, tables; denied all mutations & audit logs
    const waiterRes = await req('/auth/dev-role-session', {
      method: 'POST',
      session: tenantA,
      body: { role: 'WAITER' },
    });
    assert.equal(waiterRes.status, 200);
    const waiterSession: ClientSession = {
      cookieHeader: toCookieHeader(extractCookies(waiterRes.res)),
      csrfToken: waiterRes.json.data.csrfToken,
      tenantId: tenantA.tenantId,
      slug: tenantA.slug,
    };

    assert.equal((await req('/restaurant/profile', { session: waiterSession })).status, 200);
    assert.equal((await req('/menu/categories', { session: waiterSession })).status, 200);
    assert.equal((await req('/menu/items', { session: waiterSession })).status, 200);
    assert.equal((await req('/tables', { session: waiterSession })).status, 200);

    assert.equal(
      (
        await req('/menu/categories', {
          method: 'POST',
          session: waiterSession,
          body: { name: 'Waiter Hack' },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await req(`/menu/categories/${catA1Id}`, {
          method: 'PATCH',
          session: waiterSession,
          body: { name: 'Renamed By Waiter' },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await req(`/menu/items/${itemA1Id}/availability`, {
          method: 'PATCH',
          session: waiterSession,
          body: { isAvailable: false },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await req(`/menu/items/${itemA1Id}/archive`, {
          method: 'POST',
          session: waiterSession,
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await req('/menu/items/reorder', {
          method: 'POST',
          session: waiterSession,
          body: { orderedIds: [itemA1Id] },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await req('/tables', {
          method: 'POST',
          session: waiterSession,
          body: { tableCode: 'T99', displayName: 'Fake', seatingCapacity: 2 },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await req(`/tables/${tableA2Id}`, {
          method: 'PATCH',
          session: waiterSession,
          body: { isActive: false },
        })
      ).status,
      403,
    );
    assert.equal(
      (await req(`/tables/${tableA2Id}/qr/rotate`, { method: 'POST', session: waiterSession }))
        .status,
      403,
    );
    assert.equal(
      (await req(`/tables/${tableA2Id}/qr/revoke`, { method: 'POST', session: waiterSession }))
        .status,
      403,
    );
    assert.equal(
      (
        await req('/restaurant/profile', {
          method: 'PATCH',
          session: waiterSession,
          body: { displayName: 'Waiter Rename' },
        })
      ).status,
      403,
    );
    assert.equal((await req('/restaurant/audit-logs', { session: waiterSession })).status, 403);

    // MANAGER cannot edit restaurant settings (Owner only)
    const mgrRes = await req('/auth/dev-role-session', {
      method: 'POST',
      session: tenantA,
      body: { role: 'MANAGER' },
    });
    const mgrSession: ClientSession = {
      cookieHeader: toCookieHeader(extractCookies(mgrRes.res)),
      csrfToken: mgrRes.json.data.csrfToken,
      tenantId: tenantA.tenantId,
      slug: tenantA.slug,
    };
    assert.equal(
      (
        await req('/restaurant/profile', {
          method: 'PATCH',
          session: mgrSession,
          body: { displayName: 'Unauthorized Rename' },
        })
      ).status,
      403,
    );
    // MANAGER CAN archive item (soft delete)
    assert.equal(
      (await req(`/menu/items/${itemA1Id}/archive`, { method: 'POST', session: mgrSession })).status,
      200,
    );

    // CASHIER role: CAN toggle item availability (menu:stock:toggle) and read catalog;
    // DENIED menu edits, price changes, table/QR mutations, restaurant status, and audit logs.
    const cashierRes = await req('/auth/dev-role-session', {
      method: 'POST',
      session: tenantA,
      body: { role: 'CASHIER' },
    });
    assert.equal(cashierRes.status, 200);
    const cashierSession: ClientSession = {
      cookieHeader: toCookieHeader(extractCookies(cashierRes.res)),
      csrfToken: cashierRes.json.data.csrfToken,
      tenantId: tenantA.tenantId,
      slug: tenantA.slug,
    };
    assert.equal((await req('/restaurant/profile', { session: cashierSession })).status, 200);
    assert.equal((await req('/menu/categories', { session: cashierSession })).status, 200);
    const cashierItemsRes = await req('/menu/items', { session: cashierSession });
    assert.equal(cashierItemsRes.status, 200);
    assert.ok(cashierItemsRes.json.data.length > 0);
    const activeItemId = cashierItemsRes.json.data[0].id as string;
    assert.equal((await req('/tables', { session: cashierSession })).status, 200);
    assert.equal(
      (
        await req(`/menu/items/${activeItemId}/availability`, {
          method: 'PATCH',
          session: cashierSession,
          body: { isAvailable: true },
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await req(`/menu/items/${activeItemId}`, {
          method: 'PATCH',
          session: cashierSession,
          body: { pricePaise: 100 },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await req('/menu/categories', {
          method: 'POST',
          session: cashierSession,
          body: { name: 'Cashier Hack' },
        })
      ).status,
      403,
    );
    assert.equal(
      (await req(`/tables/${tableA2Id}/qr/rotate`, { method: 'POST', session: cashierSession }))
        .status,
      403,
    );
    assert.equal(
      (
        await req('/restaurant/status', {
          method: 'PATCH',
          session: cashierSession,
          body: { isActive: false },
        })
      ).status,
      403,
    );
    assert.equal((await req('/restaurant/audit-logs', { session: cashierSession })).status, 403);

    // OWNER deactivating restaurant immediately blocks public QR menu (403 RESTAURANT_INACTIVE); reactivating restores it
    const t2QrNow = await req(`/tables/${tableA2Id}/qr`, { session: tenantA });
    assert.equal(t2QrNow.status, 200);
    const t2TokenNow = t2QrNow.json.data.token as string;

    const deactivateRest = await req('/restaurant/status', {
      method: 'PATCH',
      session: tenantA,
      body: { isActive: false, reason: 'Maintenance test' },
    });
    assert.equal(deactivateRest.status, 200);
    assert.equal(deactivateRest.json.data.isActive, false);

    const qrWhileRestOff = await req(`/public/qr/${encodeURIComponent(t2TokenNow)}/menu`);
    assert.equal(qrWhileRestOff.status, 403);
    assert.equal(qrWhileRestOff.json.error.code, 'RESTAURANT_INACTIVE');

    const reactivateRest = await req('/restaurant/status', {
      method: 'PATCH',
      session: tenantA,
      body: { isActive: true, reason: 'Maintenance complete' },
    });
    assert.equal(reactivateRest.status, 200);
    assert.equal(reactivateRest.json.data.isActive, true);

    const qrWhileRestOn = await req(`/public/qr/${encodeURIComponent(t2TokenNow)}/menu`);
    assert.equal(qrWhileRestOn.status, 200);
  });

  it('10. Validates bad payloads, unsafe URLs, malformed JSON, 404s, and rate limits public QR', async () => {
    const badGstin = await req('/restaurants/onboard', {
      method: 'POST',
      body: {
        slug: 'bad-gst-cafe',
        legalName: 'Bad GST Cafe',
        displayName: 'Bad GST',
        ownerName: 'Test',
        ownerEmail: 'test@badgst.in',
        ownerPassword: 'BadGstPassword123',
        gstRegistered: true,
        gstin: 'INVALID-GST',
      },
    });
    assert.equal(badGstin.status, 400);

    const badImg = await req('/menu/items', {
      method: 'POST',
      session: tenantA,
      body: {
        categoryId: catA1Id,
        name: 'XSS Test',
        pricePaise: 15000,
        imageUrl: 'javascript:alert(1)',
      },
    });
    assert.equal(badImg.status, 400);

    const malformed = await req('/menu/categories', {
      method: 'POST',
      session: tenantA,
      rawBody: '{bad json',
    });
    assert.equal(malformed.status, 400);

    const missing = await req('/does-not-exist', { session: tenantA });
    assert.equal(missing.status, 404);

    // Exhaust public QR rate limit (configured maxRequests = 20 in test server)
    let saw429 = false;
    for (let i = 0; i < 25; i += 1) {
      const r = await req('/public/qr/invalid.token/menu');
      if (r.status === 429) {
        saw429 = true;
        break;
      }
    }
    assert.equal(saw429, true, 'Public QR endpoint must return 429 when rate limit is exceeded');

    // Audit log recorded administrative changes
    const logs = await req('/restaurant/audit-logs?limit=50', { session: tenantA });
    assert.equal(logs.status, 200);
    const actions = new Set(logs.json.data.map((l: { action: string }) => l.action));
    assert.ok(actions.has('RESTAURANT_REGISTERED'));
    assert.ok(actions.has('MENU_ITEM_PRICE_CHANGED'));
    assert.ok(actions.has('MENU_ITEMS_REORDERED'));
    assert.ok(actions.has('TABLE_UPDATED'));
    assert.ok(actions.has('TABLE_QR_ROTATED'));
    assert.ok(actions.has('TABLE_QR_REVOKED'));
    assert.ok(actions.has('MENU_ITEM_ARCHIVED'));
  });

  it('11. Onboards worldwide restaurants (US, GB, AE, SG, JP) with E.164 phones, adaptive addresses, custom tax rules, currencies, and time zones', async () => {
    const globalFixtures = [
      {
        slug: 'harbor-grill-sf',
        legalName: 'Harbor Grill LLC',
        displayName: 'Harbor Grill',
        ownerName: 'Jamie Rivera',
        ownerEmail: 'jamie@harborgrill.example',
        countryCode: 'US',
        currencyCode: 'USD',
        timeZone: 'America/Los_Angeles',
        contactPhone: '+1 (415) 555-0199',
        expectedPhone: '+14155550199',
        addressLine: '742 Market Street',
        addressLine2: 'Suite 300',
        city: 'San Francisco',
        state: 'CA',
        postalCode: '94103-1234',
        taxRegistered: true,
        taxName: 'Sales Tax',
        taxId: '12-3456789',
        taxInclusive: false,
        defaultTaxRateBps: 863,
      },
      {
        slug: 'soho-table-ldn',
        legalName: 'Soho Table Ltd',
        displayName: 'Soho Table',
        ownerName: 'Oliver Patel',
        ownerEmail: 'oliver@sohotable.example',
        countryCode: 'GB',
        currencyCode: 'GBP',
        timeZone: 'Europe/London',
        contactPhone: '0044 20 7946 0958',
        expectedPhone: '+442079460958',
        addressLine: '14 Soho Square',
        city: 'London',
        postalCode: 'W1D 3QL',
        taxRegistered: true,
        taxName: 'VAT',
        taxId: 'GB123456789',
        taxInclusive: true,
        defaultTaxRateBps: 2000,
      },
      {
        slug: 'al-wasl-kitchen-dxb',
        legalName: 'Al Wasl Kitchen FZ-LLC',
        displayName: 'Al Wasl Kitchen',
        ownerName: 'Layla Hassan',
        ownerEmail: 'layla@alwasl.example',
        countryCode: 'AE',
        currencyCode: 'AED',
        timeZone: 'Asia/Dubai',
        contactPhone: '+971 50 123 4567',
        expectedPhone: '+971501234567',
        addressLine: 'Unit 4, Al Wasl Road',
        city: 'Dubai',
        state: 'Dubai',
        // AE omits postalCode intentionally
        taxRegistered: true,
        taxName: 'VAT',
        taxId: '100234567800003',
        taxInclusive: true,
        defaultTaxRateBps: 500,
      },
      {
        slug: 'bayfront-eats-sg',
        legalName: 'Bayfront Eats Pte Ltd',
        displayName: 'Bayfront Eats',
        ownerName: 'Wei Lin Tan',
        ownerEmail: 'weilin@bayfront.example',
        countryCode: 'SG',
        currencyCode: 'SGD',
        timeZone: 'Asia/Singapore',
        contactPhone: '+65 8123 4567',
        expectedPhone: '+6581234567',
        addressLine: '10 Bayfront Avenue',
        city: 'Singapore',
        // SG omits region/state intentionally
        postalCode: '018956',
        taxRegistered: true,
        taxName: 'GST',
        taxId: '202012345A',
        taxInclusive: false,
        defaultTaxRateBps: 900,
      },
      {
        slug: 'shibuya-noodle-tyo',
        legalName: 'Shibuya Noodle KK',
        displayName: 'Shibuya Noodle',
        ownerName: 'Kenji Sato',
        ownerEmail: 'kenji@shibuyanoodle.example',
        countryCode: 'JP',
        currencyCode: 'JPY',
        timeZone: 'Asia/Tokyo',
        contactPhone: '+81 90-1234-5678',
        expectedPhone: '+819012345678',
        addressLine: '1-1-1 Shibuya',
        city: 'Shibuya-ku',
        state: 'Tokyo',
        postalCode: '150-0002',
        taxRegistered: true,
        taxName: 'Consumption Tax',
        taxId: 'T1234567890123',
        taxInclusive: true,
        defaultTaxRateBps: 1000,
      },
    ];

    const createdSessions: ClientSession[] = [];
    for (const fx of globalFixtures) {
      const res = await req('/restaurants/onboard', {
        method: 'POST',
        body: {
          slug: fx.slug,
          legalName: fx.legalName,
          displayName: fx.displayName,
          ownerName: fx.ownerName,
          ownerEmail: fx.ownerEmail,
          ownerPassword: 'GlobalOwnerPassword123',
          countryCode: fx.countryCode,
          currencyCode: fx.currencyCode,
          timeZone: fx.timeZone,
          contactPhone: fx.contactPhone,
          addressLine: fx.addressLine,
          ...(fx.addressLine2 ? { addressLine2: fx.addressLine2 } : {}),
          city: fx.city,
          ...(fx.state ? { state: fx.state } : {}),
          ...(fx.postalCode ? { postalCode: fx.postalCode } : {}),
          taxRegistered: fx.taxRegistered,
          taxName: fx.taxName,
          taxId: fx.taxId,
          taxInclusive: fx.taxInclusive,
          defaultTaxRateBps: fx.defaultTaxRateBps,
        },
      });
      assert.equal(res.status, 201, `Expected 201 onboarding ${fx.countryCode}`);
      const profile = res.json.data.restaurant;
      assert.equal(profile.countryCode, fx.countryCode);
      assert.equal(profile.currencyCode, fx.currencyCode);
      assert.equal(profile.timeZone, fx.timeZone);
      assert.equal(profile.contactPhone, fx.expectedPhone);
      assert.equal(profile.taxRegistered, true);
      assert.equal(profile.taxName, fx.taxName);
      assert.equal(profile.taxId, fx.taxId);
      assert.equal(profile.taxInclusive, fx.taxInclusive);
      assert.equal(profile.defaultTaxRateBps, fx.defaultTaxRateBps);
      assert.equal(profile.gstin, null, `Non-India ${fx.countryCode} must keep legacy gstin null`);
      assert.equal(profile.gstRegistered, false);

      createdSessions.push({
        cookieHeader: toCookieHeader(extractCookies(res.res)),
        csrfToken: res.json.data.session.csrfToken,
        tenantId: profile.id,
        slug: profile.slug,
      });
    }

    // Verify updating taxRegistered=false clears taxId without leaking to another global tenant
    const ukSession = createdSessions[1];
    const usSession = createdSessions[0];
    const ukOff = await req('/restaurant/profile', {
      method: 'PATCH',
      session: ukSession,
      body: { taxRegistered: false, taxId: null, defaultTaxRateBps: 0 },
    });
    assert.equal(ukOff.status, 200);
    assert.equal(ukOff.json.data.taxRegistered, false);
    assert.equal(ukOff.json.data.taxId, null);
    assert.equal(ukOff.json.data.defaultTaxRateBps, 0);

    const usProfile = await req('/restaurant/profile', { session: usSession });
    assert.equal(usProfile.status, 200);
    assert.equal(usProfile.json.data.currencyCode, 'USD');
    assert.equal(usProfile.json.data.taxRegistered, true);
    assert.equal(usProfile.json.data.taxId, '12-3456789');

    // Global tenant omitting country/currency/tax must NOT default to INR or 5% GST
    const neutral = await req('/restaurants/onboard', {
      method: 'POST',
      body: {
        slug: 'neutral-kitchen-global',
        legalName: 'Neutral Kitchen Co',
        displayName: 'Neutral Kitchen',
        ownerName: 'Pat Lee',
        ownerEmail: 'pat@neutral.example',
        ownerPassword: 'NeutralPassword123',
      },
    });
    assert.equal(neutral.status, 201);
    assert.equal(neutral.json.data.restaurant.countryCode, null);
    assert.equal(neutral.json.data.restaurant.currencyCode, null);
    assert.equal(neutral.json.data.restaurant.timeZone, null);
    assert.equal(neutral.json.data.restaurant.taxRegistered, false);
    assert.equal(neutral.json.data.restaurant.defaultTaxRateBps, 0);
    assert.equal(neutral.json.data.restaurant.taxInclusive, false);

    // Step 3B: Public QR menu returns tenant currencyCode, timeZone, taxName, and taxInclusive
    // (Use a fresh isolated router instance so Test 10's exhausted publicQr rate limiter does not interfere.)
    const globalApp = express();
    globalApp.use(requestIdMiddleware);
    globalApp.use(cookieParser());
    globalApp.use(express.json({ limit: '1mb' }));
    globalApp.use('/api/v1', createPhase2Router(store, { publicQrMaxRequests: 20, onboardingMaxRequests: 20 }));
    globalApp.use('/api/v1', notFoundApiHandler);
    globalApp.use(errorHandlerMiddleware);
    const globalServer = http.createServer(globalApp);
    await new Promise<void>((resolve) => globalServer.listen(0, '127.0.0.1', resolve));
    const globalPort = (globalServer.address() as AddressInfo).port;
    const gReq = async (path: string) => {
      const res = await fetch(`http://127.0.0.1:${globalPort}/api/v1${path}`);
      return { status: res.status, json: await res.json().catch(() => null) };
    };

    try {
      const ukCat = await req('/menu/categories', {
        method: 'POST',
        session: ukSession,
        body: { name: 'Mains', sortOrder: 0, isActive: true },
      });
      assert.equal(ukCat.status, 201);
      const ukItem = await req('/menu/items', {
        method: 'POST',
        session: ukSession,
        body: {
          categoryId: ukCat.json.data.id,
          name: 'Fish and Chips',
          pricePaise: 1450,
          taxRateBps: 2000,
          isVeg: false,
        },
      });
      assert.equal(ukItem.status, 201);
      const ukTable = await req('/tables', {
        method: 'POST',
        session: ukSession,
        body: { tableCode: 'U1', displayName: 'Window U1', seatingCapacity: 4 },
      });
      assert.equal(ukTable.status, 201);
      const ukPublic = await gReq(`/public/qr/${encodeURIComponent(ukTable.json.data.token)}/menu`);
      assert.equal(ukPublic.status, 200);
      assert.equal(ukPublic.json.data.restaurant.currencyCode, 'GBP');
      assert.equal(ukPublic.json.data.restaurant.timeZone, 'Europe/London');
      assert.equal(ukPublic.json.data.restaurant.taxName, 'VAT');
      assert.equal(ukPublic.json.data.restaurant.taxInclusive, true);
      assert.equal(ukPublic.json.data.categories[0].items[0].pricePaise, 1450);

      // JP 0-decimal item + rate > 28% accepted (old India GST cap relaxed)
      const jpSession = createdSessions[4];
      const jpCat = await req('/menu/categories', {
        method: 'POST',
        session: jpSession,
        body: { name: 'Ramen', sortOrder: 0, isActive: true },
      });
      assert.equal(jpCat.status, 201);
      const jpItem = await req('/menu/items', {
        method: 'POST',
        session: jpSession,
        body: {
          categoryId: jpCat.json.data.id,
          name: 'Shoyu Ramen',
          pricePaise: 980,
          taxRateBps: 3000,
          isVeg: false,
        },
      });
      assert.equal(jpItem.status, 201);
      assert.equal(jpItem.json.data.taxRateBps, 3000);

      // Neutral tenant public QR menu must NOT invent INR
      const neutralSession: ClientSession = {
        cookieHeader: toCookieHeader(extractCookies(neutral.res)),
        csrfToken: neutral.json.data.session.csrfToken,
        tenantId: neutral.json.data.restaurant.id,
        slug: neutral.json.data.restaurant.slug,
      };
      const neutralTable = await req('/tables', {
        method: 'POST',
        session: neutralSession,
        body: { tableCode: 'N1', displayName: 'Table N1', seatingCapacity: 2 },
      });
      assert.equal(neutralTable.status, 201);
      const neutralPublic = await gReq(
        `/public/qr/${encodeURIComponent(neutralTable.json.data.token)}/menu`,
      );
      assert.equal(neutralPublic.status, 200);
      assert.equal(neutralPublic.json.data.restaurant.currencyCode, null);
      assert.equal(neutralPublic.json.data.restaurant.taxName, null);
      assert.equal(neutralPublic.json.data.restaurant.taxInclusive, false);
    } finally {
      await new Promise<void>((resolve, reject) =>
        globalServer.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });
});
