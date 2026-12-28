/**
 * BEGFLOW 2.0 — Zero-dependency IANA time-zone formatting helpers.
 *
 * All persisted timestamps are ISO-8601 UTC strings. UI views format them in the
 * restaurant's configured IANA time zone when valid, and fall back explicitly to
 * 'UTC' rather than silently assuming India (Asia/Kolkata) or the browser locale.
 */

import { isValidIanaTimeZone } from './constants/worldwide.ts';

/**
 * Returns a validated IANA time-zone identifier, falling back to 'UTC'
 * when unset or invalid.
 */
export function getEffectiveTimeZone(timeZone?: string | null): string {
  if (!timeZone) return 'UTC';
  const trimmed = timeZone.trim();
  if (!trimmed || !isValidIanaTimeZone(trimmed)) return 'UTC';
  return trimmed;
}

/**
 * Formats an ISO timestamp as a local wall-clock time string in the given
 * IANA time zone (with short zone label, e.g. "09:15:30 EST" or "14:15:30 UTC").
 * Returns the original string unchanged if it cannot be parsed as a valid date.
 */
export function formatTimeInTimeZone(
  isoTimestamp: string,
  timeZone?: string | null,
  locale?: string,
): string {
  const date = new Date(isoTimestamp);
  if (Number.isNaN(date.getTime())) return isoTimestamp;

  const effectiveTz = getEffectiveTimeZone(timeZone);
  try {
    return new Intl.DateTimeFormat(locale, {
      timeZone: effectiveTz,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      timeZoneName: 'short',
    }).format(date);
  } catch {
    return new Intl.DateTimeFormat(locale, {
      timeZone: 'UTC',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      timeZoneName: 'short',
    }).format(date);
  }
}

/**
 * Formats an ISO timestamp as a full date + time string in the given
 * IANA time zone (with short zone label, e.g. "Jan 15, 2026, 09:15 EST").
 * Returns the original string unchanged if it cannot be parsed as a valid date.
 */
export function formatDateTimeInTimeZone(
  isoTimestamp: string,
  timeZone?: string | null,
  locale?: string,
): string {
  const date = new Date(isoTimestamp);
  if (Number.isNaN(date.getTime())) return isoTimestamp;

  const effectiveTz = getEffectiveTimeZone(timeZone);
  try {
    return new Intl.DateTimeFormat(locale, {
      timeZone: effectiveTz,
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      timeZoneName: 'short',
    }).format(date);
  } catch {
    return new Intl.DateTimeFormat(locale, {
      timeZone: 'UTC',
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      timeZoneName: 'short',
    }).format(date);
  }
}

/**
 * Formats an estimated order-ready wall-clock time (`base + prepMinutes`) in the
 * restaurant's configured IANA time zone (falling back explicitly to 'UTC').
 * Returns an empty string if the base timestamp or prepMinutes value is invalid.
 */
export function formatEstimatedReadyTime(
  prepMinutes: number,
  baseTimestamp: string | Date,
  timeZone?: string | null,
  locale?: string,
): string {
  if (!Number.isFinite(prepMinutes) || prepMinutes < 0) return '';
  const baseDate = baseTimestamp instanceof Date ? baseTimestamp : new Date(baseTimestamp);
  if (Number.isNaN(baseDate.getTime())) return '';

  const readyDate = new Date(baseDate.getTime() + Math.round(prepMinutes) * 60_000);
  const effectiveTz = getEffectiveTimeZone(timeZone);
  try {
    return new Intl.DateTimeFormat(locale, {
      timeZone: effectiveTz,
      hour: '2-digit',
      minute: '2-digit',
      timeZoneName: 'short',
    }).format(readyDate);
  } catch {
    return new Intl.DateTimeFormat(locale, {
      timeZone: 'UTC',
      hour: '2-digit',
      minute: '2-digit',
      timeZoneName: 'short',
    }).format(readyDate);
  }
}

/**
 * Formats an international restaurant location label without assuming any single country.
 */
export function formatLocationSummary(
  city?: string | null,
  countryCode?: string | null,
): string {
  const cleanCity = city?.trim() || '';
  const cleanCountry = countryCode?.trim().toUpperCase() || '';
  if (cleanCity && cleanCountry) return `${cleanCity}, ${cleanCountry}`;
  return cleanCity || cleanCountry;
}

/**
 * Formats a concise operational currency + IANA time-zone label for admin and preview headers.
 */
export function formatOperationalLocaleSummary(
  currencyCode?: string | null,
  timeZone?: string | null,
): string {
  const currency = currencyCode?.trim().toUpperCase() || 'Currency unset';
  return `${currency} · ${getEffectiveTimeZone(timeZone)}`;
}
