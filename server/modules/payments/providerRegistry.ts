import { AppError } from '../../middleware/errorHandler.ts';
import type {
  PaymentProviderAdapter,
  PaymentProviderEligibilityDto,
  PaymentProviderIntegrationStatus,
  TenantPaymentProvidersOverviewDto,
  TenantPaymentSettingsDto,
} from '../../../shared/types/contracts.ts';

export interface ProviderEligibilityContext {
  countryCode: string | null;
  currencyCode: string | null;
}

export interface ProviderSelectionInput {
  tenantId: string;
  countryCode: string | null;
  currencyCode: string;
  settings: TenantPaymentSettingsDto;
  requestedProvider?: string | null;
}

export interface ProviderEligibilityEvaluation {
  countryEligible: boolean;
  currencyEligible: boolean;
  eligible: boolean;
  configured: boolean;
  webhookConfigured: boolean;
  ineligibilityReasons: string[];
}

const PROVIDER_CODE_REGEX = /^[A-Z0-9_]{2,32}$/;

const DEFAULT_PROVIDER_NOTES: ReadonlyMap<string, string> = new Map([
  [
    'CASHFREE',
    'Server-side adapter implemented. Primarily supports India (INR) unless additional currencies are explicitly enabled on the merchant account.',
  ],
  [
    'STRIPE',
    'Server-side Checkout Sessions adapter implemented (Step 5C). Requires STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, STRIPE_RETURN_URL_BASE, and explicit country/currency allowlists. Live API verification pending.',
  ],
  [
    'ADYEN',
    'Server-side Checkout Sessions v71 adapter implemented (Step 5D). Requires ADYEN_API_KEY, ADYEN_MERCHANT_ACCOUNT, ADYEN_HMAC_KEY, ADYEN_RETURN_URL_BASE, explicit country/currency allowlists, and ADYEN_LIVE_ENDPOINT_URL_PREFIX in production. Live API verification pending.',
  ],
  [
    'PAYPAL',
    'Server-side Orders v2 adapter implemented (Step 5E). Requires PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET, PAYPAL_WEBHOOK_ID, PAYPAL_RETURN_URL_BASE, and explicit country/currency allowlists. Optional PAYPAL_MERCHANT_ID enforces payee parity. Live API verification pending.',
  ],
]);

export function normalizeProviderCode(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().toUpperCase();
  return PROVIDER_CODE_REGEX.test(cleaned) ? cleaned : null;
}

export function evaluateAdapterEligibility(
  adapter: PaymentProviderAdapter,
  ctx: ProviderEligibilityContext,
): ProviderEligibilityEvaluation {
  const configured = adapter.isConfigured();
  const webhookConfigured = adapter.isWebhookConfigured ? adapter.isWebhookConfigured() : configured;
  const ineligibilityReasons: string[] = [];

  const country = ctx.countryCode ? ctx.countryCode.trim().toUpperCase() : null;
  const currency = ctx.currencyCode ? ctx.currencyCode.trim().toUpperCase() : null;

  let countryEligible = true;
  if (adapter.supportedCountries && adapter.supportedCountries !== '*') {
    if (adapter.supportedCountries.length === 0) {
      countryEligible = false;
      ineligibilityReasons.push('NO_COUNTRIES_CONFIGURED');
    } else if (country && !adapter.supportedCountries.includes(country)) {
      countryEligible = false;
      ineligibilityReasons.push(`COUNTRY_NOT_SUPPORTED:${country}`);
    }
  }

  let currencyEligible = true;
  if (adapter.supportedCurrencies !== '*') {
    if (adapter.supportedCurrencies.length === 0) {
      currencyEligible = false;
      ineligibilityReasons.push('NO_CURRENCIES_CONFIGURED');
    } else if (currency && !adapter.supportedCurrencies.includes(currency)) {
      currencyEligible = false;
      ineligibilityReasons.push(`CURRENCY_NOT_SUPPORTED:${currency}`);
    }
  }

  if (!configured) {
    ineligibilityReasons.push('CREDENTIALS_NOT_CONFIGURED');
  }

  const integrationStatus: PaymentProviderIntegrationStatus =
    adapter.integrationStatus ?? 'IMPLEMENTED_ADAPTER';
  if (integrationStatus === 'FOUNDATION_STUB') {
    ineligibilityReasons.push('FOUNDATION_STUB_ONLY');
  }

  return {
    countryEligible,
    currencyEligible,
    eligible: countryEligible && currencyEligible,
    configured,
    webhookConfigured,
    ineligibilityReasons,
  };
}

/**
 * Secure, prototype-pollution-free multi-provider registry backed by a Map.
 * Never assumes every provider supports every country or currency, and never
 * silently converts currencies.
 */
export class PaymentProviderRegistry {
  private readonly adapters = new Map<string, PaymentProviderAdapter>();

  constructor(adapters: readonly PaymentProviderAdapter[] = []) {
    for (const adapter of adapters) {
      this.register(adapter);
    }
  }

  register(adapter: PaymentProviderAdapter): this {
    const code = normalizeProviderCode(adapter.providerCode);
    if (!code) {
      throw new Error(`Invalid payment provider code: ${adapter.providerCode}`);
    }
    this.adapters.set(code, adapter);
    return this;
  }

  get(providerCode: string | null | undefined): PaymentProviderAdapter | undefined {
    const code = normalizeProviderCode(providerCode);
    if (!code) return undefined;
    return this.adapters.get(code);
  }

  has(providerCode: string | null | undefined): boolean {
    return this.get(providerCode) !== undefined;
  }

  listAdapters(): PaymentProviderAdapter[] {
    return [...this.adapters.values()];
  }

  listCodes(): string[] {
    return [...this.adapters.keys()];
  }

  healthSummary(): Array<{
    provider: string;
    configured: boolean;
    integrationStatus: PaymentProviderIntegrationStatus;
  }> {
    return [...this.adapters.values()].map((adapter) => ({
      provider: adapter.providerCode.toUpperCase(),
      configured: adapter.isConfigured(),
      integrationStatus: adapter.integrationStatus ?? 'IMPLEMENTED_ADAPTER',
    }));
  }

  describeForTenant(input: {
    tenantId: string;
    countryCode: string | null;
    currencyCode: string | null;
    settings: TenantPaymentSettingsDto;
  }): TenantPaymentProvidersOverviewDto {
    const enabledSet = new Set(
      input.settings.enabledProviders.map((c) => c.trim().toUpperCase()),
    );
    const preferred = normalizeProviderCode(input.settings.preferredProvider);

    const providers: PaymentProviderEligibilityDto[] = [...this.adapters.values()].map(
      (adapter) => {
        const code = adapter.providerCode.toUpperCase();
        const evalResult = evaluateAdapterEligibility(adapter, {
          countryCode: input.countryCode,
          currencyCode: input.currencyCode,
        });
        const integrationStatus: PaymentProviderIntegrationStatus =
          adapter.integrationStatus ?? 'IMPLEMENTED_ADAPTER';

        return {
          providerCode: code,
          displayName: adapter.displayName ?? code,
          integrationStatus,
          configured: evalResult.configured,
          webhookConfigured: evalResult.webhookConfigured,
          countryEligible: evalResult.countryEligible,
          currencyEligible: evalResult.currencyEligible,
          eligible: evalResult.eligible,
          enabled: enabledSet.has(code),
          preferred: preferred === code,
          ineligibilityReasons: evalResult.ineligibilityReasons,
          supportedCountries: adapter.supportedCountries ?? '*',
          supportedCurrencies: adapter.supportedCurrencies,
          notes:
            DEFAULT_PROVIDER_NOTES.get(code) ??
            'Registered PaymentProviderAdapter implementation.',
        };
      },
    );

    let resolvedProvider: string | null = null;
    if (input.currencyCode) {
      try {
        const selected = this.selectProvider({
          tenantId: input.tenantId,
          countryCode: input.countryCode,
          currencyCode: input.currencyCode,
          settings: input.settings,
        });
        resolvedProvider = selected.providerCode.toUpperCase();
      } catch {
        resolvedProvider = null;
      }
    }

    return {
      tenantId: input.tenantId,
      countryCode: input.countryCode,
      currencyCode: input.currencyCode,
      settings: input.settings,
      providers,
      resolvedProvider,
    };
  }

  /**
   * Deterministically selects a single eligible, configured, implemented provider
   * for an order without ever converting currencies or falling back across disabled choices.
   */
  selectProvider(input: ProviderSelectionInput): PaymentProviderAdapter {
    const orderCurrency = input.currencyCode.trim().toUpperCase();
    const country = input.countryCode ? input.countryCode.trim().toUpperCase() : null;
    const allAdapters = [...this.adapters.values()];

    if (allAdapters.length === 0) {
      throw new AppError(
        503,
        'PAYMENT_PROVIDER_NOT_CONFIGURED',
        'No payment providers are registered in this environment.',
      );
    }

    const enabledSet = new Set(
      input.settings.enabledProviders.map((c) => c.trim().toUpperCase()),
    );
    const preferredCode = normalizeProviderCode(input.settings.preferredProvider);
    const requestedCode = normalizeProviderCode(input.requestedProvider);

    const validateCandidate = (
      adapter: PaymentProviderAdapter,
      source: 'REQUESTED' | 'PREFERRED' | 'AUTO',
    ): void => {
      const evalResult = evaluateAdapterEligibility(adapter, {
        countryCode: country,
        currencyCode: orderCurrency,
      });

      if (!evalResult.configured) {
        if (adapter.providerCode.toUpperCase() === 'CASHFREE') {
          throw new AppError(
            503,
            'CASHFREE_NOT_CONFIGURED',
            'Online payment gateway credentials are not configured in this environment.',
          );
        }
        throw new AppError(
          503,
          'PAYMENT_PROVIDER_NOT_CONFIGURED',
          `${adapter.displayName ?? adapter.providerCode} credentials are not configured in this environment.`,
          { provider: adapter.providerCode.toUpperCase(), source },
        );
      }

      if (!evalResult.currencyEligible) {
        throw new AppError(
          409,
          'PAYMENT_CURRENCY_UNSUPPORTED',
          `${adapter.displayName ?? adapter.providerCode} is not configured to accept ${orderCurrency} payments for this merchant account.`,
          {
            provider: adapter.providerCode.toUpperCase(),
            currencyCode: orderCurrency,
            supportedCurrencies: adapter.supportedCurrencies,
          },
        );
      }

      if (!evalResult.countryEligible) {
        throw new AppError(
          409,
          'PAYMENT_PROVIDER_NOT_ELIGIBLE',
          `${adapter.displayName ?? adapter.providerCode} is not eligible for restaurant country ${country ?? 'UNSET'}.`,
          {
            provider: adapter.providerCode.toUpperCase(),
            countryCode: country,
            supportedCountries: adapter.supportedCountries ?? '*',
          },
        );
      }

      if ((adapter.integrationStatus ?? 'IMPLEMENTED_ADAPTER') === 'FOUNDATION_STUB') {
        throw new AppError(
          501,
          'PAYMENT_PROVIDER_NOT_IMPLEMENTED',
          `${adapter.displayName ?? adapter.providerCode} is registered as a foundation stub only and cannot process payments yet.`,
          { provider: adapter.providerCode.toUpperCase() },
        );
      }
    };

    // 1. Explicit provider requested by customer checkout
    if (requestedCode) {
      const requested = this.adapters.get(requestedCode);
      if (!requested) {
        throw new AppError(
          400,
          'UNKNOWN_PAYMENT_PROVIDER',
          `Payment provider "${requestedCode}" is not recognized.`,
        );
      }
      if (enabledSet.size > 0 && !enabledSet.has(requestedCode)) {
        throw new AppError(
          409,
          'PAYMENT_PROVIDER_NOT_ELIGIBLE',
          `${requested.displayName ?? requestedCode} is not enabled for this restaurant.`,
          { provider: requestedCode },
        );
      }
      validateCandidate(requested, 'REQUESTED');
      return requested;
    }

    // 2. Restaurant's preferred provider
    if (preferredCode) {
      const preferred = this.adapters.get(preferredCode);
      if (!preferred) {
        throw new AppError(
          409,
          'PAYMENT_PROVIDER_NOT_ELIGIBLE',
          `Configured preferred provider "${preferredCode}" is not available.`,
        );
      }
      if (enabledSet.size > 0 && !enabledSet.has(preferredCode)) {
        throw new AppError(
          409,
          'PAYMENT_PROVIDER_NOT_ELIGIBLE',
          `${preferred.displayName ?? preferredCode} is not enabled for this restaurant.`,
          { provider: preferredCode },
        );
      }
      validateCandidate(preferred, 'PREFERRED');
      return preferred;
    }

    // 3. Auto-select from tenant's enabled list (if set) or all registered adapters.
    const candidatePool =
      enabledSet.size > 0
        ? allAdapters.filter((a) => enabledSet.has(a.providerCode.toUpperCase()))
        : allAdapters;

    if (candidatePool.length === 0) {
      throw new AppError(
        409,
        'PAYMENT_PROVIDER_NOT_ELIGIBLE',
        'No enabled payment provider is configured for this restaurant.',
      );
    }

    // First pass: pick first ready, eligible, configured, implemented provider.
    for (const adapter of candidatePool) {
      const ev = evaluateAdapterEligibility(adapter, {
        countryCode: country,
        currencyCode: orderCurrency,
      });
      if (
        ev.configured &&
        ev.eligible &&
        (adapter.integrationStatus ?? 'IMPLEMENTED_ADAPTER') === 'IMPLEMENTED_ADAPTER'
      ) {
        return adapter;
      }
    }

    // Backward-compatible single-adapter error reporting (preserves Phase 5 exact error codes).
    if (candidatePool.length === 1) {
      validateCandidate(candidatePool[0], 'AUTO');
    }

    // If any eligible implemented adapter exists but lacks credentials, report 503.
    const implementedUnconfigured = candidatePool.find((a) => {
      const ev = evaluateAdapterEligibility(a, {
        countryCode: country,
        currencyCode: orderCurrency,
      });
      return (
        (a.integrationStatus ?? 'IMPLEMENTED_ADAPTER') === 'IMPLEMENTED_ADAPTER' &&
        ev.eligible &&
        !ev.configured
      );
    });
    if (implementedUnconfigured) {
      validateCandidate(implementedUnconfigured, 'AUTO');
    }

    // If a country-eligible configured adapter exists but is currency-incompatible, report 409 currency error.
    const configuredCurrencyMismatch = candidatePool.find((a) => {
      const ev = evaluateAdapterEligibility(a, {
        countryCode: country,
        currencyCode: orderCurrency,
      });
      return (
        (a.integrationStatus ?? 'IMPLEMENTED_ADAPTER') === 'IMPLEMENTED_ADAPTER' &&
        ev.configured &&
        ev.countryEligible &&
        !ev.currencyEligible
      );
    });
    if (configuredCurrencyMismatch) {
      validateCandidate(configuredCurrencyMismatch, 'AUTO');
    }

    // Otherwise report cleanly that no eligible payment provider is available for this country/currency.
    throw new AppError(
      409,
      'PAYMENT_PROVIDER_NOT_ELIGIBLE',
      `No eligible prepaid payment provider is configured for ${country ?? 'this region'} / ${orderCurrency}.`,
      { countryCode: country, currencyCode: orderCurrency },
    );
  }
}
