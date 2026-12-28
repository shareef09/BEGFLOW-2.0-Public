import { useMemo, useState, type FormEvent } from 'react';
import { apiRequest, ApiRequestError, setCsrfToken } from '../../lib/apiClient.ts';
import { CountrySelector } from '../../components/CountrySelector.tsx';
import {
  DIAL_CODE_OPTIONS,
  SUPPORTED_CURRENCIES,
  getCountryByCode,
  getSupportedTimeZones,
  normalizePhoneToE164,
  type CountryOption,
} from '../../../shared/constants/worldwide.ts';
import type { ActiveSessionDto, RestaurantProfileDto } from '../../../shared/types/contracts.ts';

type AuthMode = 'register' | 'login' | 'reset';

const INDIA_GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;

interface OnboardingViewProps {
  onSuccess: (payload: { restaurant: RestaurantProfileDto; session: ActiveSessionDto }) => void;
  onLoginSuccess: (session: ActiveSessionDto) => void;
}

export function OnboardingView({ onSuccess, onLoginSuccess }: OnboardingViewProps) {
  const [mode, setMode] = useState<AuthMode>('register');

  // Register state — zero single-country permanent defaults
  const [displayName, setDisplayName] = useState('');
  const [legalName, setLegalName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugTouched, setSlugTouched] = useState(false);
  const [ownerName, setOwnerName] = useState('');
  const [ownerEmail, setOwnerEmail] = useState('');
  const [ownerPassword, setOwnerPassword] = useState('');

  // Global locale & contact
  const [countryCode, setCountryCode] = useState('');
  const [currencyCode, setCurrencyCode] = useState('');
  const [currencyTouched, setCurrencyTouched] = useState(false);
  const [timeZone, setTimeZone] = useState('');
  const [timeZoneTouched, setTimeZoneTouched] = useState(false);
  const [dialCode, setDialCode] = useState('');
  const [dialCodeTouched, setDialCodeTouched] = useState(false);
  const [localPhone, setLocalPhone] = useState('');

  // Adaptive address
  const [addressLine, setAddressLine] = useState('');
  const [addressLine2, setAddressLine2] = useState('');
  const [city, setCity] = useState('');
  const [region, setRegion] = useState('');
  const [postalCode, setPostalCode] = useState('');

  // Configurable global tax
  const [taxRegistered, setTaxRegistered] = useState(false);
  const [taxName, setTaxName] = useState('');
  const [taxNameTouched, setTaxNameTouched] = useState(false);
  const [taxRatePercent, setTaxRatePercent] = useState('0');
  const [taxId, setTaxId] = useState('');
  const [taxInclusive, setTaxInclusive] = useState(false);

  // Login state
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [loginTenantSlug, setLoginTenantSlug] = useState('');

  // Reset password state
  const [resetEmail, setResetEmail] = useState('');
  const [resetToken, setResetToken] = useState('');
  const [resetNewPassword, setResetNewPassword] = useState('');
  const [resetNotice, setResetNotice] = useState<string | null>(null);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedCountry = useMemo(() => getCountryByCode(countryCode), [countryCode]);
  const timeZones = useMemo(() => getSupportedTimeZones(), []);
  const addressFormat = selectedCountry?.addressFormat;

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

  const handleDisplayName = (val: string) => {
    setDisplayName(val);
    if (!legalName) setLegalName(val);
    if (!slugTouched) {
      const autoSlug = val
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48);
      setSlug(autoSlug);
    }
  };

  const handleCountryChange = (nextCode: string, country: CountryOption | null) => {
    setCountryCode(nextCode);
    if (!country) return;
    if (!currencyTouched) setCurrencyCode(country.defaultCurrency);
    if (!timeZoneTouched) setTimeZone(country.defaultTimeZone);
    if (!dialCodeTouched) setDialCode(country.dialCode);
    if (!taxNameTouched) setTaxName(country.taxSuggestion.defaultTaxName);
    if (!country.addressFormat.showRegion) setRegion('');
    if (!country.addressFormat.showPostalCode) setPostalCode('');
  };

  const switchMode = (next: AuthMode) => {
    setMode(next);
    setError(null);
    setResetNotice(null);
  };

  const handleRegister = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);

    const trimmedPhone = localPhone.trim();
    if (trimmedPhone && !normalizedPhone) {
      setError(
        dialCode
          ? 'Enter a valid phone number for the selected country code (e.g. include 6–14 digits).'
          : 'Select an international dialing code or enter the phone number with a leading + country code.',
      );
      return;
    }

    const parsedRate = Number(taxRatePercent === '' ? '0' : taxRatePercent);
    if (!Number.isFinite(parsedRate) || parsedRate < 0 || parsedRate > 100) {
      setError('Tax rate must be between 0% and 100%.');
      return;
    }
    const defaultTaxRateBps = Math.round(parsedRate * 100);

    const showRegion = !addressFormat || addressFormat.showRegion;
    const showPostal = !addressFormat || addressFormat.showPostalCode;
    const cleanTaxName = taxName.trim();
    const cleanTaxId = taxId.trim();
    const isIndianGst =
      countryCode === 'IN' && taxRegistered && cleanTaxName.toUpperCase() === 'GST';

    setBusy(true);
    try {
      const data = await apiRequest<{ restaurant: RestaurantProfileDto; session: ActiveSessionDto }>(
        '/restaurants/onboard',
        {
          method: 'POST',
          body: {
            slug: slug.trim().toLowerCase(),
            legalName: legalName.trim(),
            displayName: displayName.trim(),
            ownerName: ownerName.trim(),
            ownerEmail: ownerEmail.trim(),
            ownerPassword,
            ...(countryCode ? { countryCode } : {}),
            ...(currencyCode ? { currencyCode } : {}),
            ...(timeZone ? { timeZone } : {}),
            ...(normalizedPhone ? { contactPhone: normalizedPhone } : {}),
            ...(addressLine.trim() ? { addressLine: addressLine.trim() } : {}),
            ...(addressLine2.trim() ? { addressLine2: addressLine2.trim() } : {}),
            ...(city.trim() ? { city: city.trim() } : {}),
            ...(showRegion && region.trim() ? { state: region.trim() } : {}),
            ...(showPostal && postalCode.trim() ? { postalCode: postalCode.trim() } : {}),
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
          },
        },
      );
      setCsrfToken(data.session.csrfToken);
      onSuccess(data);
    } catch (err) {
      if (err instanceof ApiRequestError) {
        setError(err.message);
      } else {
        setError('Unable to register restaurant. Please check the fields and try again.');
      }
    } finally {
      setBusy(false);
    }
  };

  const handleLogin = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const session = await apiRequest<ActiveSessionDto>('/auth/login', {
        method: 'POST',
        body: {
          email: loginEmail.trim(),
          password: loginPassword,
          ...(loginTenantSlug.trim() ? { tenantSlug: loginTenantSlug.trim().toLowerCase() } : {}),
        },
        skipAutoRefresh: true,
      });
      setCsrfToken(session.csrfToken);
      onLoginSuccess(session);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Unable to sign in.');
    } finally {
      setBusy(false);
    }
  };

  const handleRequestReset = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setResetNotice(null);
    try {
      const res = await apiRequest<{
        accepted: boolean;
        message: string;
        devPreviewToken?: string;
      }>('/auth/forgot-password', {
        method: 'POST',
        body: { email: resetEmail.trim() },
        skipAutoRefresh: true,
      });
      setResetNotice(res.message);
      if (res.devPreviewToken) {
        setResetToken(res.devPreviewToken);
      }
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Unable to request reset link.');
    } finally {
      setBusy(false);
    }
  };

  const handleCompleteReset = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setResetNotice(null);
    try {
      const res = await apiRequest<{ reset: boolean; message: string }>('/auth/reset-password', {
        method: 'POST',
        body: {
          token: resetToken.trim(),
          newPassword: resetNewPassword,
        },
        skipAutoRefresh: true,
      });
      setResetNotice(res.message);
      setResetToken('');
      setResetNewPassword('');
      setMode('login');
      setLoginEmail(resetEmail.trim());
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Unable to reset password.');
    } finally {
      setBusy(false);
    }
  };

  const showRegionField = !addressFormat || addressFormat.showRegion;
  const showPostalField = !addressFormat || addressFormat.showPostalCode;

  return (
    <section className="mx-auto max-w-2xl border border-slate-200 bg-white">
      <div className="border-b border-slate-200 px-6 py-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <p className="text-xs font-medium text-teal-800">
            BEGFLOW 2.0 · Global restaurant workspace
          </p>
          <div className="flex gap-1 rounded-lg bg-slate-100 p-1">
            {(
              [
                ['register', 'Register'],
                ['login', 'Sign in'],
                ['reset', 'Reset password'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => switchMode(key)}
                className={`rounded-md px-3 py-1.5 text-xs font-medium whitespace-nowrap transition-colors ${
                  mode === key
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        <h1 className="mt-2 font-display text-2xl font-bold tracking-tight text-slate-900">
          {mode === 'register'
            ? 'Register your restaurant'
            : mode === 'login'
              ? 'Sign in to your restaurant'
              : 'Reset account password'}
        </h1>
        <p className="mt-1 text-sm text-slate-600">
          {mode === 'register'
            ? 'Creates an isolated multi-tenant workspace configured for your country, currency, time zone, and local tax rules.'
            : mode === 'login'
              ? 'Authenticate with your owner or staff credentials. Failed attempts are rate-limited and locked after 5 tries.'
              : 'Request a one-time hashed reset token. Completing a reset revokes all previous sessions across devices.'}
        </p>
      </div>

      {mode === 'register' && (
        <form onSubmit={handleRegister} className="space-y-5 px-6 py-6">
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="space-y-1 text-xs font-medium text-slate-700">
              <span>Display name</span>
              <input
                required
                minLength={2}
                value={displayName}
                onChange={(e) => handleDisplayName(e.target.value)}
                placeholder="Harbor Bistro"
                className="w-full rounded border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-teal-700 focus:outline-none"
              />
            </label>
            <label className="space-y-1 text-xs font-medium text-slate-700">
              <span>Legal entity name</span>
              <input
                required
                minLength={2}
                value={legalName}
                onChange={(e) => setLegalName(e.target.value)}
                placeholder="Harbor Hospitality Ltd"
                className="w-full rounded border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-teal-700 focus:outline-none"
              />
            </label>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <label className="space-y-1 text-xs font-medium text-slate-700">
              <span>Unique restaurant ID (slug)</span>
              <input
                required
                minLength={3}
                maxLength={48}
                pattern="[a-z0-9-]+"
                value={slug}
                onChange={(e) => {
                  setSlugTouched(true);
                  setSlug(e.target.value.toLowerCase());
                }}
                placeholder="harbor-bistro"
                className="w-full rounded border border-slate-300 px-3 py-2 font-mono text-sm text-slate-900 focus:border-teal-700 focus:outline-none"
              />
            </label>
            <CountrySelector
              value={countryCode}
              onChange={handleCountryChange}
              placeholder="Select country..."
              allowClear
            />
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <label className="space-y-1 text-xs font-medium text-slate-700">
              <span>Base currency (ISO 4217)</span>
              <select
                value={currencyCode}
                onChange={(e) => {
                  setCurrencyTouched(true);
                  setCurrencyCode(e.target.value);
                }}
                className="w-full rounded border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-teal-700 focus:outline-none"
              >
                <option value="">Select currency...</option>
                {SUPPORTED_CURRENCIES.map((cur) => (
                  <option key={cur.code} value={cur.code}>
                    {cur.code} — {cur.name} ({cur.symbol})
                  </option>
                ))}
              </select>
            </label>
            <label className="space-y-1 text-xs font-medium text-slate-700">
              <span>Time zone (IANA)</span>
              <select
                value={timeZone}
                onChange={(e) => {
                  setTimeZoneTouched(true);
                  setTimeZone(e.target.value);
                }}
                className="w-full rounded border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-teal-700 focus:outline-none"
              >
                <option value="">Select time zone...</option>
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
              <span>Owner full name</span>
              <input
                required
                minLength={2}
                value={ownerName}
                onChange={(e) => setOwnerName(e.target.value)}
                placeholder="Alex Morgan"
                className="w-full rounded border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-teal-700 focus:outline-none"
              />
            </label>
            <label className="space-y-1 text-xs font-medium text-slate-700">
              <span>Owner email</span>
              <input
                required
                type="email"
                value={ownerEmail}
                onChange={(e) => setOwnerEmail(e.target.value)}
                placeholder="owner@example.com"
                className="w-full rounded border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-teal-700 focus:outline-none"
              />
            </label>
          </div>

          <label className="block space-y-1 text-xs font-medium text-slate-700">
            <span>Owner password (min 10 characters with uppercase, lowercase & number)</span>
            <input
              required
              type="password"
              minLength={10}
              value={ownerPassword}
              onChange={(e) => setOwnerPassword(e.target.value)}
              placeholder="StrongPass123"
              className="w-full rounded border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-teal-700 focus:outline-none"
            />
          </label>

          <div className="space-y-1">
            <span className="block text-xs font-medium text-slate-700">
              Contact phone (international E.164)
            </span>
            <div className="flex gap-2">
              <select
                aria-label="Dialing code"
                value={dialCode}
                onChange={(e) => {
                  setDialCodeTouched(true);
                  setDialCode(e.target.value);
                }}
                className="w-32 shrink-0 rounded border border-slate-300 bg-white px-2.5 py-2 font-mono text-xs text-slate-900 focus:border-teal-700 focus:outline-none"
              >
                <option value="">Code...</option>
                {uniqueDialOptions.map((opt) => (
                  <option key={`${opt.countryCode}-${opt.dialCode}`} value={opt.dialCode}>
                    {opt.label}
                  </option>
                ))}
              </select>
              <input
                type="tel"
                value={localPhone}
                onChange={(e) => setLocalPhone(e.target.value)}
                placeholder={selectedCountry?.phonePlaceholder ?? '+1 415 555 0199'}
                className="min-w-0 flex-1 rounded border border-slate-300 px-3 py-2 font-mono text-sm tabular-nums text-slate-900 focus:border-teal-700 focus:outline-none"
              />
            </div>
            {localPhone.trim() && (
              <p className="text-[11px] text-slate-500">
                {normalizedPhone ? (
                  <>
                    Stored as <span className="font-mono text-teal-800">{normalizedPhone}</span>
                  </>
                ) : (
                  <span className="text-amber-700">
                    Enter a valid number with dialing code (e.g. +44 20 7946 0958).
                  </span>
                )}
              </p>
            )}
          </div>

          <div className="space-y-3 border-t border-slate-200 pt-4">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 className="text-xs font-semibold text-slate-900">Address</h2>
              {selectedCountry && !showPostalField && (
                <span className="text-[11px] text-slate-500">
                  Postal code is not required in {selectedCountry.name}.
                </span>
              )}
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <label className="space-y-1 text-xs font-medium text-slate-700">
                <span>{addressFormat?.addressLineLabel ?? 'Street address'}</span>
                <input
                  value={addressLine}
                  onChange={(e) => setAddressLine(e.target.value)}
                  placeholder={addressFormat?.addressLinePlaceholder ?? '123 Main Street'}
                  className="w-full rounded border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-teal-700 focus:outline-none"
                />
              </label>
              <label className="space-y-1 text-xs font-medium text-slate-700">
                <span>{addressFormat?.addressLine2Label ?? 'Suite / unit / building (optional)'}</span>
                <input
                  value={addressLine2}
                  onChange={(e) => setAddressLine2(e.target.value)}
                  placeholder={addressFormat?.addressLine2Placeholder ?? 'Floor 2, Unit B'}
                  className="w-full rounded border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-teal-700 focus:outline-none"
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
                  value={city}
                  onChange={(e) => setCity(e.target.value)}
                  placeholder={addressFormat?.cityPlaceholder ?? 'City'}
                  className="w-full rounded border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-teal-700 focus:outline-none"
                />
              </label>
              {showRegionField && (
                <label className="space-y-1 text-xs font-medium text-slate-700">
                  <span>{addressFormat?.regionLabel ?? 'State / Province / Region'}</span>
                  <input
                    value={region}
                    onChange={(e) => setRegion(e.target.value)}
                    placeholder={addressFormat?.regionPlaceholder ?? 'Region (optional)'}
                    className="w-full rounded border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-teal-700 focus:outline-none"
                  />
                </label>
              )}
              {showPostalField && (
                <label className="space-y-1 text-xs font-medium text-slate-700">
                  <span>{addressFormat?.postalLabel ?? 'Postal / ZIP code'}</span>
                  <input
                    value={postalCode}
                    onChange={(e) => setPostalCode(e.target.value)}
                    placeholder={addressFormat?.postalPlaceholder ?? 'Postal code (optional)'}
                    className="w-full rounded border border-slate-300 px-3 py-2 font-mono text-sm tabular-nums text-slate-900 focus:border-teal-700 focus:outline-none"
                  />
                </label>
              )}
            </div>
          </div>

          <div className="space-y-3 border-t border-slate-200 pt-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-xs font-semibold text-slate-900">Tax configuration</h2>
              <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-800">
                <input
                  type="checkbox"
                  checked={taxRegistered}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setTaxRegistered(checked);
                    if (!checked) setTaxId('');
                  }}
                  className="h-4 w-4 rounded border-slate-300 text-teal-700 focus:ring-teal-700"
                />
                Tax registered restaurant
              </label>
            </div>

            <div className="grid gap-4 sm:grid-cols-3">
              <label className="space-y-1 text-xs font-medium text-slate-700">
                <span>Tax name</span>
                <input
                  value={taxName}
                  maxLength={40}
                  onChange={(e) => {
                    setTaxNameTouched(true);
                    setTaxName(e.target.value);
                  }}
                  placeholder={selectedCountry?.taxSuggestion.defaultTaxName ?? 'VAT, Sales Tax, GST'}
                  className="w-full rounded border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-teal-700 focus:outline-none"
                />
              </label>
              <label className="space-y-1 text-xs font-medium text-slate-700">
                <span>Default tax rate (%)</span>
                <input
                  type="number"
                  min={0}
                  max={100}
                  step="0.01"
                  value={taxRatePercent}
                  onChange={(e) => setTaxRatePercent(e.target.value)}
                  className="w-full rounded border border-slate-300 px-3 py-2 font-mono text-sm tabular-nums text-slate-900 focus:border-teal-700 focus:outline-none"
                />
              </label>
              <label className="space-y-1 text-xs font-medium text-slate-700">
                <span>Pricing mode</span>
                <select
                  value={taxInclusive ? 'inclusive' : 'exclusive'}
                  onChange={(e) => setTaxInclusive(e.target.value === 'inclusive')}
                  className="w-full rounded border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-teal-700 focus:outline-none"
                >
                  <option value="exclusive">Tax-exclusive</option>
                  <option value="inclusive">Tax-inclusive</option>
                </select>
              </label>
            </div>

            {taxRegistered && (
              <label className="block space-y-1 text-xs font-medium text-slate-700">
                <span>{selectedCountry?.taxSuggestion.taxIdLabel ?? 'Tax identification number'}</span>
                <input
                  value={taxId}
                  maxLength={40}
                  onChange={(e) => setTaxId(e.target.value)}
                  placeholder={selectedCountry?.taxSuggestion.taxIdPlaceholder ?? 'Tax ID / Registration No.'}
                  className="w-full rounded border border-slate-300 px-3 py-2 font-mono text-sm text-slate-900 focus:border-teal-700 focus:outline-none"
                />
              </label>
            )}
          </div>

          {error && <p className="text-sm font-medium text-red-700">{error}</p>}

          <div className="flex items-center justify-between gap-4 pt-2">
            <p className="text-xs text-slate-500">
              No payment credentials or cloud setup required.
            </p>
            <button
              type="submit"
              disabled={busy}
              className="rounded-md bg-teal-700 px-5 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-teal-800 disabled:opacity-60 whitespace-nowrap"
            >
              {busy ? 'Creating...' : 'Create restaurant'}
            </button>
          </div>
        </form>
      )}

      {mode === 'login' && (
        <form onSubmit={handleLogin} className="space-y-4 px-6 py-6">
          <label className="block space-y-1 text-xs font-medium text-slate-700">
            <span>Email address</span>
            <input
              required
              type="email"
              value={loginEmail}
              onChange={(e) => setLoginEmail(e.target.value)}
              placeholder="owner@example.com"
              className="w-full rounded border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-teal-700 focus:outline-none"
            />
          </label>
          <label className="block space-y-1 text-xs font-medium text-slate-700">
            <span>Password</span>
            <input
              required
              type="password"
              value={loginPassword}
              onChange={(e) => setLoginPassword(e.target.value)}
              className="w-full rounded border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-teal-700 focus:outline-none"
            />
          </label>
          <label className="block space-y-1 text-xs font-medium text-slate-700">
            <span>Restaurant ID / slug (optional)</span>
            <input
              value={loginTenantSlug}
              onChange={(e) => setLoginTenantSlug(e.target.value.toLowerCase())}
              placeholder="harbor-bistro"
              className="w-full rounded border border-slate-300 px-3 py-2 font-mono text-sm text-slate-900 focus:border-teal-700 focus:outline-none"
            />
          </label>
          {resetNotice && <p className="text-xs font-medium text-teal-800">{resetNotice}</p>}
          {error && <p className="text-sm font-medium text-red-700">{error}</p>}
          <div className="flex items-center justify-between pt-2">
            <button
              type="button"
              onClick={() => switchMode('reset')}
              className="text-xs font-medium text-slate-600 underline hover:text-slate-900"
            >
              Forgot password?
            </button>
            <button
              type="submit"
              disabled={busy}
              className="rounded-md bg-teal-700 px-5 py-2.5 text-sm font-semibold text-white hover:bg-teal-800 disabled:opacity-60"
            >
              {busy ? 'Signing in...' : 'Sign in'}
            </button>
          </div>
        </form>
      )}

      {mode === 'reset' && (
        <div className="space-y-6 px-6 py-6">
          <form onSubmit={handleRequestReset} className="space-y-3 border-b border-slate-200 pb-5">
            <label className="block space-y-1 text-xs font-medium text-slate-700">
              <span>Account email</span>
              <input
                required
                type="email"
                value={resetEmail}
                onChange={(e) => setResetEmail(e.target.value)}
                placeholder="owner@example.com"
                className="w-full rounded border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-teal-700 focus:outline-none"
              />
            </label>
            <button
              type="submit"
              disabled={busy}
              className="rounded-md bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
            >
              Request reset token
            </button>
          </form>

          <form onSubmit={handleCompleteReset} className="space-y-3">
            <label className="block space-y-1 text-xs font-medium text-slate-700">
              <span>One-time reset token</span>
              <input
                required
                value={resetToken}
                onChange={(e) => setResetToken(e.target.value)}
                placeholder="Paste reset token"
                className="w-full rounded border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900 focus:border-teal-700 focus:outline-none"
              />
            </label>
            <label className="block space-y-1 text-xs font-medium text-slate-700">
              <span>New password (min 10 chars, upper, lower, number)</span>
              <input
                required
                type="password"
                minLength={10}
                value={resetNewPassword}
                onChange={(e) => setResetNewPassword(e.target.value)}
                className="w-full rounded border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-teal-700 focus:outline-none"
              />
            </label>
            <button
              type="submit"
              disabled={busy}
              className="rounded-md bg-teal-700 px-4 py-2 text-xs font-semibold text-white hover:bg-teal-800 disabled:opacity-60"
            >
              Set new password
            </button>
          </form>

          {resetNotice && <p className="text-xs font-medium text-teal-800">{resetNotice}</p>}
          {error && <p className="text-sm font-medium text-red-700">{error}</p>}
        </div>
      )}
    </section>
  );
}
