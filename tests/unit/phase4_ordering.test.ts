import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildAuthoritativeOrderQuote } from '../../server/modules/catalog/orderPricing.ts';
import type { ResolvedVariantRow } from '../../server/modules/catalog/orderPricing.ts';
import type { MenuItemDto, RestaurantProfileDto } from '../../shared/types/contracts.ts';
import {
  createPublicQrOrderSchema,
  publicCartQuoteSchema,
} from '../../shared/validation/schemas.ts';

function makeTenant(overrides: Partial<RestaurantProfileDto> = {}): RestaurantProfileDto {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    slug: 'global-bistro',
    legalName: 'Global Bistro LLC',
    displayName: 'Global Bistro',
    countryCode: 'US',
    timeZone: 'America/New_York',
    currencyCode: 'USD',
    taxRegistered: true,
    taxName: 'Sales Tax',
    taxId: 'US-12345',
    taxInclusive: false,
    gstin: null,
    gstRegistered: false,
    defaultTaxRateBps: 863,
    contactEmail: 'ops@bistro.example',
    contactPhone: '+14155550199',
    addressLine: '100 Market St',
    addressLine2: null,
    city: 'San Francisco',
    state: 'CA',
    postalCode: '94105',
    isActive: true,
    settings: {
      allowOrderNotes: true,
      showEstimatedPrepTime: true,
      defaultPrepMinutes: 25,
      prepaidOnly: true,
    },
    createdAt: '2026-01-15T12:00:00.000Z',
    updatedAt: '2026-01-15T12:00:00.000Z',
    ...overrides,
  };
}

function makeItem(overrides: Partial<MenuItemDto> = {}): MenuItemDto {
  return {
    id: '22222222-2222-4222-8222-222222222222',
    tenantId: '11111111-1111-4111-8111-111111111111',
    categoryId: '33333333-3333-4333-8333-333333333333',
    name: 'Classic Burger',
    description: 'House sauce',
    pricePaise: 1250,
    taxRateBps: 863,
    imageUrl: null,
    isVeg: false,
    isAvailable: true,
    isActive: true,
    sortOrder: 0,
    archivedAt: null,
    createdAt: '2026-01-15T12:00:00.000Z',
    updatedAt: '2026-01-15T12:00:00.000Z',
    ...overrides,
  };
}

describe('BEGFLOW 2.0 — Phase 4 Step 4A Ordering & Anti-Tamper Unit Tests', () => {
  const itemId = '22222222-2222-4222-8222-222222222222';
  const variantId = '44444444-4444-4444-8444-444444444444';
  const table = { id: '55555555-5555-4555-8555-555555555555', tableCode: 'T1' };

  it('rejects client-submitted prices, totals, tenantId, tableId, or status via strict Zod schemas', () => {
    assert.equal(
      publicCartQuoteSchema.safeParse({
        items: [{ menuItemId: itemId, quantity: 1, unitPricePaise: 1 }],
      }).success,
      false,
    );
    assert.equal(
      publicCartQuoteSchema.safeParse({
        tenantId: '11111111-1111-4111-8111-111111111111',
        items: [{ menuItemId: itemId, quantity: 1 }],
      }).success,
      false,
    );
    assert.equal(
      createPublicQrOrderSchema.safeParse({
        idempotencyKey: 'qr-order-key-1234',
        status: 'PAID',
        items: [{ menuItemId: itemId, quantity: 1 }],
      }).success,
      false,
    );
    assert.equal(
      createPublicQrOrderSchema.safeParse({
        idempotencyKey: 'qr-order-key-1234',
        customerPhone: '9876543210', // missing country code
        items: [{ menuItemId: itemId, quantity: 1 }],
      }).success,
      false,
    );
    const valid = createPublicQrOrderSchema.safeParse({
      idempotencyKey: 'qr-order-key-1234',
      customerName: 'Alex',
      customerPhone: '+1 415 555 0199',
      items: [{ menuItemId: itemId, variantId, quantity: 2, notes: 'No onions' }],
    });
    assert.equal(valid.success, true);
    if (valid.success) {
      assert.equal(valid.data.customerPhone, '+14155550199');
    }
  });

  it('computes authoritative prices with variants and satisfies migration 0004 CHECK invariants in exclusive & inclusive modes', () => {
    const item = makeItem();
    const variant: ResolvedVariantRow = {
      id: variantId,
      tenantId: item.tenantId,
      menuItemId: item.id,
      optionGroup: null,
      label: 'Double Patty',
      priceDeltaMinor: 350, // 1250 + 350 = 1600
      isAvailable: true,
      sortOrder: 0,
    };
    const itemMap = new Map([[item.id, item]]);
    const variantMap = new Map([[variant.id, variant]]);

    // US tax-exclusive (8.63%)
    const us = buildAuthoritativeOrderQuote({
      tenant: makeTenant(),
      table,
      items: [{ menuItemId: item.id, variantId: variant.id, quantity: 2 }],
      menuItemMap: itemMap,
      variantMap,
      nowIso: '2026-01-15T18:00:00.000Z',
    }).quote;
    assert.equal(us.currencyCode, 'USD');
    assert.equal(us.lines[0].unitPriceMinor, 1600);
    assert.equal(us.netSubtotalMinor, 3200);
    assert.equal(us.primaryTaxMinor + us.secondaryTaxMinor, us.totalTaxMinor);
    assert.equal(us.netSubtotalMinor + us.totalTaxMinor, us.totalMinor);
    assert.equal(us.secondaryTaxMinor, 0); // unsplit outside India GST
    assert.equal(us.lines[0].lineNetMinor + us.lines[0].lineTaxMinor, us.lines[0].lineTotalMinor);
    assert.ok(us.estimatedReadyTime && /EST|GMT-5/.test(us.estimatedReadyTime));

    // UK tax-inclusive (20% VAT)
    const gbItem = makeItem({ pricePaise: 1200, taxRateBps: 2000 });
    const gb = buildAuthoritativeOrderQuote({
      tenant: makeTenant({
        countryCode: 'GB',
        currencyCode: 'GBP',
        timeZone: 'Europe/London',
        taxName: 'VAT',
        taxInclusive: true,
        defaultTaxRateBps: 2000,
      }),
      table,
      items: [{ menuItemId: gbItem.id, quantity: 1 }],
      menuItemMap: new Map([[gbItem.id, gbItem]]),
      variantMap: new Map(),
      nowIso: '2026-07-15T12:00:00.000Z',
    }).quote;
    assert.equal(gb.totalMinor, 1200);
    assert.equal(gb.totalTaxMinor, 200);
    assert.equal(gb.netSubtotalMinor, 1000);
    assert.equal(gb.netSubtotalMinor + gb.primaryTaxMinor + gb.secondaryTaxMinor, gb.totalMinor);
    assert.ok(gb.estimatedReadyTime && /BST|GMT\+1/.test(gb.estimatedReadyTime));
  });

  it('fails closed on unset currency, sold-out items/variants, disabled notes, and cross-tenant items', () => {
    const item = makeItem();
    const itemMap = new Map([[item.id, item]]);

    assert.throws(
      () =>
        buildAuthoritativeOrderQuote({
          tenant: makeTenant({ currencyCode: null }),
          table,
          items: [{ menuItemId: item.id, quantity: 1 }],
          menuItemMap: itemMap,
          variantMap: new Map(),
          nowIso: '2026-01-15T18:00:00.000Z',
        }),
      /CURRENCY_NOT_CONFIGURED|configure an ISO 4217 currency/i,
    );

    assert.throws(
      () =>
        buildAuthoritativeOrderQuote({
          tenant: makeTenant({
            settings: {
              allowOrderNotes: false,
              showEstimatedPrepTime: false,
              defaultPrepMinutes: 20,
              prepaidOnly: true,
            },
          }),
          table,
          items: [{ menuItemId: item.id, quantity: 1, notes: 'Extra hot' }],
          menuItemMap: itemMap,
          variantMap: new Map(),
          nowIso: '2026-01-15T18:00:00.000Z',
        }),
      /not currently accepting item notes/i,
    );

    const otherTenantItem = makeItem({ tenantId: '99999999-9999-4999-8999-999999999999' });
    assert.throws(
      () =>
        buildAuthoritativeOrderQuote({
          tenant: makeTenant(),
          table,
          items: [{ menuItemId: otherTenantItem.id, quantity: 1 }],
          menuItemMap: new Map([[otherTenantItem.id, otherTenantItem]]),
          variantMap: new Map(),
          nowIso: '2026-01-15T18:00:00.000Z',
        }),
      /unavailable/i,
    );

    const soldOutVariant: ResolvedVariantRow = {
      id: variantId,
      tenantId: item.tenantId,
      menuItemId: item.id,
      optionGroup: null,
      label: 'Truffle',
      priceDeltaMinor: 500,
      isAvailable: false,
      sortOrder: 0,
    };
    assert.throws(
      () =>
        buildAuthoritativeOrderQuote({
          tenant: makeTenant(),
          table,
          items: [{ menuItemId: item.id, variantId: soldOutVariant.id, quantity: 1 }],
          menuItemMap: itemMap,
          variantMap: new Map([[soldOutVariant.id, soldOutVariant]]),
          nowIso: '2026-01-15T18:00:00.000Z',
        }),
      /currently unavailable/i,
    );
  });
});
