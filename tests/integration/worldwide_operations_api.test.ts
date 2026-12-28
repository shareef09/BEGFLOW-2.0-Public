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
  PublicCustomerMenuDto,
  RestaurantProfileDto,
  SessionInfoDto,
  StaffMemberDto,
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

describe('BEGFLOW 2.0 — Step 3D Global Restaurant Operations API Integration Tests (InMemoryDevCatalogStore)', () => {
  let server: http.Server;
  let baseUrl = '';
  const store = createIsolatedMemoryStore();

  before(async () => {
    const app = express();
    app.use(requestIdMiddleware);
    app.use(cookieParser());
    app.use(express.json({ limit: '1mb' }));
    app.use('/api/v1', createPhase2Router(store, { publicQrMaxRequests: 50, onboardingMaxRequests: 20 }));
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

  it('persists international operational settings and surfaces them on the signed public QR menu', async () => {
    const onboard = await req('/restaurants/onboard', {
      method: 'POST',
      body: {
        displayName: 'Thames Kitchen',
        legalName: 'Thames Kitchen Ltd',
        slug: 'thames-kitchen-ops',
        ownerName: 'Oliver Grant',
        ownerEmail: 'oliver@thames.example',
        ownerPassword: 'SecurePassword123',
        countryCode: 'GB',
        currencyCode: 'GBP',
        timeZone: 'Europe/London',
        contactPhone: '+44 20 7946 0958',
        addressLine: '10 Fleet Street',
        city: 'London',
        postalCode: 'EC4Y 1AA',
        taxRegistered: true,
        taxName: 'VAT',
        taxId: 'GB123456789',
        taxInclusive: true,
        defaultTaxRateBps: 2000,
      },
    });
    assert.equal(onboard.status, 201);
    const session: ClientSession = {
      cookieHeader: extractCookies(onboard.res),
      csrfToken: onboard.json!.data.session.csrfToken,
    };

    // Update operational settings including showEstimatedPrepTime: false
    const updated = await req('/restaurant/profile', {
      method: 'PATCH',
      session,
      body: {
        settings: {
          defaultPrepMinutes: 35,
          showEstimatedPrepTime: false,
          allowOrderNotes: false,
          dineInTagline: 'Wood-fired British kitchen',
        },
      },
    });
    assert.equal(updated.status, 200);
    const profile = updated.json!.data as RestaurantProfileDto;
    assert.equal(profile.countryCode, 'GB');
    assert.equal(profile.currencyCode, 'GBP');
    assert.equal(profile.timeZone, 'Europe/London');
    assert.equal(profile.contactPhone, '+442079460958');
    assert.equal(profile.settings.defaultPrepMinutes, 35);
    assert.equal(profile.settings.showEstimatedPrepTime, false);
    assert.equal(profile.settings.allowOrderNotes, false);

    // Create category, menu item, and table QR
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
        name: 'Fish & Chips',
        pricePaise: 1450,
        taxRateBps: 2000,
        isVeg: false,
        isAvailable: true,
        sortOrder: 0,
      },
    });
    assert.equal(item.status, 201);

    const tbl = await req('/tables', {
      method: 'POST',
      session,
      body: { tableCode: 'T1', displayName: 'Window Table', seatingCapacity: 4 },
    });
    assert.equal(tbl.status, 201);
    const qrBundle = tbl.json!.data as TableQrBundleDto;

    // Fetch public QR menu and verify worldwide operational fields
    const menuRes = await req(`/public/qr/${encodeURIComponent(qrBundle.token)}/menu`);
    assert.equal(menuRes.status, 200);
    const menu = menuRes.json!.data as PublicCustomerMenuDto;
    assert.equal(menu.restaurant.countryCode, 'GB');
    assert.equal(menu.restaurant.city, 'London');
    assert.equal(menu.restaurant.contactPhone, '+442079460958');
    assert.equal(menu.restaurant.currencyCode, 'GBP');
    assert.equal(menu.restaurant.timeZone, 'Europe/London');
    assert.equal(menu.restaurant.taxName, 'VAT');
    assert.equal(menu.restaurant.taxInclusive, true);
    assert.equal(menu.restaurant.showEstimatedPrepTime, false);
    assert.equal(menu.restaurant.defaultPrepMinutes, 35);
    assert.equal(menu.restaurant.allowOrderNotes, false);
    assert.equal(menu.categories[0].items[0].pricePaise, 1450);
    assert.equal(menu.categories[0].items[0].taxRateBps, 2000);
  });

  it('keeps tenant operational settings, QR menus, staff activity, and session timestamps strictly isolated across countries', async () => {
    const dubai = await req('/restaurants/onboard', {
      method: 'POST',
      body: {
        displayName: 'Marina Grill',
        legalName: 'Marina Grill LLC',
        slug: 'marina-grill-ops',
        ownerName: 'Layla Hassan',
        ownerEmail: 'layla@marina.example',
        ownerPassword: 'SecurePassword123',
        countryCode: 'AE',
        currencyCode: 'AED',
        timeZone: 'Asia/Dubai',
        contactPhone: '+971 50 123 4567',
        addressLine: 'Al Wasl Road',
        city: 'Dubai',
        state: 'Dubai',
        taxRegistered: true,
        taxName: 'VAT',
        taxId: '100234567800003',
        taxInclusive: false,
        defaultTaxRateBps: 500,
      },
    });
    assert.equal(dubai.status, 201);
    const dubaiSession: ClientSession = {
      cookieHeader: extractCookies(dubai.res),
      csrfToken: dubai.json!.data.session.csrfToken,
    };

    const tokyo = await req('/restaurants/onboard', {
      method: 'POST',
      body: {
        displayName: 'Shibuya Ramen',
        legalName: 'Shibuya Ramen KK',
        slug: 'shibuya-ramen-ops',
        ownerName: 'Kenji Sato',
        ownerEmail: 'kenji@shibuya.example',
        ownerPassword: 'SecurePassword123',
        countryCode: 'JP',
        currencyCode: 'JPY',
        timeZone: 'Asia/Tokyo',
        contactPhone: '+81 3 5555 0199',
        addressLine: '1-2-3 Dogenzaka',
        city: 'Tokyo',
        postalCode: '150-0043',
        taxRegistered: true,
        taxName: 'Consumption Tax',
        taxInclusive: true,
        defaultTaxRateBps: 1000,
      },
    });
    assert.equal(tokyo.status, 201);
    const tokyoSession: ClientSession = {
      cookieHeader: extractCookies(tokyo.res),
      csrfToken: tokyo.json!.data.session.csrfToken,
    };

    const dubaiTable = await req('/tables', {
      method: 'POST',
      session: dubaiSession,
      body: { tableCode: 'D1', displayName: 'Terrace 1', seatingCapacity: 4 },
    });
    assert.equal(dubaiTable.status, 201);
    const dubaiQr = dubaiTable.json!.data as TableQrBundleDto;

    const dubaiMenu = await req(`/public/qr/${encodeURIComponent(dubaiQr.token)}/menu`);
    assert.equal(dubaiMenu.status, 200);
    assert.equal(dubaiMenu.json!.data.restaurant.currencyCode, 'AED');
    assert.equal(dubaiMenu.json!.data.restaurant.timeZone, 'Asia/Dubai');
    assert.equal(dubaiMenu.json!.data.restaurant.contactPhone, '+971501234567');
    assert.equal(dubaiMenu.json!.data.restaurant.showEstimatedPrepTime, true);

    // Tokyo owner cannot read Dubai staff list or sessions
    const tokyoStaffRes = await req('/staff', { session: tokyoSession });
    assert.equal(tokyoStaffRes.status, 200);
    const tokyoMembers = tokyoStaffRes.json!.data.members as StaffMemberDto[];
    assert.equal(tokyoMembers.length, 1);
    assert.equal(tokyoMembers[0].email, 'kenji@shibuya.example');
    assert.ok(Date.parse(tokyoMembers[0].createdAt) > 0);

    const tokyoSessionsRes = await req('/auth/sessions', { session: tokyoSession });
    assert.equal(tokyoSessionsRes.status, 200);
    const tokyoSessions = tokyoSessionsRes.json!.data as SessionInfoDto[];
    assert.ok(tokyoSessions.length >= 1);
    assert.ok(Date.parse(tokyoSessions[0].createdAt) > 0);
    assert.ok(Date.parse(tokyoSessions[0].expiresAt) > 0);
  });
});
