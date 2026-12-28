import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';
import { AppError } from '../../server/middleware/errorHandler.ts';
import {
  AdyenPaymentAdapter,
  assertAdyenAmountMinorUnits,
  mapAdyenEventToPaymentState,
  mapAdyenSessionStatusToPaymentState,
  resolveAdyenBaseUrl,
  verifyAdyenNotificationHmac,
} from '../../server/modules/payments/adyenAdapter.ts';

function escapeField(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/:/g, '\\:');
}

function signAdyenItem(item: Record<string, unknown>, hmacKeyHex: string): string {
  const amount =
    item.amount && typeof item.amount === 'object'
      ? (item.amount as Record<string, unknown>)
      : {};
  const signingString = [
    item.pspReference ?? '',
    item.originalReference ?? '',
    item.merchantAccountCode ?? '',
    item.merchantReference ?? '',
    amount.value ?? '',
    amount.currency ?? '',
    item.eventCode ?? '',
    item.success ?? '',
  ]
    .map((v) => escapeField(String(v)))
    .join(':');
  return crypto
    .createHmac('sha256', Buffer.from(hmacKeyHex, 'hex'))
    .update(signingString, 'utf8')
    .digest('base64');
}

describe('BEGFLOW 2.0 — Step 5D Adyen Payment Adapter (Unit Tests, Mocked Fetch Only)', () => {
  const fakeApiKey = 'fake_adyen_api_key_unit_only';
  const fakeMerchant = 'BegflowTestECOM';
  const fakeHmacHex = '0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF';

  it('resolves official Adyen TEST/LIVE base URLs and fails closed in PRODUCTION without live prefix', () => {
    assert.equal(
      resolveAdyenBaseUrl({ env: 'SANDBOX', apiVersion: 'v71' }),
      'https://checkout-test.adyen.com/v71',
    );
    assert.equal(
      resolveAdyenBaseUrl({
        env: 'PRODUCTION',
        liveEndpointUrlPrefix: '1797a841fbb37ca7-AdyenDemo',
        apiVersion: 'v71',
      }),
      'https://1797a841fbb37ca7-AdyenDemo-checkout-live.adyenpayments.com/checkout/v71',
    );
    assert.throws(
      () => resolveAdyenBaseUrl({ env: 'PRODUCTION', liveEndpointUrlPrefix: '' }),
      (err: unknown) =>
        err instanceof AppError &&
        err.statusCode === 503 &&
        err.code === 'PAYMENT_PROVIDER_NOT_CONFIGURED',
    );
    assert.throws(
      () => resolveAdyenBaseUrl({ env: 'PRODUCTION', liveEndpointUrlPrefix: 'bad/prefix?x=1' }),
      (err: unknown) =>
        err instanceof AppError &&
        err.statusCode === 503 &&
        err.code === 'PAYMENT_PROVIDER_NOT_CONFIGURED',
    );
  });

  it('validates ISO 4217 minor units for 0-, 2-, and 3-decimal currencies without silent conversion', () => {
    assert.equal(assertAdyenAmountMinorUnits(1200, 'JPY'), 1200);
    assert.equal(assertAdyenAmountMinorUnits(1250, 'EUR'), 1250);
    assert.equal(assertAdyenAmountMinorUnits(2505, 'KWD'), 2505);
    assert.throws(
      () => assertAdyenAmountMinorUnits(0, 'EUR'),
      (err: unknown) => err instanceof AppError && err.statusCode === 400,
    );
    assert.throws(
      () => assertAdyenAmountMinorUnits(-500, 'USD'),
      (err: unknown) => err instanceof AppError && err.statusCode === 400,
    );
    assert.throws(
      () => assertAdyenAmountMinorUnits(12.5, 'EUR'),
      (err: unknown) => err instanceof AppError && err.statusCode === 400,
    );
  });

  it('builds official POST /sessions request with X-API-Key, Idempotency-Key, hosted mode, and metadata', async () => {
    let capturedUrl = '';
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};

    const adapter = new AdyenPaymentAdapter({
      env: 'SANDBOX',
      apiKey: fakeApiKey,
      merchantAccount: fakeMerchant,
      hmacKey: fakeHmacHex,
      returnUrlBase: 'https://begflow-test.example.invalid/',
      supportedCountries: ['NL', 'DE', 'JP', 'KW'],
      supportedCurrencies: ['EUR', 'JPY', 'KWD'],
      fetchImpl: async (url, init) => {
        capturedUrl = String(url);
        capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
        capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            id: 'CS1234567890ABCD',
            url: 'https://test.adyen.link/PL12345',
            expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });

    const out = await adapter.createPrepaidCheckout({
      tenantId: 't_nl_1',
      orderId: 'o_nl_1',
      orderNumber: 'ORD-NL-001',
      amountMinor: 1850,
      currencyCode: 'EUR',
      countryCode: 'NL',
      providerOrderId: 'bf_ad_ORDNL001_a1',
    });

    assert.equal(capturedUrl, 'https://checkout-test.adyen.com/v71/sessions');
    assert.equal(capturedHeaders['X-API-Key'], fakeApiKey);
    assert.equal(capturedHeaders['Idempotency-Key'], 'bf_ad_ORDNL001_a1');
    assert.equal(capturedBody.merchantAccount, fakeMerchant);
    assert.equal(capturedBody.reference, 'bf_ad_ORDNL001_a1');
    assert.equal(capturedBody.mode, 'hosted');
    assert.equal(capturedBody.countryCode, 'NL');
    assert.deepEqual(capturedBody.amount, { currency: 'EUR', value: 1850 });
    assert.equal(
      capturedBody.returnUrl,
      'https://begflow-test.example.invalid/payment-return?provider=adyen&reference=bf_ad_ORDNL001_a1',
    );
    assert.equal(out.providerOrderId, 'bf_ad_ORDNL001_a1');
    assert.equal(out.checkoutSessionId, 'CS1234567890ABCD');
    assert.equal(out.redirectUrl, 'https://test.adyen.link/PL12345');
  });

  it('rejects missing credentials, missing returnUrl, unsupported currencies, and retries once on 5xx / times out', async () => {
    const unconfigured = new AdyenPaymentAdapter({
      env: 'SANDBOX',
      apiKey: '',
      merchantAccount: '',
      hmacKey: '',
      supportedCountries: ['DE'],
      supportedCurrencies: ['EUR'],
    });
    await assert.rejects(
      () =>
        unconfigured.createPrepaidCheckout({
          tenantId: 't',
          orderId: 'o',
          orderNumber: 'ORD-1',
          amountMinor: 1000,
          currencyCode: 'EUR',
        }),
      (err: unknown) =>
        err instanceof AppError &&
        err.statusCode === 503 &&
        err.code === 'PAYMENT_PROVIDER_NOT_CONFIGURED',
    );

    const noReturn = new AdyenPaymentAdapter({
      env: 'SANDBOX',
      apiKey: fakeApiKey,
      merchantAccount: fakeMerchant,
      hmacKey: fakeHmacHex,
      supportedCountries: ['DE'],
      supportedCurrencies: ['EUR', 'BRL'],
    });
    await assert.rejects(
      () =>
        noReturn.createPrepaidCheckout({
          tenantId: 't',
          orderId: 'o',
          orderNumber: 'ORD-1',
          amountMinor: 1000,
          currencyCode: 'USD',
        }),
      (err: unknown) =>
        err instanceof AppError &&
        err.statusCode === 409 &&
        err.code === 'PAYMENT_CURRENCY_UNSUPPORTED',
    );
    await assert.rejects(
      () =>
        noReturn.createPrepaidCheckout({
          tenantId: 't',
          orderId: 'o',
          orderNumber: 'ORD-1',
          amountMinor: 1000,
          currencyCode: 'EUR',
        }),
      (err: unknown) =>
        err instanceof AppError &&
        err.statusCode === 503 &&
        err.code === 'PAYMENT_PROVIDER_NOT_CONFIGURED',
    );

    let attempts = 0;
    const retrying = new AdyenPaymentAdapter({
      env: 'SANDBOX',
      apiKey: fakeApiKey,
      merchantAccount: fakeMerchant,
      hmacKey: fakeHmacHex,
      returnUrlBase: 'https://begflow-test.example.invalid',
      supportedCountries: ['DE'],
      supportedCurrencies: ['EUR'],
      fetchImpl: async () => {
        attempts += 1;
        if (attempts === 1) {
          return new Response(JSON.stringify({ message: 'Transient error' }), { status: 503 });
        }
        return new Response(JSON.stringify({ id: 'CS_RETRY_OK' }), { status: 200 });
      },
    });
    const retryOut = await retrying.createPrepaidCheckout({
      tenantId: 't',
      orderId: 'o',
      orderNumber: 'ORD-R',
      amountMinor: 500,
      currencyCode: 'EUR',
    });
    assert.equal(attempts, 2);
    assert.equal(retryOut.checkoutSessionId, 'CS_RETRY_OK');

    const timingOut = new AdyenPaymentAdapter({
      env: 'SANDBOX',
      apiKey: fakeApiKey,
      merchantAccount: fakeMerchant,
      hmacKey: fakeHmacHex,
      timeoutMs: 25,
      returnUrlBase: 'https://begflow-test.example.invalid',
      supportedCountries: ['DE'],
      supportedCurrencies: ['EUR'],
      fetchImpl: async (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const abortErr = new Error('aborted');
            abortErr.name = 'AbortError';
            reject(abortErr);
          });
        }),
    });
    await assert.rejects(
      () =>
        timingOut.createPrepaidCheckout({
          tenantId: 't',
          orderId: 'o',
          orderNumber: 'ORD-T',
          amountMinor: 500,
          currencyCode: 'EUR',
        }),
      (err: unknown) =>
        err instanceof AppError &&
        err.statusCode === 504 &&
        err.code === 'PAYMENT_PROVIDER_TIMEOUT',
    );
  });

  it('verifyOrderStatusServerSide fails closed without sessionResult and verifies exact amount/currency/reference with sessionResult', async () => {
    let calls = 0;
    let mockPayload: Record<string, unknown> = {};

    const adapter = new AdyenPaymentAdapter({
      env: 'SANDBOX',
      apiKey: fakeApiKey,
      merchantAccount: fakeMerchant,
      hmacKey: fakeHmacHex,
      supportedCountries: ['DE'],
      supportedCurrencies: ['EUR'],
      fetchImpl: async () => {
        calls += 1;
        return new Response(JSON.stringify(mockPayload), { status: 200 });
      },
    });

    // Without sessionResult: fails closed with zero outbound calls.
    const noToken = await adapter.verifyOrderStatusServerSide({
      providerOrderId: 'bf_ad_ref_1',
      expectedAmountMinor: 1500,
      expectedCurrencyCode: 'EUR',
      checkoutSessionId: 'CS_1',
    });
    assert.equal(calls, 0);
    assert.equal(noToken.status, 'PENDING');
    assert.equal(noToken.failureReason, 'ADYEN_WEBHOOK_CONFIRMATION_REQUIRED');

    // Completed with exact match -> PAID
    mockPayload = {
      status: 'completed',
      reference: 'bf_ad_ref_1',
      amount: { currency: 'EUR', value: 1500 },
      payments: [
        {
          pspReference: 'PSP_PAID_1',
          paymentMethod: { type: 'scheme' },
        },
      ],
    };
    const paid = await adapter.verifyOrderStatusServerSide({
      providerOrderId: 'bf_ad_ref_1',
      expectedAmountMinor: 1500,
      expectedCurrencyCode: 'EUR',
      checkoutSessionId: 'CS_1',
      sessionResult: 'sess_res_tok',
    });
    assert.equal(paid.status, 'PAID');
    assert.equal(paid.providerPaymentId, 'PSP_PAID_1');
    assert.equal(paid.paymentMethodSummary, 'SCHEME');

    // Amount mismatch -> PENDING (never PAID)
    mockPayload = {
      status: 'completed',
      reference: 'bf_ad_ref_1',
      amount: { currency: 'EUR', value: 1400 },
    };
    const amtMismatch = await adapter.verifyOrderStatusServerSide({
      providerOrderId: 'bf_ad_ref_1',
      expectedAmountMinor: 1500,
      expectedCurrencyCode: 'EUR',
      checkoutSessionId: 'CS_1',
      sessionResult: 'sess_res_tok',
    });
    assert.equal(amtMismatch.status, 'PENDING');
    assert.equal(amtMismatch.failureReason, 'AMOUNT_OR_CURRENCY_MISMATCH');

    // Reference mismatch -> PENDING (never PAID)
    mockPayload = {
      status: 'completed',
      reference: 'bf_ad_other_order',
      amount: { currency: 'EUR', value: 1500 },
    };
    const refMismatch = await adapter.verifyOrderStatusServerSide({
      providerOrderId: 'bf_ad_ref_1',
      expectedAmountMinor: 1500,
      expectedCurrencyCode: 'EUR',
      checkoutSessionId: 'CS_1',
      sessionResult: 'sess_res_tok',
    });
    assert.equal(refMismatch.status, 'PENDING');
    assert.equal(refMismatch.failureReason, 'MERCHANT_REFERENCE_MISMATCH');

    assert.equal(mapAdyenSessionStatusToPaymentState('refused'), 'FAILED');
    assert.equal(mapAdyenSessionStatusToPaymentState('expired'), 'EXPIRED');
    assert.equal(mapAdyenSessionStatusToPaymentState('paymentPending'), 'PENDING');
    assert.equal(mapAdyenSessionStatusToPaymentState('mystery'), 'PENDING');
  });

  it('verifies canonical escaped HMAC, merchantAccountCode, live parity, eventDate replay, and event mappings', () => {
    const nowIso = new Date().toISOString();
    const item: Record<string, unknown> = {
      pspReference: 'PSP:ESC\\1',
      originalReference: '',
      merchantAccountCode: fakeMerchant,
      merchantReference: 'bf_ad_order:1',
      amount: { value: 2505, currency: 'KWD' },
      eventCode: 'AUTHORISATION',
      eventDate: nowIso,
      success: 'true',
      additionalData: {},
    };
    item.additionalData = { hmacSignature: signAdyenItem(item, fakeHmacHex) };

    assert.equal(
      verifyAdyenNotificationHmac({ item, hmacKeyHex: fakeHmacHex, expectedMerchantAccount: fakeMerchant }).valid,
      true,
    );
    assert.equal(
      verifyAdyenNotificationHmac({ item, hmacKeyHex: 'ZZZZ' }).reason,
      'not_configured',
    );
    assert.equal(
      verifyAdyenNotificationHmac({
        item,
        hmacKeyHex: fakeHmacHex,
        expectedMerchantAccount: 'OtherMerchant',
      }).reason,
      'invalid_signature',
    );

    const staleItem = { ...item, eventDate: new Date(Date.now() - 10 * 60 * 1000).toISOString() };
    assert.equal(
      verifyAdyenNotificationHmac({ item: staleItem, hmacKeyHex: fakeHmacHex }).reason,
      'stale_timestamp',
    );

    const adapter = new AdyenPaymentAdapter({
      env: 'SANDBOX',
      apiKey: fakeApiKey,
      merchantAccount: fakeMerchant,
      hmacKey: fakeHmacHex,
      supportedCountries: ['DE'],
      supportedCurrencies: ['EUR'],
    });
    const wrongLiveBody = JSON.stringify({
      live: 'true',
      notificationItems: [{ NotificationRequestItem: item }],
    });
    assert.equal(
      adapter.verifyWebhook({ rawBody: wrongLiveBody, headers: {} }).reason,
      'invalid_signature',
    );

    // Event code mappings
    assert.equal(mapAdyenEventToPaymentState('AUTHORISATION', true), 'PAID');
    assert.equal(mapAdyenEventToPaymentState('AUTHORISATION', false), 'FAILED');
    assert.equal(mapAdyenEventToPaymentState('AUTHORISATION_ADJUSTMENT', true), 'PENDING');
    assert.equal(mapAdyenEventToPaymentState('CANCELLATION', true), 'FAILED');
    assert.equal(mapAdyenEventToPaymentState('CANCELLATION', false), 'PENDING');
    assert.equal(mapAdyenEventToPaymentState('REFUND', true), 'REFUNDED');
    assert.equal(mapAdyenEventToPaymentState('REFUND', false), 'REFUND_PENDING');
    assert.equal(mapAdyenEventToPaymentState('CANCEL_OR_REFUND', true, 'refund'), 'REFUNDED');
    assert.equal(mapAdyenEventToPaymentState('CANCEL_OR_REFUND', true, 'cancel'), 'FAILED');
    assert.equal(mapAdyenEventToPaymentState('OFFER_CLOSED', true), 'EXPIRED');
    assert.equal(mapAdyenEventToPaymentState('CHARGEBACK', true), 'PENDING');

    // parseWebhookEvent preserves originalReference on modifications while keeping eventId unique
    const refundItem = {
      pspReference: 'PSP_REFUND_9',
      originalReference: 'PSP_ORIG_1',
      merchantAccountCode: fakeMerchant,
      merchantReference: 'bf_ad_ref_9',
      amount: { value: 1250, currency: 'EUR' },
      eventCode: 'REFUND',
      success: 'true',
    };
    const parsedRefund = adapter.parseWebhookEvent({
      rawBody: '{}',
      decodedJson: { notificationItems: [{ NotificationRequestItem: refundItem }] },
      headers: {},
      payloadSha256: 'abcdef1234567890fedcba',
    });
    assert.ok(parsedRefund);
    assert.equal(parsedRefund.providerOrderId, 'bf_ad_ref_9');
    assert.equal(parsedRefund.providerPaymentId, 'PSP_ORIG_1');
    assert.equal(parsedRefund.eventId, 'REFUND:PSP_REFUND_9:abcdef1234567890');
    assert.equal(parsedRefund.incomingPaymentStatus, 'REFUNDED');
  });
});
