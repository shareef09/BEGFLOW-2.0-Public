import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  computeGlobalOrderPricing,
  computeOrderPricing,
  formatINR,
  formatMoney,
  formatTaxRateBps,
  getCurrencyMinorUnits,
  majorUnitsToMinorUnits,
  minorUnitsToMajorString,
} from '../../shared/money.ts';
import { createMenuItemSchema, updateMenuItemSchema } from '../../shared/validation/schemas.ts';

describe('BEGFLOW 2.0 — Step 3B Worldwide Money, Tax & Migration 0013', () => {
  it('handles 0, 2, and 3 decimal ISO 4217 currencies accurately without floating drift', () => {
    assert.equal(getCurrencyMinorUnits('JPY'), 0);
    assert.equal(getCurrencyMinorUnits('KRW'), 0);
    assert.equal(getCurrencyMinorUnits('USD'), 2);
    assert.equal(getCurrencyMinorUnits('EUR'), 2);
    assert.equal(getCurrencyMinorUnits('GBP'), 2);
    assert.equal(getCurrencyMinorUnits('AED'), 2);
    assert.equal(getCurrencyMinorUnits('SGD'), 2);
    assert.equal(getCurrencyMinorUnits('INR'), 2);
    assert.equal(getCurrencyMinorUnits('KWD'), 3);
    assert.equal(getCurrencyMinorUnits('BHD'), 3);
    assert.equal(getCurrencyMinorUnits('OMR'), 3);
    assert.equal(getCurrencyMinorUnits(null), 2);

    // Exact major -> minor conversions
    assert.equal(majorUnitsToMinorUnits('12.50', 'USD'), 1250);
    assert.equal(majorUnitsToMinorUnits('1500', 'JPY'), 1500);
    assert.equal(majorUnitsToMinorUnits('2.750', 'KWD'), 2750);
    assert.equal(majorUnitsToMinorUnits('0.1', 'EUR'), 10);
    assert.equal(majorUnitsToMinorUnits('99.95', 'GBP'), 9995);

    // Reject precision mismatches & negatives
    assert.throws(() => majorUnitsToMinorUnits('1500.50', 'JPY'));
    assert.throws(() => majorUnitsToMinorUnits('12.345', 'USD'));
    assert.throws(() => majorUnitsToMinorUnits('2.1234', 'KWD'));
    assert.throws(() => majorUnitsToMinorUnits('-5.00', 'USD'));

    // Exact minor -> major string conversions
    assert.equal(minorUnitsToMajorString(1250, 'USD'), '12.50');
    assert.equal(minorUnitsToMajorString(1500, 'JPY'), '1500');
    assert.equal(minorUnitsToMajorString(2750, 'KWD'), '2.750');
    assert.equal(minorUnitsToMajorString(5, 'AED'), '0.05');
  });

  it('formats worldwide currencies cleanly and avoids assuming INR when currency is null', () => {
    const usd = formatMoney(1250, 'USD', 'en-US');
    const gbp = formatMoney(1250, 'GBP', 'en-GB');
    const eur = formatMoney(1250, 'EUR', 'de-DE');
    const aed = formatMoney(1250, 'AED', 'en-US');
    const jpy = formatMoney(1500, 'JPY', 'ja-JP');
    const kwd = formatMoney(2750, 'KWD', 'en-US');
    const inr = formatMoney(24950, 'INR');
    const neutral = formatMoney(1250, null, 'en-US');

    assert.match(usd, /12\.50/);
    assert.match(usd, /\$/);
    assert.match(gbp, /£12\.50/);
    assert.match(eur, /12,50/);
    assert.match(aed, /AED|12\.50/);
    assert.match(jpy, /1,500/);
    assert.doesNotMatch(jpy, /\./);
    assert.match(kwd, /2\.750/);
    assert.equal(inr, formatINR(24950));
    assert.equal(neutral, '12.50');
    assert.doesNotMatch(neutral, /₹|INR/);

    assert.equal(formatTaxRateBps(0), '0%');
    assert.equal(formatTaxRateBps(500), '5%');
    assert.equal(formatTaxRateBps(863), '8.63%');
    assert.equal(formatTaxRateBps(2000), '20%');
  });

  it('computes exact tax-exclusive and tax-inclusive totals with zero rounding drift', () => {
    // US tax-exclusive Sales Tax (8.63%) — unsplit by default
    const usExcl = computeGlobalOrderPricing(
      [{ unitPriceMinor: 1500, quantity: 2, taxRateBps: 863 }],
      { taxInclusive: false, currencyCode: 'USD' },
    );
    assert.equal(usExcl.currencyCode, 'USD');
    assert.equal(usExcl.netSubtotalMinor, 3000);
    assert.equal(usExcl.totalTaxMinor, 259); // 3000 * 8.63% = 258.9 -> 259
    assert.equal(usExcl.primaryTaxMinor, 259);
    assert.equal(usExcl.secondaryTaxMinor, 0);
    assert.equal(usExcl.totalMinor, 3259);
    assert.equal(usExcl.netSubtotalMinor + usExcl.totalTaxMinor, usExcl.totalMinor);

    // UK tax-inclusive VAT (20%)
    const ukIncl = computeGlobalOrderPricing(
      [{ unitPriceMinor: 1200, quantity: 1, taxRateBps: 2000 }],
      { taxInclusive: true, currencyCode: 'GBP' },
    );
    assert.equal(ukIncl.totalMinor, 1200);
    assert.equal(ukIncl.totalTaxMinor, 200);
    assert.equal(ukIncl.netSubtotalMinor, 1000);
    assert.equal(ukIncl.netSubtotalMinor + ukIncl.totalTaxMinor, ukIncl.totalMinor);

    // JP 0-decimal tax-inclusive Consumption Tax (10%) on odd gross amount
    const jpIncl = computeGlobalOrderPricing(
      [{ unitPriceMinor: 980, quantity: 1, taxRateBps: 1000 }],
      { taxInclusive: true, currencyCode: 'JPY' },
    );
    assert.equal(jpIncl.totalMinor, 980);
    assert.equal(jpIncl.netSubtotalMinor + jpIncl.totalTaxMinor, jpIncl.totalMinor);

    // Optional even dual-tax split + high rate (> old 28% India cap)
    const highRate = computeGlobalOrderPricing(
      [{ unitPriceMinor: 1001, quantity: 1, taxRateBps: 3000 }],
      { taxInclusive: false, splitTaxEvenly: true, currencyCode: 'EUR' },
    );
    assert.equal(highRate.totalTaxMinor, 300);
    assert.equal(highRate.primaryTaxMinor + highRate.secondaryTaxMinor, highRate.totalTaxMinor);

    // Legacy Phase 1 INR helper still enforces its original contract
    const legacy = computeOrderPricing([{ unitPricePaise: 101, quantity: 1, taxRateBps: 500 }]);
    assert.equal(legacy.cgstPaise + legacy.sgstPaise, legacy.totalTaxPaise);
    assert.throws(() => computeOrderPricing([{ unitPricePaise: 100, quantity: 1, taxRateBps: 3000 }]));
  });

  it('allows global menu item prices >= 1 minor unit and tax rates 0..10000 bps (default 0)', () => {
    const validJpy = createMenuItemSchema.safeParse({
      categoryId: '11111111-1111-4111-8111-111111111111',
      name: 'Green Tea',
      pricePaise: 80,
    });
    assert.equal(validJpy.success, true);
    if (validJpy.success) assert.equal(validJpy.data.taxRateBps, 0);

    assert.equal(
      createMenuItemSchema.safeParse({
        categoryId: '11111111-1111-4111-8111-111111111111',
        name: 'High Tax Item',
        pricePaise: 500,
        taxRateBps: 3000,
      }).success,
      true,
    );
    assert.equal(
      updateMenuItemSchema.safeParse({ taxRateBps: 10001 }).success,
      false,
    );
    assert.equal(
      createMenuItemSchema.safeParse({
        categoryId: '11111111-1111-4111-8111-111111111111',
        name: 'Zero Price',
        pricePaise: 0,
      }).success,
      false,
    );
  });

  it('migration 0013 is additive, preserves RLS, drops INR/5% GST defaults, and avoids destructive SQL', () => {
    const sqlPath = path.resolve(process.cwd(), 'db/migrations/0013_worldwide_currency_and_tax.sql');
    const sql = fs.readFileSync(sqlPath, 'utf8');

    assert.match(sql, /ALTER TABLE public\.menu_items\s+ALTER COLUMN tax_rate_bps SET DEFAULT 0/i);
    assert.match(sql, /ALTER TABLE public\.orders\s+ALTER COLUMN currency_code DROP DEFAULT/i);
    assert.match(sql, /ALTER TABLE public\.payments\s+ALTER COLUMN currency_code DROP DEFAULT/i);
    assert.match(sql, /menu_items_tax_rate_bps_chk/i);
    assert.match(sql, /order_items_tax_rate_bps_snapshot_chk/i);
    assert.match(sql, /orders_currency_code_iso_chk/i);
    assert.match(sql, /payments_currency_code_iso_chk/i);
    assert.match(sql, /BETWEEN 0 AND 10000/i);

    assert.doesNotMatch(sql, /\bDROP TABLE\b/i);
    assert.doesNotMatch(sql, /\bTRUNCATE\b/i);
    assert.doesNotMatch(sql, /\bDISABLE ROW LEVEL SECURITY\b/i);
    assert.doesNotMatch(sql, /\bDELETE FROM\b/i);
  });
});
