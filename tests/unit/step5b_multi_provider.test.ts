import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { AppError } from '../../server/middleware/errorHandler.ts';
import { CashfreePaymentAdapter } from '../../server/modules/payments/cashfreeAdapter.ts';
import {
  StripePaymentAdapter,
  mapStripeStatusToPaymentState,
  verifyStripeWebhookSignature,
} from '../../server/modules/payments/stripeAdapter.ts';
import {
  AdyenPaymentAdapter,
  mapAdyenEventToPaymentState,
  verifyAdyenNotificationHmac,
} from '../../server/modules/payments/adyenAdapter.ts';
import {
  PayPalPaymentAdapter,
  mapPayPalStatusToPaymentState,
} from '../../server/modules/payments/paypalAdapter.ts';
import {
  PaymentProviderRegistry,
  evaluateAdapterEligibility,
} from '../../server/modules/payments/providerRegistry.ts';
import type { OrderPaymentState, PaymentProviderAdapter } from '../../shared/types/contracts.ts';

function makeMockAdapter(opts: {
  providerCode: string;
  supportedCountries: readonly string[] | '*';
  supportedCurrencies: readonly string[] | '*';
  configured?: boolean;
  integrationStatus?: 'IMPLEMENTED_ADAPTER' | 'FOUNDATION_STUB';
}): PaymentProviderAdapter {
  return {
    providerCode: opts.providerCode,
    displayName: `Mock ${opts.providerCode}`,
    integrationStatus: opts.integrationStatus ?? 'IMPLEMENTED_ADAPTER',
    supportedCountries: opts.supportedCountries,
    supportedCurrencies: opts.supportedCurrencies,
    isConfigured: () => opts.configured ?? true,
    async createPrepaidCheckout(input) {
      return {
        providerOrderId: input.providerOrderId ?? `${opts.providerCode}_mock_1`,
        checkoutSessionId: `sess_${opts.providerCode}_1`,
      };
    },
    async verifyOrderStatusServerSide(input) {
      return {
        status: 'PENDING' as OrderPaymentState,
        amountMinorVerified: input.expectedAmountMinor,
        currencyCodeVerified: input.expectedCurrencyCode,
        verifiedAt: new Date().toISOString(),
      };
    },
  };
}

describe('BEGFLOW 2.0 — Step 5B Global Multi-Provider Payment Foundation (Unit Tests)', () => {
  it('registry uses safe Map lookups and blocks invalid / prototype-pollution provider codes', () => {
    const reg = new PaymentProviderRegistry([
      makeMockAdapter({
        providerCode: 'CASHFREE',
        supportedCountries: ['IN'],
        supportedCurrencies: ['INR'],
      }),
    ]);

    assert.equal(reg.has('cashfree'), true);
    assert.equal(reg.get('__proto__'), undefined);
    assert.equal(reg.get('constructor'), undefined);
    assert.equal(reg.get('toString'), undefined);
    assert.equal(reg.get('BAD CODE!'), undefined);
    assert.throws(() =>
      reg.register(
        makeMockAdapter({
          providerCode: 'invalid space',
          supportedCountries: '*',
          supportedCurrencies: '*',
        }),
      ),
    );
  });

  it('evaluates country and currency eligibility accurately without silent conversion', () => {
    const cashfree = new CashfreePaymentAdapter({
      env: 'SANDBOX',
      clientId: 'test_id_not_real',
      clientSecret: 'test_secret_not_real',
      apiVersion: '2025-01-01',
      supportedCountries: ['IN'],
      supportedCurrencies: ['INR'],
      timeoutMs: 5000,
      returnUrlBase: null,
    });

    const inInr = evaluateAdapterEligibility(cashfree, { countryCode: 'IN', currencyCode: 'INR' });
    assert.equal(inInr.eligible, true);
    assert.equal(inInr.countryEligible, true);
    assert.equal(inInr.currencyEligible, true);
    assert.equal(inInr.configured, true);

    const usUsd = evaluateAdapterEligibility(cashfree, { countryCode: 'US', currencyCode: 'USD' });
    assert.equal(usUsd.eligible, false);
    assert.equal(usUsd.countryEligible, false);
    assert.equal(usUsd.currencyEligible, false);
    assert.ok(usUsd.ineligibilityReasons.includes('COUNTRY_NOT_SUPPORTED:US'));
    assert.ok(usUsd.ineligibilityReasons.includes('CURRENCY_NOT_SUPPORTED:USD'));

    const jpJpy = evaluateAdapterEligibility(cashfree, { countryCode: 'JP', currencyCode: 'JPY' });
    assert.equal(jpJpy.eligible, false);

    const kwKwd = evaluateAdapterEligibility(cashfree, { countryCode: 'KW', currencyCode: 'KWD' });
    assert.equal(kwKwd.eligible, false);
  });

  it('selects provider deterministically by tenant preference, eligibility, and currency', () => {
    const cashfree = makeMockAdapter({
      providerCode: 'CASHFREE',
      supportedCountries: ['IN'],
      supportedCurrencies: ['INR'],
    });
    const stripe = makeMockAdapter({
      providerCode: 'STRIPE',
      supportedCountries: ['US', 'GB', 'DE', 'JP'],
      supportedCurrencies: ['USD', 'GBP', 'EUR', 'JPY'],
    });
    const adyen = makeMockAdapter({
      providerCode: 'ADYEN',
      supportedCountries: ['DE', 'NL', 'FR', 'GB'],
      supportedCurrencies: ['EUR', 'GBP'],
    });

    const reg = new PaymentProviderRegistry([cashfree, stripe, adyen]);

    const inPick = reg.selectProvider({
      tenantId: 't_in',
      countryCode: 'IN',
      currencyCode: 'INR',
      settings: { tenantId: 't_in', preferredProvider: null, enabledProviders: [], updatedAt: null },
    });
    assert.equal(inPick.providerCode, 'CASHFREE');

    const euPick = reg.selectProvider({
      tenantId: 't_de',
      countryCode: 'DE',
      currencyCode: 'EUR',
      settings: {
        tenantId: 't_de',
        preferredProvider: 'ADYEN',
        enabledProviders: ['STRIPE', 'ADYEN'],
        updatedAt: null,
      },
    });
    assert.equal(euPick.providerCode, 'ADYEN');

    // Explicit request for disabled provider must fail with 409 PAYMENT_PROVIDER_NOT_ELIGIBLE.
    assert.throws(
      () =>
        reg.selectProvider({
          tenantId: 't_de',
          countryCode: 'DE',
          currencyCode: 'EUR',
          settings: {
            tenantId: 't_de',
            preferredProvider: 'ADYEN',
            enabledProviders: ['ADYEN'],
            updatedAt: null,
          },
          requestedProvider: 'STRIPE',
        }),
      (err: unknown) => err instanceof AppError && err.statusCode === 409 && err.code === 'PAYMENT_PROVIDER_NOT_ELIGIBLE',
    );

    // Unsupported currency with no eligible provider fails explicitly (never converts to USD/INR).
    assert.throws(
      () =>
        reg.selectProvider({
          tenantId: 't_kw',
          countryCode: 'KW',
          currencyCode: 'KWD',
          settings: { tenantId: 't_kw', preferredProvider: null, enabledProviders: [], updatedAt: null },
        }),
      (err: unknown) => err instanceof AppError && err.statusCode === 409 && err.code === 'PAYMENT_PROVIDER_NOT_ELIGIBLE',
    );
  });

  it('Stripe, Adyen, and PayPal all report implemented adapters and none leak secrets', async () => {
    const stripe = new StripePaymentAdapter({
      env: 'SANDBOX',
      secretKey: 'unit_test_stripe_fake_key',
      webhookSecret: 'unit_test_stripe_fake_wh',
      supportedCountries: ['US'],
      supportedCurrencies: ['USD'],
    });
    const adyen = new AdyenPaymentAdapter({
      env: 'SANDBOX',
      apiKey: 'adyen_fake_key',
      merchantAccount: 'BegflowTestMerchant',
      hmacKey: '00112233445566778899AABBCCDDEEFF',
      supportedCountries: ['DE'],
      supportedCurrencies: ['EUR'],
    });
    const paypal = new PayPalPaymentAdapter({
      env: 'SANDBOX',
      clientId: 'pp_fake_id',
      clientSecret: 'pp_fake_secret',
      webhookId: 'pp_wh_fake',
      supportedCountries: ['JP'],
      supportedCurrencies: ['JPY'],
    });

    assert.equal(stripe.integrationStatus, 'IMPLEMENTED_ADAPTER');
    assert.equal(adyen.integrationStatus, 'IMPLEMENTED_ADAPTER');
    assert.equal(paypal.integrationStatus, 'IMPLEMENTED_ADAPTER');
    await assert.rejects(
      () =>
        stripe.createPrepaidCheckout({
          tenantId: 't_us',
          orderId: 'o_1',
          orderNumber: 'ORD-1',
          amountMinor: 1500,
          currencyCode: 'USD',
        }),
      (err: unknown) => err instanceof AppError && err.statusCode === 503 && err.code === 'PAYMENT_PROVIDER_NOT_CONFIGURED',
    );
    await assert.rejects(
      () =>
        adyen.createPrepaidCheckout({
          tenantId: 't_de',
          orderId: 'o_2',
          orderNumber: 'ORD-2',
          amountMinor: 1250,
          currencyCode: 'EUR',
        }),
      (err: unknown) => err instanceof AppError && err.statusCode === 503 && err.code === 'PAYMENT_PROVIDER_NOT_CONFIGURED',
    );
    await assert.rejects(
      () =>
        paypal.createPrepaidCheckout({
          tenantId: 't_jp',
          orderId: 'o_3',
          orderNumber: 'ORD-3',
          amountMinor: 1500,
          currencyCode: 'JPY',
        }),
      (err: unknown) => err instanceof AppError && err.statusCode === 503 && err.code === 'PAYMENT_PROVIDER_NOT_CONFIGURED',
    );

    const reg = new PaymentProviderRegistry([stripe, adyen, paypal]);
    const overview = reg.describeForTenant({
      tenantId: 't_us',
      countryCode: 'US',
      currencyCode: 'USD',
      settings: { tenantId: 't_us', preferredProvider: null, enabledProviders: [], updatedAt: null },
    });
    const serialized = JSON.stringify(overview);
    assert.equal(serialized.includes('unit_test_stripe_fake_key'), false);
    assert.equal(serialized.includes('unit_test_stripe_fake_wh'), false);
    assert.equal(serialized.includes('adyen_fake_key'), false);
    assert.equal(serialized.includes('00112233445566778899AABBCCDDEEFF'), false);
    assert.equal(serialized.includes('pp_fake_secret'), false);
    assert.equal(serialized.includes('pp_wh_fake'), false);
    assert.equal(overview.resolvedProvider, 'STRIPE');
    assert.equal(overview.providers.find((p) => p.providerCode === 'STRIPE')?.integrationStatus, 'IMPLEMENTED_ADAPTER');
    assert.equal(overview.providers.find((p) => p.providerCode === 'ADYEN')?.integrationStatus, 'IMPLEMENTED_ADAPTER');
    assert.equal(overview.providers.find((p) => p.providerCode === 'PAYPAL')?.integrationStatus, 'IMPLEMENTED_ADAPTER');
  });

  it('verifies Stripe-Signature HMAC, replay window, and safe status mapping', () => {
    const secret = 'whsec_unit_test_secret_12345';
    const rawBody = '{"id":"evt_1","type":"payment_intent.succeeded"}';
    const tsSec = Math.floor(Date.now() / 1000);
    const sig = crypto.createHmac('sha256', secret).update(`${tsSec}.${rawBody}`, 'utf8').digest('hex');

    assert.equal(
      verifyStripeWebhookSignature({
        rawBody,
        signatureHeader: `t=${tsSec},v1=${sig}`,
        webhookSecret: secret,
      }).valid,
      true,
    );
    assert.equal(
      verifyStripeWebhookSignature({
        rawBody: rawBody + ' ',
        signatureHeader: `t=${tsSec},v1=${sig}`,
        webhookSecret: secret,
      }).reason,
      'invalid_signature',
    );
    assert.equal(
      verifyStripeWebhookSignature({
        rawBody,
        signatureHeader: `t=${tsSec - 600},v1=${sig}`,
        webhookSecret: secret,
      }).reason,
      'stale_timestamp',
    );

    assert.equal(mapStripeStatusToPaymentState('succeeded'), 'PAID');
    assert.equal(mapStripeStatusToPaymentState('payment_failed'), 'FAILED');
    assert.equal(mapStripeStatusToPaymentState('expired'), 'EXPIRED');
    assert.equal(mapStripeStatusToPaymentState('mystery_state'), 'PENDING');
  });

  it('verifies Adyen canonical HMAC notification signature and PayPal fail-closed verifier', () => {
    const hmacKeyHex = '00112233445566778899AABBCCDDEEFF';
    const signingFields = [
      'psp_123',
      '',
      'BegflowTestMerchant',
      'bf_order_1',
      '1250',
      'EUR',
      'AUTHORISATION',
      'true',
    ];
    const hmacSignature = crypto
      .createHmac('sha256', Buffer.from(hmacKeyHex, 'hex'))
      .update(signingFields.join(':'), 'utf8')
      .digest('base64');

    const item = {
      pspReference: 'psp_123',
      originalReference: '',
      merchantAccountCode: 'BegflowTestMerchant',
      merchantReference: 'bf_order_1',
      amount: { value: 1250, currency: 'EUR' },
      eventCode: 'AUTHORISATION',
      success: 'true',
      additionalData: { hmacSignature },
    };

    assert.equal(verifyAdyenNotificationHmac({ item, hmacKeyHex }).valid, true);
    assert.equal(
      verifyAdyenNotificationHmac({
        item: { ...item, amount: { value: 100, currency: 'EUR' } },
        hmacKeyHex,
      }).reason,
      'invalid_signature',
    );
    assert.equal(mapAdyenEventToPaymentState('AUTHORISATION', true), 'PAID');
    assert.equal(mapAdyenEventToPaymentState('AUTHORISATION', false), 'FAILED');
    assert.equal(mapAdyenEventToPaymentState('UNKNOWN_CODE', true), 'PENDING');

    const paypal = new PayPalPaymentAdapter({
      env: 'SANDBOX',
      clientId: 'pp_id',
      clientSecret: 'pp_secret',
      webhookId: 'pp_wh',
      supportedCountries: ['US'],
      supportedCurrencies: ['USD'],
    });
    assert.equal(
      paypal.verifyWebhook({
        headers: {
          'paypal-transmission-id': 'tx1',
          'paypal-transmission-sig': 'sig1',
          'paypal-transmission-time': new Date().toISOString(),
        },
      }).reason,
      'not_implemented',
    );
    assert.equal(mapPayPalStatusToPaymentState('COMPLETED'), 'PAID');
    assert.equal(mapPayPalStatusToPaymentState('DENIED'), 'FAILED');
    assert.equal(mapPayPalStatusToPaymentState('PENDING_REVIEW'), 'PENDING');
  });

  it('migration 0016 is strictly additive, enforces FORCE RLS, and has zero Phase 6 changes', () => {
    const sqlPath = path.resolve('db/migrations/0016_global_payment_provider_foundation.sql');
    const sql = fs.readFileSync(sqlPath, 'utf8');

    assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.tenant_payment_settings/i);
    assert.match(sql, /ALTER TABLE public\.tenant_payment_settings ENABLE ROW LEVEL SECURITY/i);
    assert.match(sql, /ALTER TABLE public\.tenant_payment_settings FORCE ROW LEVEL SECURITY/i);
    assert.match(sql, /REVOKE DELETE, TRUNCATE ON public\.tenant_payment_settings FROM begflow_app/i);
    assert.match(sql, /SECURITY DEFINER/i);
    assert.match(sql, /SET search_path = pg_catalog/i);
    assert.match(sql, /REVOKE ALL ON FUNCTION public\.bf_resolve_payment_tenant_by_provider/i);
    assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.bf_resolve_payment_tenant_by_provider/i);
    const executableSql = sql.replace(/--.*$/gm, '');
    assert.doesNotMatch(executableSql, /\bDROP TABLE\b|\bTRUNCATE\b(?! ON)/i);
    assert.doesNotMatch(executableSql, /kitchen_tickets|print_jobs/i);
  });
});
