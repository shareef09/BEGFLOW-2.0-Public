import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  COUNTRIES,
  SUPPORTED_CURRENCIES,
  getCountryByCode,
  getSupportedTimeZones,
  isSupportedCountryCode,
  isSupportedCurrencyCode,
  isValidIanaTimeZone,
  normalizePhoneToE164,
  splitE164Phone,
} from '../../shared/constants/worldwide.ts';
import {
  internationalPhoneSchema,
  onboardRestaurantSchema,
  updateRestaurantProfileSchema,
} from '../../shared/validation/schemas.ts';

describe('BEGFLOW 2.0 — Step 3A Worldwide Restaurant Registration Foundation', () => {
  it('supports worldwide countries with distinct address structures (IN, US, GB, AE, SG, JP, DE)', () => {
    const requiredCodes = ['IN', 'US', 'GB', 'AE', 'SG', 'JP', 'DE'];
    for (const code of requiredCodes) {
      assert.equal(isSupportedCountryCode(code), true, `Expected ${code} to be supported`);
      const country = getCountryByCode(code);
      assert.ok(country, `Country metadata missing for ${code}`);
      assert.ok(country.dialCode.startsWith('+'));
      assert.equal(isSupportedCurrencyCode(country.defaultCurrency), true);
      assert.equal(isValidIanaTimeZone(country.defaultTimeZone), true);
    }
    assert.ok(COUNTRIES.length >= 50);

    // Distinct address structures
    assert.equal(getCountryByCode('SG')?.addressFormat.showRegion, false);
    assert.equal(getCountryByCode('GB')?.addressFormat.showRegion, false);
    assert.equal(getCountryByCode('DE')?.addressFormat.showRegion, false);
    assert.equal(getCountryByCode('AE')?.addressFormat.showPostalCode, false);
    assert.equal(getCountryByCode('IN')?.addressFormat.postalLabel, 'PIN code');
    assert.equal(getCountryByCode('US')?.addressFormat.postalLabel, 'ZIP code');
    assert.equal(getCountryByCode('GB')?.addressFormat.postalLabel, 'Postcode');
    assert.equal(getCountryByCode('JP')?.addressFormat.regionLabel, 'Prefecture');
  });

  it('normalizes international phone inputs strictly to E.164 and rejects invalid inputs', () => {
    assert.equal(normalizePhoneToE164('+1 (415) 555-0199'), '+14155550199');
    assert.equal(normalizePhoneToE164('0044 20 7946 0958'), '+442079460958');
    assert.equal(normalizePhoneToE164('020 7946 0958', '+44'), '+442079460958');
    assert.equal(normalizePhoneToE164('050 123 4567', '+971'), '+971501234567');
    assert.equal(normalizePhoneToE164('8123 4567', '+65'), '+6581234567');
    assert.equal(normalizePhoneToE164('90-1234-5678', '+81'), '+819012345678');
    assert.equal(normalizePhoneToE164('98765 43210', '+91'), '+919876543210');

    // Invalid or missing country code
    assert.equal(normalizePhoneToE164('9876543210'), null);
    assert.equal(normalizePhoneToE164('+123'), null);
    assert.equal(normalizePhoneToE164('+1415555abc1'), null);
    assert.equal(normalizePhoneToE164(''), null);

    // Zod schema normalization
    const parsed = internationalPhoneSchema.safeParse('+49 30 901820');
    assert.equal(parsed.success, true);
    if (parsed.success) assert.equal(parsed.data, '+4930901820');
    assert.equal(internationalPhoneSchema.safeParse('030 901820').success, false);

    // Split back into dialCode + nationalNumber
    assert.deepEqual(splitE164Phone('+971501234567', 'AE'), {
      dialCode: '+971',
      nationalNumber: '501234567',
    });
    assert.deepEqual(splitE164Phone('+442079460958', 'GB'), {
      dialCode: '+44',
      nationalNumber: '2079460958',
    });
  });

  it('validates onboarding across IN, US, GB, AE, SG, JP, and DE without India-only assumptions', () => {
    const base = {
      slug: 'global-bistro-01',
      legalName: 'Global Bistro Co',
      displayName: 'Global Bistro',
      ownerName: 'Alex Morgan',
      ownerEmail: 'alex@globalbistro.example',
      ownerPassword: 'GlobalPassword123',
    };

    // Omitting country/currency/tax must NOT default to 5% GST
    const neutral = onboardRestaurantSchema.safeParse(base);
    assert.equal(neutral.success, true);
    if (neutral.success) {
      assert.equal(neutral.data.defaultTaxRateBps, 0);
      assert.equal(neutral.data.taxInclusive, false);
      assert.equal(neutral.data.countryCode, undefined);
      assert.equal(neutral.data.currencyCode, undefined);
    }

    // Valid country-specific payloads
    const cases = [
      { countryCode: 'IN', currencyCode: 'INR', timeZone: 'Asia/Kolkata', state: 'Telangana', postalCode: '500034', contactPhone: '+919876543210', taxName: 'GST', defaultTaxRateBps: 500 },
      { countryCode: 'US', currencyCode: 'USD', timeZone: 'America/New_York', state: 'NY', postalCode: '10001-1234', contactPhone: '+12125550101', taxName: 'Sales Tax', defaultTaxRateBps: 888 },
      { countryCode: 'GB', currencyCode: 'GBP', timeZone: 'Europe/London', postalCode: 'W1D 3QL', contactPhone: '+442079460958', taxName: 'VAT', defaultTaxRateBps: 2000, taxInclusive: true },
      { countryCode: 'AE', currencyCode: 'AED', timeZone: 'Asia/Dubai', state: 'Dubai', contactPhone: '+971501234567', taxName: 'VAT', defaultTaxRateBps: 500, taxInclusive: true },
      { countryCode: 'SG', currencyCode: 'SGD', timeZone: 'Asia/Singapore', postalCode: '018956', contactPhone: '+6581234567', taxName: 'GST', defaultTaxRateBps: 900 },
      { countryCode: 'JP', currencyCode: 'JPY', timeZone: 'Asia/Tokyo', state: 'Tokyo', postalCode: '150-0002', contactPhone: '+819012345678', taxName: 'Consumption Tax', defaultTaxRateBps: 1000, taxInclusive: true },
      { countryCode: 'DE', currencyCode: 'EUR', timeZone: 'Europe/Berlin', postalCode: '10117', contactPhone: '+4930901820', taxName: 'MwSt', defaultTaxRateBps: 1900, taxInclusive: true },
    ];
    for (const c of cases) {
      const result = onboardRestaurantSchema.safeParse({ ...base, ...c });
      assert.equal(result.success, true, `Expected ${c.countryCode} payload to pass validation`);
    }

    // Invalid country-specific postal codes rejected
    assert.equal(onboardRestaurantSchema.safeParse({ ...base, countryCode: 'IN', postalCode: '5000' }).success, false);
    assert.equal(onboardRestaurantSchema.safeParse({ ...base, countryCode: 'US', postalCode: 'ABCDE' }).success, false);
    assert.equal(onboardRestaurantSchema.safeParse({ ...base, countryCode: 'GB', postalCode: '99999' }).success, false);
    assert.equal(onboardRestaurantSchema.safeParse({ ...base, countryCode: 'SG', postalCode: '1234' }).success, false);
    assert.equal(onboardRestaurantSchema.safeParse({ ...base, countryCode: 'JP', postalCode: '15-02' }).success, false);
    assert.equal(onboardRestaurantSchema.safeParse({ ...base, countryCode: 'DE', postalCode: '1011' }).success, false);
  });

  it('validates ISO 4217 currencies, IANA time zones, and configurable tax rates (0-10000 bps)', () => {
    assert.ok(SUPPORTED_CURRENCIES.length >= 40);
    assert.equal(isSupportedCurrencyCode('USD'), true);
    assert.equal(isSupportedCurrencyCode('EUR'), true);
    assert.equal(isSupportedCurrencyCode('GBP'), true);
    assert.equal(isSupportedCurrencyCode('AED'), true);
    assert.equal(isSupportedCurrencyCode('JPY'), true);
    assert.equal(isSupportedCurrencyCode('XXX'), false);

    assert.ok(getSupportedTimeZones().includes('UTC'));
    assert.equal(isValidIanaTimeZone('America/Los_Angeles'), true);
    assert.equal(isValidIanaTimeZone('Asia/Tokyo'), true);
    assert.equal(isValidIanaTimeZone('Mars/Olympus'), false);

    assert.equal(updateRestaurantProfileSchema.safeParse({ defaultTaxRateBps: 0 }).success, true);
    assert.equal(updateRestaurantProfileSchema.safeParse({ defaultTaxRateBps: 750, taxInclusive: true }).success, true);
    assert.equal(updateRestaurantProfileSchema.safeParse({ defaultTaxRateBps: 10000 }).success, true);
    assert.equal(updateRestaurantProfileSchema.safeParse({ defaultTaxRateBps: 10001 }).success, false);
    assert.equal(updateRestaurantProfileSchema.safeParse({ currencyCode: 'ZZZ' }).success, false);
    assert.equal(updateRestaurantProfileSchema.safeParse({ timeZone: 'Invalid/Zone' }).success, false);
    assert.equal(updateRestaurantProfileSchema.safeParse({ countryCode: 'ZZ' }).success, false);
  });

  it('migration 0012 is additive, preserves RLS, drops INR/5% GST permanent defaults, and avoids destructive SQL', () => {
    const sqlPath = path.resolve(process.cwd(), 'db/migrations/0012_worldwide_tenant_foundation.sql');
    const sql = fs.readFileSync(sqlPath, 'utf8');

    assert.match(sql, /ADD COLUMN IF NOT EXISTS country_code/i);
    assert.match(sql, /ADD COLUMN IF NOT EXISTS address_line_2/i);
    assert.match(sql, /ADD COLUMN IF NOT EXISTS time_zone/i);
    assert.match(sql, /ADD COLUMN IF NOT EXISTS tax_registered/i);
    assert.match(sql, /ADD COLUMN IF NOT EXISTS tax_name/i);
    assert.match(sql, /ADD COLUMN IF NOT EXISTS tax_id/i);
    assert.match(sql, /ADD COLUMN IF NOT EXISTS tax_inclusive/i);
    assert.match(sql, /ALTER COLUMN currency_code DROP DEFAULT/i);
    assert.match(sql, /ALTER COLUMN default_tax_rate_bps SET DEFAULT 0/i);
    assert.match(sql, /tenants_currency_code_iso_chk/i);
    assert.match(sql, /tenants_default_tax_rate_bps_chk/i);
    assert.match(sql, /tenants_country_code_iso_chk/i);

    assert.doesNotMatch(sql, /\bDROP TABLE\b/i);
    assert.doesNotMatch(sql, /\bTRUNCATE\b/i);
    assert.doesNotMatch(sql, /\bDISABLE ROW LEVEL SECURITY\b/i);
    assert.doesNotMatch(sql, /\bDELETE FROM\b/i);
  });
});
