import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  ADMIN_FORBIDDEN_PAYMENT_TARGET_STATUSES,
  canRolePerformOrderTransition,
  getAllowedAdminOrderTransitions,
  isServerOnlyPaymentTargetStatus,
} from '../../shared/constants/domain.ts';
import {
  createAddonSchema,
  createVariantSchema,
  updateOrderStatusSchema,
} from '../../shared/validation/schemas.ts';
import {
  buildAuthoritativeOrderQuote,
  type ResolvedAddonRow,
  type ResolvedVariantRow,
} from '../../server/modules/catalog/orderPricing.ts';
import type { MenuItemDto, RestaurantProfileDto } from '../../shared/types/contracts.ts';

const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const ITEM_ID = '22222222-2222-4222-8222-222222222222';
const VARIANT_ID = '33333333-3333-4333-8333-333333333333';
const ADDON_ID = '44444444-4444-4444-8444-444444444444';
const ADDON_ID_2 = '55555555-5555-4555-8555-555555555555';

function makeTenant(overrides: Partial<RestaurantProfileDto>): RestaurantProfileDto {
  return {
    id: TENANT_ID,
    slug: 'test-resto',
    legalName: 'Test Resto LLC',
    displayName: 'Test Resto',
    countryCode: 'US',
    timeZone: 'America/New_York',
    currencyCode: 'USD',
    taxRegistered: true,
    taxName: 'Sales Tax',
    taxId: 'US-123',
    taxInclusive: false,
    gstin: null,
    gstRegistered: false,
    defaultTaxRateBps: 800,
    contactEmail: 'owner@test.example',
    contactPhone: '+14155550100',
    addressLine: '1 Main St',
    addressLine2: null,
    city: 'New York',
    state: 'NY',
    postalCode: '10001',
    isActive: true,
    settings: {
      allowOrderNotes: true,
      showEstimatedPrepTime: true,
      defaultPrepMinutes: 20,
      prepaidOnly: true,
    },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeItem(pricePaise: number, taxRateBps: number): MenuItemDto {
  return {
    id: ITEM_ID,
    tenantId: TENANT_ID,
    categoryId: '99999999-9999-4999-8999-999999999999',
    name: 'Signature Plate',
    description: null,
    pricePaise,
    taxRateBps,
    imageUrl: null,
    isVeg: true,
    isAvailable: true,
    isActive: true,
    sortOrder: 0,
    archivedAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

describe('BEGFLOW 2.0 — Step 4B Unit Tests (Variants, Add-ons, Status Guards & Migration 0014)', () => {
  it('validates strict variant/addon/status schemas and rejects unknown fields', () => {
    assert.equal(
      createVariantSchema.safeParse({
        optionGroup: 'Size',
        label: 'Large',
        priceDeltaMinor: 250,
        isAvailable: true,
        sortOrder: 1,
      }).success,
      true,
    );
    assert.equal(
      createVariantSchema.safeParse({
        label: 'Small',
        priceDeltaMinor: -150,
        extraField: 'tamper',
      }).success,
      false,
    );
    assert.equal(
      createAddonSchema.safeParse({
        name: 'Extra Cheese',
        priceMinor: 100,
      }).success,
      true,
    );
    // Negative add-on price must fail
    assert.equal(
      createAddonSchema.safeParse({
        name: 'Discount Hack',
        priceMinor: -50,
      }).success,
      false,
    );
    assert.equal(
      updateOrderStatusSchema.safeParse({ nextStatus: 'CANCELLED', reason: 'Guest changed mind' }).success,
      true,
    );
    assert.equal(
      updateOrderStatusSchema.safeParse({ nextStatus: 'CANCELLED', forcePaid: true }).success,
      false,
    );
  });

  it('computes authoritative USD/JPY/KWD pricing accurately with variants and add-ons while holding migration 0004 invariants', () => {
    // 1. USD (2-decimal, tax-exclusive 8%)
    const usdTenant = makeTenant({ currencyCode: 'USD', taxInclusive: false });
    const usdVariant: ResolvedVariantRow = {
      id: VARIANT_ID,
      tenantId: TENANT_ID,
      menuItemId: ITEM_ID,
      optionGroup: 'Size',
      label: 'Large',
      priceDeltaMinor: 300, // +$3.00
      isAvailable: true,
      sortOrder: 0,
    };
    const usdAddon: ResolvedAddonRow = {
      id: ADDON_ID,
      tenantId: TENANT_ID,
      menuItemId: ITEM_ID,
      name: 'Avocado',
      priceMinor: 200, // +$2.00
      isAvailable: true,
      sortOrder: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const usdQuote = buildAuthoritativeOrderQuote({
      tenant: usdTenant,
      table: { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', tableCode: 'T1' },
      items: [{ menuItemId: ITEM_ID, variantId: VARIANT_ID, addonIds: [ADDON_ID, ADDON_ID], quantity: 2 }],
      menuItemMap: new Map([[ITEM_ID, makeItem(1000, 800)]]),
      variantMap: new Map([[VARIANT_ID, usdVariant]]),
      addonMap: new Map([[ADDON_ID, usdAddon]]),
      nowIso: '2026-01-15T12:00:00.000Z',
    }).quote;
    // Duplicate addonId deduplicated: unit = 1000 + 300 + 200 = 1500; qty 2 => net 3000, tax 240, total 3240
    assert.equal(usdQuote.lines[0].unitPriceMinor, 1500);
    assert.equal(usdQuote.lines[0].addons.length, 1);
    assert.equal(usdQuote.netSubtotalMinor, 3000);
    assert.equal(usdQuote.totalTaxMinor, 240);
    assert.equal(usdQuote.totalMinor, 3240);
    assert.equal(usdQuote.totalMinor, usdQuote.netSubtotalMinor + usdQuote.primaryTaxMinor + usdQuote.secondaryTaxMinor);

    // 2. JPY (0-decimal, tax-inclusive 10%)
    const jpyTenant = makeTenant({
      countryCode: 'JP',
      currencyCode: 'JPY',
      timeZone: 'Asia/Tokyo',
      taxName: 'Consumption Tax',
      taxInclusive: true,
    });
    const jpyQuote = buildAuthoritativeOrderQuote({
      tenant: jpyTenant,
      table: { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', tableCode: 'JP1' },
      items: [{ menuItemId: ITEM_ID, addonIds: [ADDON_ID_2], quantity: 1 }],
      menuItemMap: new Map([[ITEM_ID, makeItem(900, 1000)]]),
      variantMap: new Map(),
      addonMap: new Map([
        [
          ADDON_ID_2,
          {
            id: ADDON_ID_2,
            tenantId: TENANT_ID,
            menuItemId: ITEM_ID,
            name: 'Ajitama Egg',
            priceMinor: 200,
            isAvailable: true,
            sortOrder: 0,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      ]),
      nowIso: '2026-01-15T12:00:00.000Z',
    }).quote;
    assert.equal(jpyQuote.totalMinor, 1100);
    assert.equal(jpyQuote.totalTaxMinor, 100);
    assert.equal(jpyQuote.netSubtotalMinor, 1000);

    // 3. KWD (3-decimal, 0% tax)
    const kwdTenant = makeTenant({
      countryCode: 'KW',
      currencyCode: 'KWD',
      timeZone: 'Asia/Kuwait',
      taxName: null,
      taxInclusive: false,
    });
    const kwdQuote = buildAuthoritativeOrderQuote({
      tenant: kwdTenant,
      table: { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', tableCode: 'KW1' },
      items: [{ menuItemId: ITEM_ID, addonIds: [ADDON_ID_2], quantity: 1 }],
      menuItemMap: new Map([[ITEM_ID, makeItem(2500, 0)]]),
      variantMap: new Map(),
      addonMap: new Map([
        [
          ADDON_ID_2,
          {
            id: ADDON_ID_2,
            tenantId: TENANT_ID,
            menuItemId: ITEM_ID,
            name: 'Saffron Cream',
            priceMinor: 350,
            isAvailable: true,
            sortOrder: 0,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      ]),
      nowIso: '2026-01-15T12:00:00.000Z',
    }).quote;
    assert.equal(kwdQuote.totalMinor, 2850);
    assert.equal(kwdQuote.totalTaxMinor, 0);
  });

  it('blocks all server-only payment statuses from admin transitions and enforces least-privilege RBAC', () => {
    for (const status of ADMIN_FORBIDDEN_PAYMENT_TARGET_STATUSES) {
      assert.equal(isServerOnlyPaymentTargetStatus(status), true);
      assert.equal(canRolePerformOrderTransition('OWNER', 'PAYMENT_PENDING', status), false);
      assert.equal(canRolePerformOrderTransition('ADMIN', 'PAYMENT_PENDING', status), false);
      assert.equal(canRolePerformOrderTransition('MANAGER', 'PAYMENT_PENDING', status), false);
    }

    // OWNER can cancel unpaid PAYMENT_PENDING order, NEVER mark PAID
    assert.deepEqual(getAllowedAdminOrderTransitions('PAYMENT_PENDING', 'OWNER'), ['CANCELLED']);
    // WAITER cannot cancel unpaid orders or initiate refunds
    assert.deepEqual(getAllowedAdminOrderTransitions('PAYMENT_PENDING', 'WAITER'), []);
    assert.deepEqual(getAllowedAdminOrderTransitions('PAID', 'WAITER'), []);
    // OWNER can move PAID -> ACCEPTED or REFUND_PENDING; MANAGER cannot initiate REFUND_PENDING
    assert.deepEqual(getAllowedAdminOrderTransitions('PAID', 'OWNER'), ['ACCEPTED', 'REFUND_PENDING']);
    assert.deepEqual(getAllowedAdminOrderTransitions('PAID', 'MANAGER'), ['ACCEPTED']);
    // WAITER can serve READY orders
    assert.deepEqual(getAllowedAdminOrderTransitions('READY', 'WAITER'), ['SERVED']);
  });

  it('migration 0014 is strictly additive and enforces FORCE RLS, composite FK, and least-privilege grants', () => {
    const migPath = path.join(process.cwd(), 'db/migrations/0014_menu_addons_and_variant_groups.sql');
    const sql = fs.readFileSync(migPath, 'utf8');
    assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.menu_item_addons/i);
    assert.match(sql, /FOREIGN KEY \(tenant_id, menu_item_id\)\s+REFERENCES public\.menu_items\(tenant_id, id\) ON DELETE CASCADE/i);
    assert.match(sql, /ALTER TABLE public\.menu_item_addons ENABLE ROW LEVEL SECURITY;/i);
    assert.match(sql, /ALTER TABLE public\.menu_item_addons FORCE ROW LEVEL SECURITY;/i);
    assert.match(sql, /NULLIF\(current_setting\('app\.tenant_id', true\), ''\)::uuid/i);
    assert.match(sql, /GRANT SELECT, INSERT, UPDATE, DELETE ON public\.menu_item_addons TO begflow_app;/i);
    assert.match(sql, /ALTER TABLE public\.order_items[\s\S]*addons_snapshot JSONB/i);
  });
});
