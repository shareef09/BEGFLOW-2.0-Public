import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { apiRequest, ApiRequestError, setCsrfToken } from '../../lib/apiClient.ts';
import { CountrySelector } from '../../components/CountrySelector.tsx';
import {
  DIAL_CODE_OPTIONS,
  SUPPORTED_CURRENCIES,
  getCountryByCode,
  getSupportedTimeZones,
  normalizePhoneToE164,
  splitE164Phone,
  type CountryOption,
} from '../../../shared/constants/worldwide.ts';
import {
  formatDateTimeInTimeZone,
  formatOperationalLocaleSummary,
  formatTimeInTimeZone,
  getEffectiveTimeZone,
} from '../../../shared/datetime.ts';
import type { RoleKey } from '../../../shared/constants/domain.ts';
import type {
  ActiveSessionDto,
  AuditLogDto,
  RestaurantProfileDto,
} from '../../../shared/types/contracts.ts';

interface Props {
  restaurant: RestaurantProfileDto;
  session: ActiveSessionDto;
  auditLogs: AuditLogDto[];
  categoryCount: number;
  itemCount: number;
  tableCount: number;
  canManageSettings: boolean;
  onRestaurantUpdated: (r: RestaurantProfileDto) => void;
  onSessionChanged: (s: ActiveSessionDto) => void;
  onRefreshLogs: () => void;
}

const TENANT_ROLES: Exclude<RoleKey, 'SUPER_ADMIN'>[] = [
  'OWNER',
  'ADMIN',
  'MANAGER',
  'ORDER_MANAGER',
  'CASHIER',
  'WAITER',
  'KITCHEN_STAFF',
];

const INDIA_GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;

function formatTaxRatePercent(bps: number): string {
  const value = bps / 100;
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(2)));
}

export function RestaurantOverviewPanel({
  restaurant,
  session,
  auditLogs,
  categoryCount,
  itemCount,
  tableCount,
  canManageSettings,
  onRestaurantUpdated,
  onSessionChanged,
  onRefreshLogs,
}: Props) {
  const initialPhone = splitE164Phone(restaurant.contactPhone ?? '', restaurant.countryCode);

  const [displayName, setDisplayName] = useState(restaurant.displayName);
  const [legalName, setLegalName] = useState(restaurant.legalName);
  const [countryCode, setCountryCode] = useState(restaurant.countryCode ?? '');
  const [currencyCode, setCurrencyCode] = useState(restaurant.currencyCode ?? '');
  const [timeZone, setTimeZone] = useState(restaurant.timeZone ?? '');
  const [contactEmail, setContactEmail] = useState(restaurant.contactEmail ?? '');
  const [dialCode, setDialCode] = useState(initialPhone.dialCode);
  const [localPhone, setLocalPhone] = useState(initialPhone.nationalNumber);
  const [addressLine, setAddressLine] = useState(restaurant.addressLine ?? '');
  const [addressLine2, setAddressLine2] = useState(restaurant.addressLine2 ?? '');
  const [city, setCity] = useState(restaurant.city ?? '');
  const [region, setRegion] = useState(restaurant.state ?? '');
  const [postalCode, setPostalCode] = useState(restaurant.postalCode ?? '');
  const [taxRegistered, setTaxRegistered] = useState(
    restaurant.taxRegistered || restaurant.gstRegistered,
  );
  const [taxName, setTaxName] = useState(
    restaurant.taxName ?? (restaurant.gstRegistered ? 'GST' : ''),
  );
  const [taxId, setTaxId] = useState(restaurant.taxId ?? restaurant.gstin ?? '');
  const [taxInclusive, setTaxInclusive] = useState(restaurant.taxInclusive ?? false);
  const [taxRatePercent, setTaxRatePercent] = useState(
    formatTaxRatePercent(restaurant.defaultTaxRateBps),
  );
  const [defaultPrepMinutes, setDefaultPrepMinutes] = useState(
    restaurant.settings.defaultPrepMinutes,
  );
  const [showEstimatedPrepTime, setShowEstimatedPrepTime] = useState(
    restaurant.settings.showEstimatedPrepTime,
  );
  const [allowOrderNotes, setAllowOrderNotes] = useState(restaurant.settings.allowOrderNotes);
  const [dineInTagline, setDineInTagline] = useState(restaurant.settings.dineInTagline ?? '');
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const selectedCountry = useMemo(() => getCountryByCode(countryCode), [countryCode]);
  const timeZones = useMemo(() => getSupportedTimeZones(), []);
  const addressFormat = selectedCountry?.addressFormat;
  const showRegionField = !addressFormat || addressFormat.showRegion;
  const showPostalField = !addressFormat || addressFormat.showPostalCode;

  const uniqueDialOptions = useMemo(() => {
    const seen = new Set<string>();
    return DIAL_CODE_OPTIONS.filter((opt) => {
      const key = `${opt.countryCode}:${opt.dialCode}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).sort((a, b) => a.label.localeCompare(b.label));
  }, []);

  const normalizedPhone = useMemo(
    () => (localPhone.trim() ? normalizePhoneToE164(localPhone, dialCode || undefined) : null),
    [localPhone, dialCode],
  );

  useEffect(() => {
    const split = splitE164Phone(restaurant.contactPhone ?? '', restaurant.countryCode);
    setDisplayName(restaurant.displayName);
    setLegalName(restaurant.legalName);
    setCountryCode(restaurant.countryCode ?? '');
    setCurrencyCode(restaurant.currencyCode ?? '');
    setTimeZone(restaurant.timeZone ?? '');
    setContactEmail(restaurant.contactEmail ?? '');
    setDialCode(split.dialCode);
    setLocalPhone(split.nationalNumber);
    setAddressLine(restaurant.addressLine ?? '');
    setAddressLine2(restaurant.addressLine2 ?? '');
    setCity(restaurant.city ?? '');
    setRegion(restaurant.state ?? '');
    setPostalCode(restaurant.postalCode ?? '');
    setTaxRegistered(restaurant.taxRegistered || restaurant.gstRegistered);
    setTaxName(restaurant.taxName ?? (restaurant.gstRegistered ? 'GST' : ''));
    setTaxId(restaurant.taxId ?? restaurant.gstin ?? '');
    setTaxInclusive(restaurant.taxInclusive ?? false);
    setTaxRatePercent(formatTaxRatePercent(restaurant.defaultTaxRateBps));
    setDefaultPrepMinutes(restaurant.settings.defaultPrepMinutes);
    setShowEstimatedPrepTime(restaurant.settings.showEstimatedPrepTime);
    setAllowOrderNotes(restaurant.settings.allowOrderNotes);
    setDineInTagline(restaurant.settings.dineInTagline ?? '');
  }, [restaurant]);

  useEffect(() => {
    setError(null);
    setMessage(null);
  }, [restaurant.id]);

  const handleCountryChange = (nextCode: string, country: CountryOption | null) => {
    setCountryCode(nextCode);
    if (!country) return;
    if (!currencyCode) setCurrencyCode(country.defaultCurrency);
    if (!timeZone) setTimeZone(country.defaultTimeZone);
    if (!dialCode) setDialCode(country.dialCode);
    if (!taxName) setTaxName(country.taxSuggestion.defaultTaxName);
    if (!country.addressFormat.showRegion) setRegion('');
    if (!country.addressFormat.showPostalCode) setPostalCode('');
  };

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setMessage(null);

    const trimmedPhone = localPhone.trim();
    if (trimmedPhone && !normalizedPhone) {
      setError(
        dialCode
          ? 'Enter a valid phone number for the selected country code.'
          : 'Select an international dialing code or enter the number with a leading + country code.',
      );
      return;
    }

    const parsedRate = Number(taxRatePercent === '' ? '0' : taxRatePercent);
    if (!Number.isFinite(parsedRate) || parsedRate < 0 || parsedRate > 100) {
      setError('Tax rate must be between 0% and 100%.');
      return;
    }
    const defaultTaxRateBps = Math.round(parsedRate * 100);
    const cleanTaxName = taxName.trim();
    const cleanTaxId = taxId.trim();
    const isIndianGst =
      countryCode === 'IN' && taxRegistered && cleanTaxName.toUpperCase() === 'GST';

    setBusy(true);
    try {
      const updated = await apiRequest<RestaurantProfileDto>('/restaurant/profile', {
        method: 'PATCH',
        body: {
          displayName: displayName.trim(),
          legalName: legalName.trim(),
          countryCode: countryCode || null,
          currencyCode: currencyCode || null,
          timeZone: timeZone || null,
          contactEmail: contactEmail.trim() || null,
          contactPhone: trimmedPhone ? normalizedPhone : null,
          addressLine: addressLine.trim() || null,
          addressLine2: addressLine2.trim() || null,
          city: city.trim() || null,
          state: showRegionField ? region.trim() || null : null,
          postalCode: showPostalField ? postalCode.trim() || null : null,
          taxRegistered,
          taxName: cleanTaxName || null,
          taxId: taxRegistered && cleanTaxId ? cleanTaxId : null,
          taxInclusive,
          defaultTaxRateBps,
          gstRegistered: isIndianGst,
          gstin:
            isIndianGst && cleanTaxId && INDIA_GSTIN_REGEX.test(cleanTaxId.toUpperCase())
              ? cleanTaxId.toUpperCase()
              : null,
          settings: {
            defaultPrepMinutes,
            showEstimatedPrepTime,
            allowOrderNotes,
            ...(dineInTagline.trim() ? { dineInTagline: dineInTagline.trim() } : { dineInTagline: '' }),
          },
        },
      });
      onRestaurantUpdated(updated);
      onRefreshLogs();
      setMessage('Restaurant profile saved.');
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Unable to save profile.');
    } finally {
      setBusy(false);
    }
  };

  const handleToggleActive = async () => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const updated = await apiRequest<RestaurantProfileDto>('/restaurant/status', {
        method: 'PATCH',
        body: { isActive: !restaurant.isActive },
      });
      onRestaurantUpdated(updated);
      onRefreshLogs();
      setMessage(updated.isActive ? 'Restaurant activated.' : 'Restaurant deactivated.');
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Unable to change status.');
    } finally {
      setBusy(false);
    }
  };

  const handleSwitchRole = async (role: Exclude<RoleKey, 'SUPER_ADMIN'>) => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const next = await apiRequest<ActiveSessionDto>('/auth/dev-role-session', {
        method: 'POST',
        body: { role },
      });
      setCsrfToken(next.csrfToken);
      onSessionChanged(next);
      onRefreshLogs();
      setMessage(`Active session switched to ${next.role} for RBAC verification.`);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Role switch unavailable.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-8">
      <section className="grid divide-y divide-slate-200 border border-slate-200 bg-white sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4 lg:divide-x">
        <div className="p-5">
          <p className="text-xs text-slate-500">Restaurant ID</p>
          <p className="mt-1 font-mono text-sm font-semibold text-slate-900">{restaurant.slug}</p>
          <p className="mt-0.5 text-xs text-slate-500">
            {restaurant.isActive ? 'Active for QR scans' : 'Deactivated'}
          </p>
          <p className="mt-0.5 font-mono text-[11px] text-slate-500">
            {formatOperationalLocaleSummary(restaurant.currencyCode, restaurant.timeZone)}
          </p>
        </div>
        <div className="border-t border-slate-200 p-5 sm:border-l lg:border-t-0">
          <p className="text-xs text-slate-500">Menu categories</p>
          <p className="mt-1 font-mono text-lg font-semibold tabular-nums text-slate-900">
            {categoryCount}
          </p>
        </div>
        <div className="border-t border-slate-200 p-5 lg:border-t-0">
          <p className="text-xs text-slate-500">Active menu items</p>
          <p className="mt-1 font-mono text-lg font-semibold tabular-nums text-slate-900">
            {itemCount}
          </p>
        </div>
        <div className="border-t border-slate-200 p-5 sm:border-l lg:border-t-0">
          <p className="text-xs text-slate-500">Configured tables</p>
          <p className="mt-1 font-mono text-lg font-semibold tabular-nums text-slate-900">
            {tableCount}
          </p>
        </div>
      </section>

      {session.persistenceMode === 'in_memory_dev_no_pg' && (
        <section className="flex flex-wrap items-center justify-between gap-4 border border-slate-200 bg-white px-5 py-4">
          <div className="space-y-0.5">
            <p className="text-sm font-medium text-slate-900">
              Preview RBAC role check (in-memory dev store)
            </p>
            <p className="text-xs text-slate-500">
              Active role: <span className="font-mono text-slate-800">{session.role}</span> · Real
              PostgreSQL RLS tests remain pending local Docker execution.
            </p>
          </div>
          <div className="flex flex-wrap gap-1 rounded-lg bg-slate-100 p-1">
            {TENANT_ROLES.map((role) => (
              <button
                key={role}
                type="button"
                disabled={busy}
                onClick={() => void handleSwitchRole(role)}
                className={`rounded-md px-2.5 py-1.5 text-xs font-medium whitespace-nowrap transition-colors ${
                  session.role === role
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {role}
              </button>
            ))}
          </div>
        </section>
      )}

      <div className="grid gap-6 lg:grid-cols-2">
        <form onSubmit={handleSave} className="space-y-4 border border-slate-200 bg-white p-6">
          <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-3">
            <div>
              <h2 className="text-base font-semibold text-slate-900">
                Restaurant profile & tax settings
              </h2>
              <p className="text-xs text-slate-500">
                {canManageSettings
                  ? 'Requires tenant:settings:manage permission (Owner or Admin).'
                  : `Read-only for ${session.role}. Only an Owner or Admin can edit restaurant settings.`}
              </p>
            </div>
            <button
              type="button"
              onClick={() => void handleToggleActive()}
              disabled={busy || !canManageSettings}
              className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap"
            >
              {restaurant.isActive ? 'Deactivate' : 'Activate'}
            </button>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <label className="space-y-1 text-xs font-medium text-slate-700">
              <span>Display name</span>
              <input
                required
                minLength={2}
                disabled={!canManageSettings}
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                className="w-full rounded border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-teal-700 focus:outline-none disabled:bg-slate-50"
              />
            </label>
            <label className="space-y-1 text-xs font-medium text-slate-700">
              <span>Legal entity name</span>
              <input
                required
                minLength={2}
                disabled={!canManageSettings}
                value={legalName}
                onChange={(e) => setLegalName(e.target.value)}
                className="w-full rounded border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-teal-700 focus:outline-none disabled:bg-slate-50"
              />
            </label>
          </div>

          <div className="grid gap-4 sm:grid-cols-3">
            <CountrySelector
              value={countryCode}
              onChange={handleCountryChange}
              disabled={!canManageSettings}
              placeholder="Select country..."
              allowClear
            />
            <label className="space-y-1 text-xs font-medium text-slate-700">
              <span>Currency (ISO 4217)</span>
              <select
                disabled={!canManageSettings}
                value={currencyCode}
                onChange={(e) => setCurrencyCode(e.target.value)}
                className="w-full rounded border border-slate-300 bg-white px-2.5 py-2 text-sm text-slate-900 focus:border-teal-700 focus:outline-none disabled:bg-slate-50"
              >
                <option value="">Not set</option>
                {SUPPORTED_CURRENCIES.map((cur) => (
                  <option key={cur.code} value={cur.code}>
                    {cur.code} — {cur.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="space-y-1 text-xs font-medium text-slate-700">
              <span>Time zone (IANA)</span>
              <select
                disabled={!canManageSettings}
                value={timeZone}
                onChange={(e) => setTimeZone(e.target.value)}
                className="w-full rounded border border-slate-300 bg-white px-2.5 py-2 text-sm text-slate-900 focus:border-teal-700 focus:outline-none disabled:bg-slate-50"
              >
                <option value="">Not set</option>
                {timeZones.map((tz) => (
                  <option key={tz} value={tz}>
                    {tz}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <label className="space-y-1 text-xs font-medium text-slate-700">
              <span>Contact email</span>
              <input
                type="email"
                disabled={!canManageSettings}
                value={contactEmail}
                onChange={(e) => setContactEmail(e.target.value)}
                placeholder="contact@example.com"
                className="w-full rounded border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-teal-700 focus:outline-none disabled:bg-slate-50"
              />
            </label>
            <div className="space-y-1">
              <span className="block text-xs font-medium text-slate-700">
                Contact phone (E.164)
              </span>
              <div className="flex gap-1.5">
                <select
                  aria-label="Dialing code"
                  disabled={!canManageSettings}
                  value={dialCode}
                  onChange={(e) => setDialCode(e.target.value)}
                  className="w-24 shrink-0 rounded border border-slate-300 bg-white px-2 py-2 font-mono text-xs text-slate-900 focus:border-teal-700 focus:outline-none disabled:bg-slate-50"
                >
                  <option value="">Code</option>
                  {uniqueDialOptions.map((opt) => (
                    <option key={`${opt.countryCode}-${opt.dialCode}`} value={opt.dialCode}>
                      {opt.label}
                    </option>
                  ))}
                </select>
                <input
                  type="tel"
                  disabled={!canManageSettings}
                  value={localPhone}
                  onChange={(e) => setLocalPhone(e.target.value)}
                  placeholder={selectedCountry?.phonePlaceholder ?? '+1 415 555 0199'}
                  className="min-w-0 flex-1 rounded border border-slate-300 px-2.5 py-2 font-mono text-sm tabular-nums text-slate-900 focus:border-teal-700 focus:outline-none disabled:bg-slate-50"
                />
              </div>
              {localPhone.trim() && (
                <p className="text-[11px] text-slate-500">
                  {normalizedPhone ? (
                    <>
                      E.164: <span className="font-mono text-teal-800">{normalizedPhone}</span>
                    </>
                  ) : (
                    <span className="text-amber-700">Include a valid country dialing code.</span>
                  )}
                </p>
              )}
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <label className="space-y-1 text-xs font-medium text-slate-700">
              <span>{addressFormat?.addressLineLabel ?? 'Street address'}</span>
              <input
                disabled={!canManageSettings}
                value={addressLine}
                onChange={(e) => setAddressLine(e.target.value)}
                placeholder={addressFormat?.addressLinePlaceholder ?? '123 Main Street'}
                className="w-full rounded border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-teal-700 focus:outline-none disabled:bg-slate-50"
              />
            </label>
            <label className="space-y-1 text-xs font-medium text-slate-700">
              <span>{addressFormat?.addressLine2Label ?? 'Suite / unit (optional)'}</span>
              <input
                disabled={!canManageSettings}
                value={addressLine2}
                onChange={(e) => setAddressLine2(e.target.value)}
                placeholder={addressFormat?.addressLine2Placeholder ?? 'Floor 2, Unit B'}
                className="w-full rounded border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-teal-700 focus:outline-none disabled:bg-slate-50"
              />
            </label>
          </div>

          <div
            className={`grid gap-4 ${
              showRegionField && showPostalField
                ? 'sm:grid-cols-3'
                : showRegionField || showPostalField
                  ? 'sm:grid-cols-2'
                  : 'sm:grid-cols-1'
            }`}
          >
            <label className="space-y-1 text-xs font-medium text-slate-700">
              <span>{addressFormat?.cityLabel ?? 'City'}</span>
              <input
                disabled={!canManageSettings}
                value={city}
                onChange={(e) => setCity(e.target.value)}
                placeholder={addressFormat?.cityPlaceholder ?? 'City'}
                className="w-full rounded border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-teal-700 focus:outline-none disabled:bg-slate-50"
              />
            </label>
            {showRegionField && (
              <label className="space-y-1 text-xs font-medium text-slate-700">
                <span>{addressFormat?.regionLabel ?? 'State / Province / Region'}</span>
                <input
                  disabled={!canManageSettings}
                  value={region}
                  onChange={(e) => setRegion(e.target.value)}
                  placeholder={addressFormat?.regionPlaceholder ?? 'Region (optional)'}
                  className="w-full rounded border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-teal-700 focus:outline-none disabled:bg-slate-50"
                />
              </label>
            )}
            {showPostalField && (
              <label className="space-y-1 text-xs font-medium text-slate-700">
                <span>{addressFormat?.postalLabel ?? 'Postal / ZIP code'}</span>
                <input
                  disabled={!canManageSettings}
                  value={postalCode}
                  onChange={(e) => setPostalCode(e.target.value)}
                  placeholder={addressFormat?.postalPlaceholder ?? 'Postal code'}
                  className="w-full rounded border border-slate-300 px-3 py-2 font-mono text-sm tabular-nums text-slate-900 focus:border-teal-700 focus:outline-none disabled:bg-slate-50"
                />
              </label>
            )}
          </div>

          <label className="block space-y-1 text-xs font-medium text-slate-700">
            <span>Dine-in menu tagline (optional)</span>
            <input
              maxLength={140}
              disabled={!canManageSettings}
              value={dineInTagline}
              onChange={(e) => setDineInTagline(e.target.value)}
              placeholder="Seasonal kitchen, served fresh to your table"
              className="w-full rounded border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-teal-700 focus:outline-none disabled:bg-slate-50"
            />
          </label>

          <div className="grid gap-4 sm:grid-cols-3">
            <label className="space-y-1 text-xs font-medium text-slate-700">
              <span>Tax name</span>
              <input
                disabled={!canManageSettings}
                value={taxName}
                maxLength={40}
                onChange={(e) => setTaxName(e.target.value)}
                placeholder={selectedCountry?.taxSuggestion.defaultTaxName ?? 'VAT, Sales Tax, GST'}
                className="w-full rounded border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-teal-700 focus:outline-none disabled:bg-slate-50"
              />
            </label>
            <label className="space-y-1 text-xs font-medium text-slate-700">
              <span>Default tax rate (%)</span>
              <input
                type="number"
                min={0}
                max={100}
                step="0.01"
                disabled={!canManageSettings}
                value={taxRatePercent}
                onChange={(e) => setTaxRatePercent(e.target.value)}
                className="w-full rounded border border-slate-300 px-3 py-2 font-mono text-sm tabular-nums text-slate-900 focus:border-teal-700 focus:outline-none disabled:bg-slate-50"
              />
            </label>
            <label className="space-y-1 text-xs font-medium text-slate-700">
              <span>Pricing mode</span>
              <select
                disabled={!canManageSettings}
                value={taxInclusive ? 'inclusive' : 'exclusive'}
                onChange={(e) => setTaxInclusive(e.target.value === 'inclusive')}
                className="w-full rounded border border-slate-300 bg-white px-2.5 py-2 text-sm text-slate-900 focus:border-teal-700 focus:outline-none disabled:bg-slate-50"
              >
                <option value="exclusive">Tax-exclusive</option>
                <option value="inclusive">Tax-inclusive</option>
              </select>
            </label>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <label className="space-y-1 text-xs font-medium text-slate-700">
              <span>Default prep time (minutes)</span>
              <input
                type="number"
                min={5}
                max={180}
                disabled={!canManageSettings}
                value={defaultPrepMinutes}
                onChange={(e) => setDefaultPrepMinutes(Number(e.target.value) || 20)}
                className="w-full rounded border border-slate-300 px-3 py-2 font-mono text-sm tabular-nums text-slate-900 focus:border-teal-700 focus:outline-none disabled:bg-slate-50"
              />
            </label>
            <div className="flex flex-wrap items-end gap-5 pb-2">
              <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-800">
                <input
                  type="checkbox"
                  disabled={!canManageSettings}
                  checked={showEstimatedPrepTime}
                  onChange={(e) => setShowEstimatedPrepTime(e.target.checked)}
                  className="h-4 w-4 rounded border-slate-300 text-teal-700"
                />
                Show prep time
              </label>
              <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-800">
                <input
                  type="checkbox"
                  disabled={!canManageSettings}
                  checked={allowOrderNotes}
                  onChange={(e) => setAllowOrderNotes(e.target.checked)}
                  className="h-4 w-4 rounded border-slate-300 text-teal-700"
                />
                Allow guest notes
              </label>
              <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-800">
                <input
                  type="checkbox"
                  disabled={!canManageSettings}
                  checked={taxRegistered}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setTaxRegistered(checked);
                    if (!checked) setTaxId('');
                  }}
                  className="h-4 w-4 rounded border-slate-300 text-teal-700"
                />
                Tax registered
              </label>
            </div>
          </div>

          {taxRegistered && (
            <label className="block space-y-1 text-xs font-medium text-slate-700">
              <span>{selectedCountry?.taxSuggestion.taxIdLabel ?? 'Tax identification number'}</span>
              <input
                disabled={!canManageSettings}
                value={taxId}
                maxLength={40}
                onChange={(e) => setTaxId(e.target.value)}
                placeholder={selectedCountry?.taxSuggestion.taxIdPlaceholder ?? 'Tax ID / Registration No.'}
                className="w-full rounded border border-slate-300 px-3 py-2 font-mono text-sm text-slate-900 focus:border-teal-700 focus:outline-none disabled:bg-slate-50"
              />
            </label>
          )}

          {error && <p className="text-xs font-medium text-red-700">{error}</p>}
          {message && <p className="text-xs font-medium text-teal-800">{message}</p>}

          <div className="pt-1">
            <button
              type="submit"
              disabled={busy || !canManageSettings}
              className="rounded-md bg-teal-700 px-4 py-2 text-xs font-semibold text-white hover:bg-teal-800 disabled:opacity-50"
            >
              Save profile
            </button>
          </div>
        </form>

        <section className="flex flex-col border border-slate-200 bg-white">
          <div className="border-b border-slate-200 px-6 py-4">
            <h2 className="text-base font-semibold text-slate-900">Recent audit log</h2>
            <p className="text-xs text-slate-500">
              Append-only events strictly scoped to {restaurant.slug} · Times in{' '}
              <span className="font-mono">{getEffectiveTimeZone(restaurant.timeZone)}</span>
            </p>
          </div>
          {auditLogs.length === 0 ? (
            <div className="p-6 text-sm text-slate-500">
              No audit events accessible for your current role ({session.role}).
            </div>
          ) : (
            <div className="max-h-96 divide-y divide-slate-100 overflow-y-auto">
              {auditLogs.map((log) => (
                <div key={log.id} className="px-6 py-3 text-xs">
                  <div className="flex items-center justify-between gap-3">
                    <span className="font-mono font-medium text-slate-900">{log.action}</span>
                    <span
                      title={formatDateTimeInTimeZone(log.createdAt, restaurant.timeZone)}
                      className="font-mono text-slate-500 tabular-nums"
                    >
                      {formatTimeInTimeZone(log.createdAt, restaurant.timeZone)}
                    </span>
                  </div>
                  <p className="mt-0.5 text-slate-500">
                    {log.actorRole ?? 'SYSTEM'} · {log.entityType}
                  </p>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
