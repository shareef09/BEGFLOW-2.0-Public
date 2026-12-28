import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  formatEstimatedReadyTime,
  formatLocationSummary,
  formatOperationalLocaleSummary,
  formatDateTimeInTimeZone,
} from '../../shared/datetime.ts';
import { computeGlobalOrderPricing, formatMoney } from '../../shared/money.ts';
import type { OrderSummaryDto } from '../../shared/types/contracts.ts';

describe('BEGFLOW 2.0 — Step 3D Global Restaurant Operations Unit Tests', () => {
  it('formatEstimatedReadyTime computes order ready ETA in tenant IANA time zone and falls back to UTC', () => {
    const orderPlacedUtc = '2026-01-15T23:45:00.000Z';

    // Midnight rollover in UTC (+25 min -> 00:10 UTC)
    const utcEta = formatEstimatedReadyTime(25, orderPlacedUtc, null, 'en-US');
    assert.match(utcEta, /12:10/);
    assert.match(utcEta, /UTC/);

    // New York winter EST (UTC-5): 23:45 -> 18:45, +25 min -> 19:10 (07:10 PM EST)
    const nyEta = formatEstimatedReadyTime(25, orderPlacedUtc, 'America/New_York', 'en-US');
    assert.match(nyEta, /07:10/);
    assert.match(nyEta, /EST|GMT-5/);

    // Tokyo JST (UTC+9): 23:45 -> 08:45 next day, +25 min -> 09:10 AM JST
    const tokyoEta = formatEstimatedReadyTime(25, orderPlacedUtc, 'Asia/Tokyo', 'en-US');
    assert.match(tokyoEta, /09:10/);
    assert.match(tokyoEta, /JST|GMT\+9/);

    // Invalid TZ falls back explicitly to UTC
    const invalidTzEta = formatEstimatedReadyTime(15, orderPlacedUtc, 'Not/A_Zone', 'en-US');
    assert.match(invalidTzEta, /12:00/);
    assert.match(invalidTzEta, /UTC/);

    // Invalid inputs return empty string without throwing
    assert.equal(formatEstimatedReadyTime(-5, orderPlacedUtc, 'UTC'), '');
    assert.equal(formatEstimatedReadyTime(Number.NaN, orderPlacedUtc, 'UTC'), '');
    assert.equal(formatEstimatedReadyTime(20, 'invalid-date', 'UTC'), '');
  });

  it('formatEstimatedReadyTime respects DST offsets accurately', () => {
    const summerUtc = '2026-07-15T12:00:00.000Z';
    const londonEta = formatEstimatedReadyTime(30, summerUtc, 'Europe/London', 'en-US');
    assert.match(londonEta, /01:30/);
    assert.match(londonEta, /BST|GMT\+1/);

    const dubaiEta = formatEstimatedReadyTime(30, summerUtc, 'Asia/Dubai', 'en-US');
    assert.match(dubaiEta, /04:30/);
    assert.match(dubaiEta, /GST|GMT\+4/);
  });

  it('formatLocationSummary handles international cities and country codes without India defaults', () => {
    assert.equal(formatLocationSummary('Dubai', 'ae'), 'Dubai, AE');
    assert.equal(formatLocationSummary('London', 'GB'), 'London, GB');
    assert.equal(formatLocationSummary('Tokyo', 'JP'), 'Tokyo, JP');
    assert.equal(formatLocationSummary('Singapore', null), 'Singapore');
    assert.equal(formatLocationSummary(null, 'us'), 'US');
    assert.equal(formatLocationSummary('   ', '  '), '');
  });

  it('formatOperationalLocaleSummary formats currency + validated IANA time zone cleanly', () => {
    assert.equal(formatOperationalLocaleSummary('usd', 'America/New_York'), 'USD · America/New_York');
    assert.equal(formatOperationalLocaleSummary('JPY', 'Asia/Tokyo'), 'JPY · Asia/Tokyo');
    assert.equal(formatOperationalLocaleSummary('KWD', 'Asia/Kuwait'), 'KWD · Asia/Kuwait');
    assert.equal(formatOperationalLocaleSummary(null, null), 'Currency unset · UTC');
    assert.equal(formatOperationalLocaleSummary('GBP', 'Invalid/Zone'), 'GBP · UTC');
  });

  it('supports multi-currency OrderSummaryDto formatting with 0/2/3 minor units and tenant time zones', () => {
    const kwdCalc = computeGlobalOrderPricing(
      [{ unitPriceMinor: 2750, quantity: 2, taxRateBps: 0 }],
      { currencyCode: 'KWD', taxInclusive: false, splitTaxEvenly: false },
    );
    const kwdOrder: OrderSummaryDto = {
      id: '00000000-0000-4000-8000-000000000001',
      tenantId: '00000000-0000-4000-8000-000000000002',
      tableId: '00000000-0000-4000-8000-000000000003',
      tableCode: 'T1',
      tableDisplayName: 'Table 1',
      orderNumber: 'KW-101',
      status: 'PAID',
      paymentStatus: 'PAID',
      itemCount: 2,
      subtotalPaise: kwdCalc.netSubtotalMinor,
      cgstPaise: kwdCalc.primaryTaxMinor,
      sgstPaise: kwdCalc.secondaryTaxMinor,
      totalPaise: kwdCalc.totalMinor,
      currency: 'KWD',
      createdAt: '2026-03-10T18:00:00.000Z',
    };
    assert.match(formatMoney(kwdOrder.totalPaise, kwdOrder.currency, 'en-US'), /5\.500/);
    assert.match(formatDateTimeInTimeZone(kwdOrder.createdAt, 'Asia/Kuwait', 'en-US'), /09:00/);

    const jpyCalc = computeGlobalOrderPricing(
      [{ unitPriceMinor: 1100, quantity: 1, taxRateBps: 1000 }],
      { currencyCode: 'JPY', taxInclusive: true, splitTaxEvenly: false },
    );
    assert.equal(jpyCalc.totalMinor, 1100);
    assert.equal(jpyCalc.totalTaxMinor, 100);
    assert.equal(jpyCalc.netSubtotalMinor, 1000);
    assert.match(formatMoney(jpyCalc.totalMinor, 'JPY', 'en-US'), /1,100/);
  });

  it('keeps operational UI components free of browser-local toLocale* calls and hardcoded INR/GST labels', () => {
    const root = process.cwd();
    const uiFiles = [
      'src/features/customerQr/PublicQrMenuView.tsx',
      'src/features/admin/TablesQrPanel.tsx',
      'src/features/admin/RestaurantOverviewPanel.tsx',
      'src/features/admin/StaffSecurityPanel.tsx',
      'src/features/admin/AcceptInviteView.tsx',
    ];
    for (const rel of uiFiles) {
      const src = fs.readFileSync(path.join(root, rel), 'utf8');
      assert.doesNotMatch(
        src,
        /\.toLocale(?:Time|Date)?String\s*\(/,
        `${rel} must use shared/datetime.ts instead of browser-local formatting`,
      );
      assert.doesNotMatch(
        src,
        /formatINR\s*\(/,
        `${rel} must use formatMoney with tenant currencyCode instead of formatINR`,
      );
    }
  });
});
