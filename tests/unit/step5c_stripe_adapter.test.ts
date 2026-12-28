import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';
import { AppError } from '../../server/middleware/errorHandler.ts';
import {
  StripePaymentAdapter,
  assertStripeAmountPrecision,
  mapStripeStatusToPaymentState,
  verifyStripeWebhookSignature,
} from '../../server/modules/payments/stripeAdapter.ts';

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('BEGFLOW 2.0 — Step 5C Stripe Payment Adapter (Unit Tests, Mocked Fetch Only)', () => {
  const fakeSecretKey = 'fake_stripe_unit_key_not_real';
  const fakeWebhookSecret = 'fake_stripe_unit_wh_not_real';

  it('creates Stripe Checkout Session using official form-encoded REST contract and Idempotency-Key', async () => {
    let capturedUrl = '';
    let capturedHeaders: Record<string, string> = {};
    let capturedBody = '';

    const adapter = new StripePaymentAdapter({
      env: 'SANDBOX',
      secretKey: fakeSecretKey,
      webhookSecret: fakeWebhookSecret,
      apiVersion: '2025-02-24.acacia',
      returnUrlBase: 'https://restaurant.example.test',
      supportedCountries: ['US', 'JP', 'KW'],
      supportedCurrencies: ['USD', 'JPY', 'KWD'],
      fetchImpl: async (url, init) => {
        capturedUrl = String(url);
        capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
        capturedBody = String(init?.body ?? '');
        return makeJsonResponse(200, {
          id: 'cs_test_session_123',
          object: 'checkout.session',
          url: 'https://checkout.stripe.com/c/pay/cs_test_session_123',
          expires_at: Math.floor(Date.now() / 1000) + 1800,
        });
      },
    });

    const result = await adapter.createPrepaidCheckout({
      tenantId: 'tenant-1',
      orderId: 'order-1',
      orderNumber: 'ORD-1001',
      amountMinor: 1599,
      currencyCode: 'USD',
      providerOrderId: 'bf_ref_1001',
      attemptNumber: 1,
    });

    assert.equal(capturedUrl, 'https://api.stripe.com/v1/checkout/sessions');
    assert.equal(capturedHeaders.Authorization, `Bearer ${fakeSecretKey}`);
    assert.equal(capturedHeaders['Content-Type'], 'application/x-www-form-urlencoded');
    assert.equal(capturedHeaders['Idempotency-Key'], 'bf_ref_1001');
    assert.equal(capturedHeaders['Stripe-Version'], '2025-02-24.acacia');

    const params = new URLSearchParams(capturedBody);
    assert.equal(params.get('mode'), 'payment');
    assert.equal(params.get('client_reference_id'), 'bf_ref_1001');
    assert.equal(params.get('line_items[0][price_data][currency]'), 'usd');
    assert.equal(params.get('line_items[0][price_data][unit_amount]'), '1599');
    assert.equal(params.get('metadata[begflow_tenant_id]'), 'tenant-1');
    assert.equal(params.get('metadata[begflow_order_id]'), 'order-1');
    assert.equal(params.get('payment_intent_data[metadata][begflow_order_id]'), 'order-1');
    assert.ok(params.get('success_url')?.includes('{CHECKOUT_SESSION_ID}'));

    assert.equal(result.providerOrderId, 'cs_test_session_123');
    assert.equal(result.checkoutSessionId, 'cs_test_session_123');
    assert.equal(result.redirectUrl, 'https://checkout.stripe.com/c/pay/cs_test_session_123');
  });

  it('enforces ISO 4217 0-, 2-, and 3-decimal minor-unit precision rules (no silent rounding)', () => {
    assert.equal(assertStripeAmountPrecision(1500, 'JPY'), 1500);
    assert.equal(assertStripeAmountPrecision(1299, 'USD'), 1299);
    assert.equal(assertStripeAmountPrecision(2500, 'KWD'), 2500);
    assert.throws(
      () => assertStripeAmountPrecision(2505, 'KWD'),
      (err: unknown) =>
        err instanceof AppError &&
        err.statusCode === 409 &&
        err.code === 'PAYMENT_AMOUNT_PRECISION_UNSUPPORTED',
    );
    assert.throws(
      () => assertStripeAmountPrecision(0, 'USD'),
      (err: unknown) => err instanceof AppError && err.statusCode === 400,
    );
  });

  it('guards against missing credentials, env key mismatch, missing returnUrl, and unsupported currency', async () => {
    const unconfigured = new StripePaymentAdapter({
      env: 'SANDBOX',
      secretKey: '',
      webhookSecret: '',
      supportedCountries: ['US'],
      supportedCurrencies: ['USD'],
    });
    await assert.rejects(
      () =>
        unconfigured.createPrepaidCheckout({
          tenantId: 't1',
          orderId: 'o1',
          orderNumber: 'ORD-1',
          amountMinor: 1000,
          currencyCode: 'USD',
        }),
      (err: unknown) =>
        err instanceof AppError && err.statusCode === 503 && err.code === 'PAYMENT_PROVIDER_NOT_CONFIGURED',
    );

    const envMismatch = new StripePaymentAdapter({
      env: 'SANDBOX',
      secretKey: ['sk', 'live', 'mismatch_only'].join('_'),
      webhookSecret: fakeWebhookSecret,
      returnUrlBase: 'https://restaurant.example.test',
      supportedCountries: ['US'],
      supportedCurrencies: ['USD'],
    });
    await assert.rejects(
      () =>
        envMismatch.createPrepaidCheckout({
          tenantId: 't1',
          orderId: 'o1',
          orderNumber: 'ORD-1',
          amountMinor: 1000,
          currencyCode: 'USD',
        }),
      (err: unknown) =>
        err instanceof AppError && err.statusCode === 503 && err.code === 'PAYMENT_PROVIDER_ENV_MISMATCH',
    );

    const unsupportedCurrency = new StripePaymentAdapter({
      env: 'SANDBOX',
      secretKey: fakeSecretKey,
      webhookSecret: fakeWebhookSecret,
      returnUrlBase: 'https://restaurant.example.test',
      supportedCountries: ['US'],
      supportedCurrencies: ['USD'],
    });
    await assert.rejects(
      () =>
        unsupportedCurrency.createPrepaidCheckout({
          tenantId: 't1',
          orderId: 'o1',
          orderNumber: 'ORD-1',
          amountMinor: 1000,
          currencyCode: 'EUR',
        }),
      (err: unknown) =>
        err instanceof AppError && err.statusCode === 409 && err.code === 'PAYMENT_CURRENCY_UNSUPPORTED',
    );
  });

  it('verifies order status S2S and blocks PAID on amount or currency mismatch', async () => {
    let mockPayload: Record<string, unknown> = {};
    const adapter = new StripePaymentAdapter({
      env: 'SANDBOX',
      secretKey: fakeSecretKey,
      webhookSecret: fakeWebhookSecret,
      returnUrlBase: 'https://restaurant.example.test',
      supportedCountries: ['US', 'DE'],
      supportedCurrencies: ['USD', 'EUR'],
      fetchImpl: async () => makeJsonResponse(200, mockPayload),
    });

    // Exact match => PAID
    mockPayload = {
      id: 'cs_test_1',
      status: 'complete',
      payment_status: 'paid',
      amount_total: 1599,
      currency: 'usd',
      payment_method_types: ['card'],
      payment_intent: { id: 'pi_test_1', status: 'succeeded', payment_method_types: ['card'] },
    };
    const ok = await adapter.verifyOrderStatusServerSide({
      providerOrderId: 'cs_test_1',
      expectedAmountMinor: 1599,
      expectedCurrencyCode: 'USD',
    });
    assert.equal(ok.status, 'PAID');
    assert.equal(ok.providerPaymentId, 'pi_test_1');
    assert.equal(ok.paymentMethodSummary, 'CARD');

    // Amount mismatch => stays PENDING
    mockPayload = { ...mockPayload, amount_total: 100 };
    const mismatchAmt = await adapter.verifyOrderStatusServerSide({
      providerOrderId: 'cs_test_1',
      expectedAmountMinor: 1599,
      expectedCurrencyCode: 'USD',
    });
    assert.equal(mismatchAmt.status, 'PENDING');
    assert.equal(mismatchAmt.failureReason, 'AMOUNT_OR_CURRENCY_MISMATCH');

    // Currency mismatch => stays PENDING
    mockPayload = { ...mockPayload, amount_total: 1599, currency: 'eur' };
    const mismatchCur = await adapter.verifyOrderStatusServerSide({
      providerOrderId: 'cs_test_1',
      expectedAmountMinor: 1599,
      expectedCurrencyCode: 'USD',
    });
    assert.equal(mismatchCur.status, 'PENDING');
    assert.equal(mismatchCur.failureReason, 'AMOUNT_OR_CURRENCY_MISMATCH');

    // Expired session => EXPIRED
    mockPayload = { id: 'cs_test_1', status: 'expired', payment_status: 'unpaid', amount_total: 1599, currency: 'usd' };
    const expired = await adapter.verifyOrderStatusServerSide({
      providerOrderId: 'cs_test_1',
      expectedAmountMinor: 1599,
      expectedCurrencyCode: 'USD',
    });
    assert.equal(expired.status, 'EXPIRED');

    // Failed PaymentIntent => FAILED
    mockPayload = {
      id: 'cs_test_1',
      status: 'open',
      payment_status: 'unpaid',
      amount_total: 1599,
      currency: 'usd',
      payment_intent: {
        id: 'pi_fail_1',
        status: 'requires_payment_method',
        last_payment_error: { message: 'Card declined 4111111111111111' },
      },
    };
    const failed = await adapter.verifyOrderStatusServerSide({
      providerOrderId: 'cs_test_1',
      expectedAmountMinor: 1599,
      expectedCurrencyCode: 'USD',
    });
    assert.equal(failed.status, 'FAILED');
    assert.equal(failed.failureReason?.includes('4111111111111111'), false);
  });

  it('retries transient 5xx once and reports 504 on timeout without leaking secret keys', async () => {
    let calls = 0;
    const retryAdapter = new StripePaymentAdapter({
      env: 'SANDBOX',
      secretKey: fakeSecretKey,
      webhookSecret: fakeWebhookSecret,
      returnUrlBase: 'https://restaurant.example.test',
      supportedCountries: ['US'],
      supportedCurrencies: ['USD'],
      fetchImpl: async () => {
        calls += 1;
        if (calls === 1) return makeJsonResponse(503, { error: { message: 'temporary' } });
        return makeJsonResponse(200, {
          id: 'cs_retry_ok',
          url: 'https://checkout.stripe.com/c/pay/cs_retry_ok',
        });
      },
    });
    const res = await retryAdapter.createPrepaidCheckout({
      tenantId: 't1',
      orderId: 'o1',
      orderNumber: 'ORD-R',
      amountMinor: 1000,
      currencyCode: 'USD',
    });
    assert.equal(calls, 2);
    assert.equal(res.providerOrderId, 'cs_retry_ok');

    const timeoutAdapter = new StripePaymentAdapter({
      env: 'SANDBOX',
      secretKey: fakeSecretKey,
      webhookSecret: fakeWebhookSecret,
      timeoutMs: 100,
      returnUrlBase: 'https://restaurant.example.test',
      supportedCountries: ['US'],
      supportedCurrencies: ['USD'],
      fetchImpl: async () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      },
    });
    await assert.rejects(
      () =>
        timeoutAdapter.verifyOrderStatusServerSide({
          providerOrderId: 'cs_timeout',
          expectedAmountMinor: 1000,
          expectedCurrencyCode: 'USD',
        }),
      (err: unknown) =>
        err instanceof AppError &&
        err.statusCode === 504 &&
        err.code === 'PAYMENT_PROVIDER_TIMEOUT' &&
        !err.message.includes(fakeSecretKey),
    );
  });

  it('supports Stripe secret rotation (multiple v1 sigs) and keeps checkout.session.completed unpaid as PENDING', () => {
    const rawBody = JSON.stringify({
      id: 'evt_async_unpaid',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_test_async',
          object: 'checkout.session',
          payment_status: 'unpaid',
          amount_total: 2500,
          currency: 'eur',
        },
      },
    });
    const tsSec = Math.floor(Date.now() / 1000);
    const sig = crypto
      .createHmac('sha256', fakeWebhookSecret)
      .update(`${tsSec}.${rawBody}`, 'utf8')
      .digest('hex');

    assert.equal(
      verifyStripeWebhookSignature({
        rawBody,
        signatureHeader: `t=${tsSec},v1=deadbeef,v1=${sig}`,
        webhookSecret: fakeWebhookSecret,
      }).valid,
      true,
    );

    const adapter = new StripePaymentAdapter({
      env: 'SANDBOX',
      secretKey: fakeSecretKey,
      webhookSecret: fakeWebhookSecret,
      supportedCountries: ['DE'],
      supportedCurrencies: ['EUR'],
    });
    const parsed = adapter.parseWebhookEvent({
      rawBody,
      decodedJson: JSON.parse(rawBody),
      headers: {},
      payloadSha256: 'abc123',
    });
    assert.equal(parsed?.providerOrderId, 'cs_test_async');
    assert.equal(parsed?.incomingPaymentStatus, 'PENDING');
    assert.equal(mapStripeStatusToPaymentState('no_payment_required'), 'PENDING');
  });
});
