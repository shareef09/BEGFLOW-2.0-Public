/**
 * Integer minor-unit monetary & tax utilities for BEGFLOW 2.0.
 *
 * Supports worldwide ISO 4217 currencies (0, 2, or 3 decimal minor units such as
 * JPY/KRW, USD/EUR/GBP/AED/SGD/INR, and KWD/BHD/OMR) plus tax-exclusive and
 * tax-inclusive integer pricing with zero floating-point rounding drift.
 *
 * Legacy INR helpers (`rupeesToPaise`, `paiseToRupeesString`, `formatINR`,
 * `computeOrderPricing`) remain intact for backward compatibility.
 */

import { SUPPORTED_CURRENCIES } from './constants/worldwide.ts';

export const MIN_PAISE = 0;
export const MAX_PAISE = 100_000_000; // Single-line minor-unit sanity bound

const CURRENCY_MINOR_UNITS: ReadonlyMap<string, number> = new Map(
  SUPPORTED_CURRENCIES.map((c) => [c.code, c.minorUnits]),
);

const ISO_4217_REGEX = /^[A-Z]{3}$/;

export function getCurrencyMinorUnits(currencyCode?: string | null): number {
  if (!currencyCode) return 2;
  const code = currencyCode.trim().toUpperCase();
  return CURRENCY_MINOR_UNITS.get(code) ?? 2;
}

export function assertValidMinorUnits(value: number, label = 'amountMinor'): number {
  if (!Number.isSafeInteger(value) || value < MIN_PAISE || value > MAX_PAISE) {
    throw new RangeError(`${label} must be a non-negative safe integer in minor units`);
  }
  return value;
}

export function assertValidPaise(value: number, label = 'amountPaise'): number {
  return assertValidMinorUnits(value, label);
}

/**
 * Converts a major-unit string/number (e.g., "12.50" USD, "1500" JPY, "2.750" KWD)
 * into exact integer minor units without floating-point rounding drift.
 */
export function majorUnitsToMinorUnits(
  amount: number | string,
  currencyCode?: string | null,
): number {
  const minorUnits = getCurrencyMinorUnits(currencyCode);
  const normalized = String(amount).trim();

  const pattern = minorUnits === 0 ? /^\d+$/ : new RegExp(`^\\d+(\\.\\d{1,${minorUnits}})?$`);
  if (!pattern.test(normalized)) {
    const label = currencyCode?.trim().toUpperCase() || 'amount';
    throw new RangeError(
      minorUnits === 0
        ? `Invalid ${label} amount (whole units only): "${normalized}"`
        : `Invalid ${label} amount (up to ${minorUnits} decimals): "${normalized}"`,
    );
  }

  if (minorUnits === 0) {
    return assertValidMinorUnits(Number(normalized), 'majorUnitsToMinorUnits');
  }

  const [wholePart, fracPart = ''] = normalized.split('.');
  const paddedFrac = fracPart.padEnd(minorUnits, '0');
  const scale = 10 ** minorUnits;
  const minor = Number(wholePart) * scale + Number(paddedFrac);
  return assertValidMinorUnits(minor, 'majorUnitsToMinorUnits');
}

/**
 * Converts exact integer minor units back to a plain major-unit decimal string
 * respecting the currency's ISO 4217 minor-unit precision.
 */
export function minorUnitsToMajorString(
  amountMinor: number,
  currencyCode?: string | null,
): string {
  assertValidMinorUnits(amountMinor);
  const minorUnits = getCurrencyMinorUnits(currencyCode);
  if (minorUnits === 0) {
    return String(amountMinor);
  }
  const scale = 10 ** minorUnits;
  const whole = Math.floor(amountMinor / scale);
  const frac = String(amountMinor % scale).padStart(minorUnits, '0');
  return `${whole}.${frac}`;
}

/**
 * Formats integer minor units using the restaurant's ISO 4217 currency code.
 * When `currencyCode` is omitted/null, formats as a neutral decimal value without
 * assuming INR or any single country's symbol.
 */
export function formatMoney(
  amountMinor: number,
  currencyCode?: string | null,
  locale?: string,
): string {
  assertValidMinorUnits(amountMinor);
  const normalizedCode = currencyCode?.trim().toUpperCase() ?? '';
  const minorUnits = getCurrencyMinorUnits(normalizedCode || null);
  const scale = 10 ** minorUnits;
  const majorValue = amountMinor / scale;

  if (ISO_4217_REGEX.test(normalizedCode)) {
    const resolvedLocale = locale ?? (normalizedCode === 'INR' ? 'en-IN' : undefined);
    try {
      return new Intl.NumberFormat(resolvedLocale, {
        style: 'currency',
        currency: normalizedCode,
        minimumFractionDigits: minorUnits,
        maximumFractionDigits: minorUnits,
      }).format(majorValue);
    } catch {
      return `${normalizedCode} ${minorUnitsToMajorString(amountMinor, normalizedCode)}`;
    }
  }

  return new Intl.NumberFormat(locale, {
    minimumFractionDigits: minorUnits,
    maximumFractionDigits: minorUnits,
  }).format(majorValue);
}

/**
 * Formats a basis-points tax rate as a clean percentage label (e.g. 500 -> "5%", 863 -> "8.63%").
 */
export function formatTaxRateBps(taxRateBps: number): string {
  const pct = taxRateBps / 100;
  return `${Number.isInteger(pct) ? pct : Number(pct.toFixed(2))}%`;
}

export function rupeesToPaise(rupees: number | string): number {
  return majorUnitsToMinorUnits(rupees, 'INR');
}

export function paiseToRupeesString(paise: number): string {
  return minorUnitsToMajorString(paise, 'INR');
}

export function formatINR(paise: number): string {
  return formatMoney(paise, 'INR', 'en-IN');
}

export interface GlobalLinePricingInput {
  unitPriceMinor: number;
  quantity: number;
  taxRateBps: number; // Basis points: 0% = 0, 7.5% = 750, 20% = 2000, 100% = 10000
}

export interface GlobalOrderPricingOptions {
  taxInclusive?: boolean;
  /** Optional even split into two equal components (e.g., dual-component tax regimes like India CGST/SGST). */
  splitTaxEvenly?: boolean;
  currencyCode?: string | null;
}

export interface GlobalOrderPricingBreakdown {
  currencyCode: string | null;
  taxInclusive: boolean;
  netSubtotalMinor: number;
  totalTaxMinor: number;
  primaryTaxMinor: number;
  secondaryTaxMinor: number;
  totalMinor: number;
  lines: Array<{
    unitPriceMinor: number;
    quantity: number;
    taxRateBps: number;
    lineNetMinor: number;
    lineTaxMinor: number;
    lineTotalMinor: number;
  }>;
}

/**
 * Computes exact global tax using integer half-up rounding in basis points (0..10000).
 * Guarantees `netSubtotalMinor + totalTaxMinor === totalMinor` and
 * `primaryTaxMinor + secondaryTaxMinor === totalTaxMinor` in both tax-exclusive and
 * tax-inclusive pricing modes.
 */
export function computeGlobalOrderPricing(
  items: readonly GlobalLinePricingInput[],
  options: GlobalOrderPricingOptions = {},
): GlobalOrderPricingBreakdown {
  if (items.length === 0) {
    throw new RangeError('Order must contain at least one line item');
  }
  const taxInclusive = Boolean(options.taxInclusive);
  const splitTaxEvenly = Boolean(options.splitTaxEvenly);
  const currencyCode = options.currencyCode?.trim().toUpperCase() || null;

  let netSubtotalMinor = 0;
  let totalTaxMinor = 0;
  let totalMinor = 0;

  const lines = items.map((item, idx) => {
    assertValidMinorUnits(item.unitPriceMinor, `items[${idx}].unitPriceMinor`);
    if (!Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 100) {
      throw new RangeError(`items[${idx}].quantity must be an integer between 1 and 100`);
    }
    if (!Number.isSafeInteger(item.taxRateBps) || item.taxRateBps < 0 || item.taxRateBps > 10000) {
      throw new RangeError(`items[${idx}].taxRateBps must be between 0 and 10000`);
    }

    const lineAmountMinor = assertValidMinorUnits(
      item.unitPriceMinor * item.quantity,
      `items[${idx}].lineAmountMinor`,
    );

    let lineNetMinor: number;
    let lineTaxMinor: number;
    let lineTotalMinor: number;

    if (taxInclusive) {
      const denom = 10000 + item.taxRateBps;
      lineTotalMinor = lineAmountMinor;
      lineTaxMinor =
        item.taxRateBps === 0
          ? 0
          : Math.floor((lineAmountMinor * item.taxRateBps + Math.floor(denom / 2)) / denom);
      lineNetMinor = assertValidMinorUnits(lineTotalMinor - lineTaxMinor, 'lineNetMinor');
    } else {
      lineNetMinor = lineAmountMinor;
      // Half-up rounding: (net * bps + 5000) / 10000
      lineTaxMinor = Math.floor((lineNetMinor * item.taxRateBps + 5000) / 10000);
      lineTotalMinor = assertValidMinorUnits(lineNetMinor + lineTaxMinor, 'lineTotalMinor');
    }

    netSubtotalMinor = assertValidMinorUnits(netSubtotalMinor + lineNetMinor, 'netSubtotalMinor');
    totalTaxMinor = assertValidMinorUnits(totalTaxMinor + lineTaxMinor, 'totalTaxMinor');
    totalMinor = assertValidMinorUnits(totalMinor + lineTotalMinor, 'totalMinor');

    return {
      unitPriceMinor: item.unitPriceMinor,
      quantity: item.quantity,
      taxRateBps: item.taxRateBps,
      lineNetMinor,
      lineTaxMinor,
      lineTotalMinor,
    };
  });

  const primaryTaxMinor = splitTaxEvenly ? Math.floor(totalTaxMinor / 2) : totalTaxMinor;
  const secondaryTaxMinor = splitTaxEvenly ? totalTaxMinor - primaryTaxMinor : 0;

  return {
    currencyCode,
    taxInclusive,
    netSubtotalMinor,
    totalTaxMinor,
    primaryTaxMinor,
    secondaryTaxMinor,
    totalMinor,
    lines,
  };
}

export interface LinePricingInput {
  unitPricePaise: number;
  quantity: number;
  taxRateBps: number; // Basis points: 5% GST = 500, 18% GST = 1800
}

export interface OrderPricingBreakdown {
  subtotalPaise: number;
  totalTaxPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  totalPaise: number;
  lines: Array<{
    unitPricePaise: number;
    quantity: number;
    taxRateBps: number;
    lineSubtotalPaise: number;
    lineTaxPaise: number;
    lineTotalPaise: number;
  }>;
}

/**
 * Legacy Phase 1 INR/GST pricing helper preserved for backward compatibility.
 * Splits total tax into CGST + SGST so cgstPaise + sgstPaise === totalTaxPaise always.
 */
export function computeOrderPricing(items: readonly LinePricingInput[]): OrderPricingBreakdown {
  const result = computeGlobalOrderPricing(
    items.map((item, idx) => {
      if (!Number.isSafeInteger(item.taxRateBps) || item.taxRateBps < 0 || item.taxRateBps > 2800) {
        throw new RangeError(`items[${idx}].taxRateBps must be between 0 and 2800`);
      }
      return {
        unitPriceMinor: item.unitPricePaise,
        quantity: item.quantity,
        taxRateBps: item.taxRateBps,
      };
    }),
    { taxInclusive: false, splitTaxEvenly: true, currencyCode: 'INR' },
  );

  return {
    subtotalPaise: result.netSubtotalMinor,
    totalTaxPaise: result.totalTaxMinor,
    cgstPaise: result.primaryTaxMinor,
    sgstPaise: result.secondaryTaxMinor,
    totalPaise: result.totalMinor,
    lines: result.lines.map((line) => ({
      unitPricePaise: line.unitPriceMinor,
      quantity: line.quantity,
      taxRateBps: line.taxRateBps,
      lineSubtotalPaise: line.lineNetMinor,
      lineTaxPaise: line.lineTaxMinor,
      lineTotalPaise: line.lineTotalMinor,
    })),
  };
}
