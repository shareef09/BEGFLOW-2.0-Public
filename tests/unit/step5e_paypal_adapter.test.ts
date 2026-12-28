import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AppError } from '../../server/middleware/errorHandler.ts';
import {
  PayPalPaymentAdapter,
  formatPayPalAmountValue,
  mapPayPalStatusToPaymentState,
  parsePayPalAmountMinor,
  resolvePayPalBaseUrl,
} from '../../server/modules/payments/paypalAdapter.ts';

describe('BEGFLOW 2.0 — Step 5E PayPal Orders v2 Adapter (Unit Tests, Mocked Fetch Only)', () => {
  const fakeClientId = 'fake_paypal_client_id_unit';
  const fakeClientSecret = 'fake_paypal_client_secret_unit';
  const fakeWebhookId = 'WH-FAKE-UNIT-123';
  const fakeMerchantId = 'MERCHANT5E123';

  it('resolves official PayPal API base URLs and formats/parses 0-, 2-, and 3-decimal currencies accurately', () => {
    assert.equal(resolvePayPalBaseUrl('SANDBOX'), 'https://api-m.sandbox.paypal.com');
    assert.equal(resolvePayPalBaseUrl('PRODUCTION'), 'https://api-m.paypal.com');

    assert.equal(formatPayPalAmountValue(1400, 'JPY'), '1400');
    assert.equal(formatPayPalAmountValue(1250, 'USD'), '12.50');
    assert.equal(formatPayPalAmountValue(2505, 'KWD'), '2.505');
    // TWD zero-decimal override: whole units only (15000 minor = 150 TWD)
    assert.equal(formatPayPalAmountValue(15000, 'TWD'), '150');
    assert.throws(
      () => formatPayPalAmountValue(15050, 'TWD'),
      (err: unknown) =>
        err instanceof AppError &&
        err.statusCode === 409 &&
        err.code === 'PAYMENT_AMOUNT_PRECISION_UNSUPPORTED',
    );
    assert.throws(
      () => formatPayPalAmountValue(0, 'USD'),
      (err: unknown) => err instanceof AppError && err.statusCode === 400,
    );
    assert.throws(
      () => formatPayPalAmountValue(12.5, 'USD'),
      (err: unknown) => err instanceof AppError && err.statusCode === 400,
    );

    assert.equal(parsePayPalAmountMinor('1400', 'JPY'), 1400);
    assert.equal(parsePayPalAmountMinor('12.50', 'USD'), 1250);
    assert.equal(parsePayPalAmountMinor('2.505', 'KWD'), 2505);
    assert.equal(parsePayPalAmountMinor('150', 'TWD'), 15000);
    assert.equal(parsePayPalAmountMinor('150.50', 'TWD'), -1);
  });

  it('caches OAuth2 token and sends official POST /v2/checkout/orders with PayPal-Request-Id and experience_context', async () => {
    let tokenCalls = 0;
    let capturedOrderUrl = '';
    let capturedAuth = '';
    let capturedReqId = '';
    let capturedBody: Record<string, unknown> = {};

    const adapter = new PayPalPaymentAdapter({
      env: 'SANDBOX',
      clientId: fakeClientId,
      clientSecret: fakeClientSecret,
      webhookId: fakeWebhookId,
      merchantId: fakeMerchantId,
      returnUrlBase: 'https://begflow-test.example.invalid/',
      supportedCountries: ['US', 'JP', 'KW'],
      supportedCurrencies: ['USD', 'JPY', 'KWD'],
      fetchImpl: async (url, init) => {
        const urlStr = String(url);
        if (urlStr.endsWith('/v1/oauth2/token')) {
          tokenCalls += 1;
          return new Response(JSON.stringify({ access_token: 'tok_mock_5e', expires_in: 3600 }), {
            status: 200,
          });
        }
        capturedOrderUrl = urlStr;
        const h = (init?.headers ?? {}) as Record<string, string>;
        capturedAuth = h.Authorization;
        capturedReqId = h['PayPal-Request-Id'];
        capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            id: '5O190127TN364715T',
            status: 'PAYER_ACTION_REQUIRED',
            links: [
              { rel: 'self', href: 'https://api-m.sandbox.paypal.com/v2/checkout/orders/5O190127TN364715T' },
              { rel: 'payer-action', href: 'https://www.sandbox.paypal.com/checkoutnow?token=5O190127TN364715T' },
            ],
          }),
          { status: 201 },
        );
      },
    });

    const out1 = await adapter.createPrepaidCheckout({
      tenantId: 't_1',
      orderId: 'o_1',
      orderNumber: 'ORD-5E-1',
      amountMinor: 1995,
      currencyCode: 'USD',
      providerOrderId: 'bf_pp_1',
    });
    const out2 = await adapter.createPrepaidCheckout({
      tenantId: 't_1',
      orderId: 'o_2',
      orderNumber: 'ORD-5E-2',
      amountMinor: 1400,
      currencyCode: 'JPY',
      providerOrderId: 'bf_pp_2',
    });

    assert.equal(tokenCalls, 1);
    assert.equal(capturedOrderUrl, 'https://api-m.sandbox.paypal.com/v2/checkout/orders');
    assert.equal(capturedAuth, 'Bearer tok_mock_5e');
    assert.equal(capturedReqId, 'bf_pp_2');
    assert.equal(capturedBody.intent, 'CAPTURE');
    const units = capturedBody.purchase_units as Array<Record<string, unknown>>;
    assert.deepEqual(units[0].amount, { currency_code: 'JPY', value: '1400' });
    assert.deepEqual(units[0].payee, { merchant_id: fakeMerchantId });
    assert.equal(out1.providerOrderId, '5O190127TN364715T');
    assert.equal(
      out1.redirectUrl,
      'https://www.sandbox.paypal.com/checkoutnow?token=5O190127TN364715T',
    );
    assert.equal(out2.checkoutSessionId, '5O190127TN364715T');
  });

  it('rejects missing credentials, missing returnUrl, unsupported currencies, and retries 5xx / times out', async () => {
    const unconfigured = new PayPalPaymentAdapter({
      env: 'SANDBOX',
      clientId: '',
      clientSecret: '',
      webhookId: '',
      supportedCountries: ['US'],
      supportedCurrencies: ['USD'],
    });
    await assert.rejects(
      () =>
        unconfigured.createPrepaidCheckout({
          tenantId: 't',
          orderId: 'o',
          orderNumber: 'ORD',
          amountMinor: 1000,
          currencyCode: 'USD',
        }),
      (err: unknown) =>
        err instanceof AppError &&
        err.statusCode === 503 &&
        err.code === 'PAYMENT_PROVIDER_NOT_CONFIGURED',
    );

    const noReturn = new PayPalPaymentAdapter({
      env: 'SANDBOX',
      clientId: fakeClientId,
      clientSecret: fakeClientSecret,
      webhookId: fakeWebhookId,
      supportedCountries: ['US'],
      supportedCurrencies: ['USD'],
    });
    await assert.rejects(
      () =>
        noReturn.createPrepaidCheckout({
          tenantId: 't',
          orderId: 'o',
          orderNumber: 'ORD',
          amountMinor: 1000,
          currencyCode: 'EUR',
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
          orderNumber: 'ORD',
          amountMinor: 1000,
          currencyCode: 'USD',
        }),
      (err: unknown) =>
        err instanceof AppError &&
        err.statusCode === 503 &&
        err.code === 'PAYMENT_PROVIDER_NOT_CONFIGURED',
    );

    let attempts = 0;
    const retrying = new PayPalPaymentAdapter({
      env: 'SANDBOX',
      clientId: fakeClientId,
      clientSecret: fakeClientSecret,
      webhookId: fakeWebhookId,
      returnUrlBase: 'https://begflow-test.example.invalid',
      supportedCountries: ['US'],
      supportedCurrencies: ['USD'],
      fetchImpl: async (url) => {
        if (String(url).endsWith('/v1/oauth2/token')) {
          return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
        }
        attempts += 1;
        if (attempts === 1) return new Response(JSON.stringify({ message: 'busy' }), { status: 503 });
        return new Response(JSON.stringify({ id: 'PP_RETRY_1', links: [] }), { status: 201 });
      },
    });
    const retryOut = await retrying.createPrepaidCheckout({
      tenantId: 't',
      orderId: 'o',
      orderNumber: 'ORD-R',
      amountMinor: 500,
      currencyCode: 'USD',
    });
    assert.equal(attempts, 2);
    assert.equal(retryOut.providerOrderId, 'PP_RETRY_1');

    const timingOut = new PayPalPaymentAdapter({
      env: 'SANDBOX',
      clientId: fakeClientId,
      clientSecret: fakeClientSecret,
      webhookId: fakeWebhookId,
      timeoutMs: 25,
      returnUrlBase: 'https://begflow-test.example.invalid',
      supportedCountries: ['US'],
      supportedCurrencies: ['USD'],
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
          currencyCode: 'USD',
        }),
      (err: unknown) =>
        err instanceof AppError &&
        err.statusCode === 504 &&
        err.code === 'PAYMENT_PROVIDER_TIMEOUT',
    );
  });

  it('verifies GET order (APPROVED stays PENDING) and captures with strict amount/currency/merchant checks', async () => {
    let mockResponse: Record<string, unknown> = {};
    const adapter = new PayPalPaymentAdapter({
      env: 'SANDBOX',
      clientId: fakeClientId,
      clientSecret: fakeClientSecret,
      webhookId: fakeWebhookId,
      merchantId: fakeMerchantId,
      supportedCountries: ['US'],
      supportedCurrencies: ['USD'],
      fetchImpl: async (url) => {
        if (String(url).endsWith('/v1/oauth2/token')) {
          return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
        }
        return new Response(JSON.stringify(mockResponse), { status: 200 });
      },
    });

    // APPROVED is NOT PAID
    mockResponse = {
      id: 'PP_ORD_1',
      status: 'APPROVED',
      purchase_units: [
        { payee: { merchant_id: fakeMerchantId }, amount: { currency_code: 'USD', value: '12.50' } },
      ],
    };
    const approved = await adapter.verifyOrderStatusServerSide({
      providerOrderId: 'PP_ORD_1',
      expectedAmountMinor: 1250,
      expectedCurrencyCode: 'USD',
    });
    assert.equal(approved.status, 'PENDING');
    assert.equal(approved.failureReason, 'PAYPAL_CAPTURE_REQUIRED');

    // Capture COMPLETED exact match -> PAID
    mockResponse = {
      id: 'PP_ORD_1',
      status: 'COMPLETED',
      purchase_units: [
        {
          payee: { merchant_id: fakeMerchantId },
          payments: {
            captures: [
              { id: 'CAP_1', status: 'COMPLETED', amount: { currency_code: 'USD', value: '12.50' } },
            ],
          },
        },
      ],
    };
    const captured = await adapter.captureOrder({
      providerOrderId: 'PP_ORD_1',
      expectedAmountMinor: 1250,
      expectedCurrencyCode: 'USD',
    });
    assert.equal(captured.status, 'PAID');
    assert.equal(captured.providerPaymentId, 'CAP_1');

    // Amount mismatch -> PENDING
    mockResponse = {
      id: 'PP_ORD_1',
      status: 'COMPLETED',
      purchase_units: [
        {
          payee: { merchant_id: fakeMerchantId },
          payments: {
            captures: [
              { id: 'CAP_2', status: 'COMPLETED', amount: { currency_code: 'USD', value: '10.00' } },
            ],
          },
        },
      ],
    };
    const amtBad = await adapter.verifyOrderStatusServerSide({
      providerOrderId: 'PP_ORD_1',
      expectedAmountMinor: 1250,
      expectedCurrencyCode: 'USD',
    });
    assert.equal(amtBad.status, 'PENDING');
    assert.equal(amtBad.failureReason, 'AMOUNT_OR_CURRENCY_MISMATCH');

    // Merchant ID mismatch -> PENDING
    mockResponse = {
      id: 'PP_ORD_1',
      status: 'COMPLETED',
      purchase_units: [
        {
          payee: { merchant_id: 'OTHER_MERCHANT' },
          payments: {
            captures: [
              { id: 'CAP_3', status: 'COMPLETED', amount: { currency_code: 'USD', value: '12.50' } },
            ],
          },
        },
      ],
    };
    const merchantBad = await adapter.verifyOrderStatusServerSide({
      providerOrderId: 'PP_ORD_1',
      expectedAmountMinor: 1250,
      expectedCurrencyCode: 'USD',
    });
    assert.equal(merchantBad.status, 'PENDING');
    assert.equal(merchantBad.failureReason, 'MERCHANT_ID_MISMATCH');
  });

  it('verifyWebhookAsync calls official verify-webhook-signature, enforces cert_url allowlist, replay, and fails closed', async () => {
    let verifyCalls = 0;
    let verificationStatus = 'SUCCESS';
    let httpStatus = 200;

    const adapter = new PayPalPaymentAdapter({
      env: 'SANDBOX',
      clientId: fakeClientId,
      clientSecret: fakeClientSecret,
      webhookId: fakeWebhookId,
      merchantId: fakeMerchantId,
      supportedCountries: ['US'],
      supportedCurrencies: ['USD'],
      fetchImpl: async (url) => {
        if (String(url).endsWith('/v1/oauth2/token')) {
          return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
        }
        verifyCalls += 1;
        return new Response(JSON.stringify({ verification_status: verificationStatus }), {
          status: httpStatus,
        });
      },
    });

    const validHeaders = {
      'paypal-auth-algo': 'SHA256withRSA',
      'paypal-cert-url': 'https://api.sandbox.paypal.com/v1/notifications/certs/CERT-1',
      'paypal-transmission-id': 'tx_1',
      'paypal-transmission-sig': 'sig_1',
      'paypal-transmission-time': new Date().toISOString(),
    };
    const event = {
      id: 'WH-1',
      event_type: 'PAYMENT.CAPTURE.COMPLETED',
      resource: {
        id: 'CAP_1',
        status: 'COMPLETED',
        payee: { merchant_id: fakeMerchantId },
      },
    };

    const ok = await adapter.verifyWebhookAsync({
      rawBody: JSON.stringify(event),
      decodedJson: event,
      headers: validHeaders,
    });
    assert.equal(ok.valid, true);
    assert.equal(verifyCalls, 1);

    // FAILURE status rejected
    verificationStatus = 'FAILURE';
    const fail = await adapter.verifyWebhookAsync({
      rawBody: JSON.stringify(event),
      decodedJson: event,
      headers: validHeaders,
    });
    assert.equal(fail.valid, false);
    assert.equal(fail.reason, 'invalid_signature');

    // Non-2xx fails closed
    verificationStatus = 'SUCCESS';
    httpStatus = 500;
    const errRes = await adapter.verifyWebhookAsync({
      rawBody: JSON.stringify(event),
      decodedJson: event,
      headers: validHeaders,
    });
    assert.equal(errRes.valid, false);
    httpStatus = 200;

    // Spoofed cert_url rejected before making outbound call
    const beforeCalls = verifyCalls;
    const evilCert = await adapter.verifyWebhookAsync({
      rawBody: JSON.stringify(event),
      decodedJson: event,
      headers: { ...validHeaders, 'paypal-cert-url': 'https://evil.example.invalid/cert.pem' },
    });
    assert.equal(evilCert.valid, false);
    assert.equal(evilCert.reason, 'invalid_signature');
    assert.equal(verifyCalls, beforeCalls);

    // Missing headers
    const missing = await adapter.verifyWebhookAsync({
      rawBody: JSON.stringify(event),
      decodedJson: event,
      headers: { 'paypal-transmission-id': 'tx_1' },
    });
    assert.equal(missing.reason, 'missing_headers');

    // Stale transmission timestamp
    const stale = await adapter.verifyWebhookAsync({
      rawBody: JSON.stringify(event),
      decodedJson: event,
      headers: {
        ...validHeaders,
        'paypal-transmission-time': new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      },
    });
    assert.equal(stale.reason, 'stale_timestamp');

    // Wrong merchant payee rejected
    const badMerchantEvent = {
      ...event,
      resource: { ...event.resource, payee: { merchant_id: 'ATTACKER_MERCHANT' } },
    };
    const badMerchant = await adapter.verifyWebhookAsync({
      rawBody: JSON.stringify(badMerchantEvent),
      decodedJson: badMerchantEvent,
      headers: validHeaders,
    });
    assert.equal(badMerchant.valid, false);
    assert.equal(badMerchant.reason, 'invalid_signature');
  });

  it('maps PayPal statuses and parses capture/order webhook events accurately', () => {
    assert.equal(mapPayPalStatusToPaymentState('COMPLETED'), 'PAID');
    assert.equal(mapPayPalStatusToPaymentState('APPROVED'), 'PENDING');
    assert.equal(mapPayPalStatusToPaymentState('PENDING'), 'PENDING');
    assert.equal(mapPayPalStatusToPaymentState('DENIED'), 'FAILED');
    assert.equal(mapPayPalStatusToPaymentState('VOIDED'), 'FAILED');
    assert.equal(mapPayPalStatusToPaymentState('REFUNDED'), 'REFUNDED');
    assert.equal(mapPayPalStatusToPaymentState('PARTIALLY_REFUNDED'), 'REFUND_PENDING');
    assert.equal(mapPayPalStatusToPaymentState('UNKNOWN'), 'PENDING');

    const adapter = new PayPalPaymentAdapter({
      env: 'SANDBOX',
      clientId: fakeClientId,
      clientSecret: fakeClientSecret,
      webhookId: fakeWebhookId,
      supportedCountries: ['US'],
      supportedCurrencies: ['USD'],
    });
    const parsed = adapter.parseWebhookEvent({
      rawBody: '{}',
      decodedJson: {
        id: 'WH-CAP-1',
        event_type: 'PAYMENT.CAPTURE.COMPLETED',
        resource: {
          id: 'CAP_99',
          status: 'COMPLETED',
          amount: { currency_code: 'USD', value: '19.95' },
          supplementary_data: { related_ids: { order_id: 'PP_ORD_99' } },
        },
      },
      headers: {},
      payloadSha256: 'deadbeef0011223344',
    });
    assert.ok(parsed);
    assert.equal(parsed.providerOrderId, 'PP_ORD_99');
    assert.equal(parsed.providerPaymentId, 'CAP_99');
    assert.equal(parsed.reportedAmountMinor, 1995);
    assert.equal(parsed.reportedCurrencyCode, 'USD');
    assert.equal(parsed.incomingPaymentStatus, 'PAID');
  });
});
