import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { CashfreePaymentAdapter } from '../../server/modules/payments/cashfreeAdapter.ts';
import {
  evaluatePaymentWebhookTransition,
  mapCashfreeStatusToPaymentState,
  sanitizeFailureReason,
  sanitizePaymentAuditMetadata,
  sanitizePaymentMethodSummary,
} from '../../server/modules/payments/paymentState.ts';
import { verifyCashfreeWebhookSignature } from '../../server/modules/security/crypto.ts';

function signWebhook(rawBody: string, timestamp: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(`${timestamp}${rawBody}`, 'utf8').digest('base64');
}

describe('BEGFLOW 2.0 — Step 5 Payment Unit Tests', () => {
  it('maps Cashfree statuses safely and never maps unknown values to PAID', () => {
    assert.equal(mapCashfreeStatusToPaymentState('PAID'), 'PAID');
    assert.equal(mapCashfreeStatusToPaymentState('SUCCESS'), 'PAID');
    assert.equal(mapCashfreeStatusToPaymentState('FAILED'), 'FAILED');
    assert.equal(mapCashfreeStatusToPaymentState('USER_DROPPED'), 'FAILED');
    assert.equal(mapCashfreeStatusToPaymentState('CANCELLED'), 'FAILED');
    assert.equal(mapCashfreeStatusToPaymentState('EXPIRED'), 'EXPIRED');
    assert.equal(mapCashfreeStatusToPaymentState('ACTIVE'), 'PENDING');
    assert.equal(mapCashfreeStatusToPaymentState('UNKNOWN_STATUS'), 'PENDING');
    assert.equal(mapCashfreeStatusToPaymentState(''), 'PENDING');
    assert.equal(mapCashfreeStatusToPaymentState(undefined), 'PENDING');
  });

  it('prevents duplicate confirmations and blocks out-of-order regression after PAID', () => {
    assert.deepEqual(
      evaluatePaymentWebhookTransition({
        currentPaymentStatus: 'PENDING',
        currentOrderStatus: 'PAYMENT_PENDING',
        incomingPaymentStatus: 'PAID',
      }),
      { action: 'APPLY', targetOrderStatus: 'PAID' },
    );

    assert.deepEqual(
      evaluatePaymentWebhookTransition({
        currentPaymentStatus: 'PAID',
        currentOrderStatus: 'PAID',
        incomingPaymentStatus: 'PAID',
      }),
      { action: 'IGNORE_DUPLICATE' },
    );

    for (const stale of ['PENDING', 'FAILED', 'EXPIRED'] as const) {
      const decision = evaluatePaymentWebhookTransition({
        currentPaymentStatus: 'PAID',
        currentOrderStatus: 'PAID',
        incomingPaymentStatus: stale,
      });
      assert.equal(decision.action, 'IGNORE_OUT_OF_ORDER');
    }

    assert.deepEqual(
      evaluatePaymentWebhookTransition({
        currentPaymentStatus: 'PENDING',
        currentOrderStatus: 'PAYMENT_PENDING',
        incomingPaymentStatus: 'FAILED',
      }),
      { action: 'APPLY', targetOrderStatus: 'PAYMENT_FAILED' },
    );

    assert.deepEqual(
      evaluatePaymentWebhookTransition({
        currentPaymentStatus: 'PENDING',
        currentOrderStatus: 'PAYMENT_PENDING',
        incomingPaymentStatus: 'FAILED',
        incomingEventKind: 'ORDER_CANCELLED',
      }),
      { action: 'APPLY', targetOrderStatus: 'CANCELLED' },
    );

    assert.deepEqual(
      evaluatePaymentWebhookTransition({
        currentPaymentStatus: 'PENDING',
        currentOrderStatus: 'PAYMENT_PENDING',
        incomingPaymentStatus: 'EXPIRED',
      }),
      { action: 'APPLY', targetOrderStatus: 'PAYMENT_EXPIRED' },
    );

    assert.equal(
      evaluatePaymentWebhookTransition({
        currentPaymentStatus: 'FAILED',
        currentOrderStatus: 'CANCELLED',
        incomingPaymentStatus: 'PAID',
      }).action,
      'IGNORE_OUT_OF_ORDER',
    );
  });

  it('verifies Cashfree HMAC-SHA256 raw-body signatures and rejects tampering or stale timestamps', () => {
    const secret = 'test-webhook-secret-key-for-hmac-only';
    const rawBody = '{"type":"PAYMENT_SUCCESS_WEBHOOK","data":{"order":{"order_id":"bf_1"}}}';
    const nowMs = Date.now();
    const ts = String(nowMs);
    const sig = signWebhook(rawBody, ts, secret);

    assert.deepEqual(
      verifyCashfreeWebhookSignature({
        rawBody,
        timestampHeader: ts,
        signatureHeader: sig,
        secretKey: secret,
        nowMs,
      }),
      { valid: true },
    );

    assert.equal(
      verifyCashfreeWebhookSignature({
        rawBody: rawBody.replace('bf_1', 'bf_2'),
        timestampHeader: ts,
        signatureHeader: sig,
        secretKey: secret,
        nowMs,
      }).valid,
      false,
    );

    assert.equal(
      verifyCashfreeWebhookSignature({
        rawBody,
        timestampHeader: String(nowMs - 10 * 60 * 1000),
        signatureHeader: signWebhook(rawBody, String(nowMs - 10 * 60 * 1000), secret),
        secretKey: secret,
        nowMs,
      }).valid,
      false,
    );

    assert.equal(
      verifyCashfreeWebhookSignature({
        rawBody,
        timestampHeader: undefined,
        signatureHeader: sig,
        secretKey: secret,
        nowMs,
      }).valid,
      false,
    );
  });

  it('enforces unconfigured guard and ISO currency capability checks in Cashfree adapter', async () => {
    const unconfigured = new CashfreePaymentAdapter({
      env: 'SANDBOX',
      clientId: '',
      clientSecret: '',
      apiVersion: '2025-01-01',
      supportedCurrencies: ['INR'],
      timeoutMs: 3000,
      returnUrlBase: null,
    });
    assert.equal(unconfigured.isConfigured(), false);
    await assert.rejects(
      () =>
        unconfigured.createPrepaidCheckout({
          tenantId: '11111111-1111-1111-1111-111111111111',
          orderId: '22222222-2222-2222-2222-222222222222',
          orderNumber: 'ORD-0001-AA',
          amountMinor: 10000,
          currencyCode: 'INR',
        }),
      (err: unknown) => (err as { code?: string }).code === 'CASHFREE_NOT_CONFIGURED',
    );

    const configured = new CashfreePaymentAdapter({
      env: 'SANDBOX',
      clientId: 'cf_test_id_placeholder',
      clientSecret: 'cf_test_secret_placeholder',
      apiVersion: '2025-01-01',
      supportedCurrencies: ['INR'],
      timeoutMs: 3000,
      returnUrlBase: null,
    });
    for (const unsupported of ['USD', 'KWD', 'JPY']) {
      await assert.rejects(
        () =>
          configured.createPrepaidCheckout({
            tenantId: '11111111-1111-1111-1111-111111111111',
            orderId: '22222222-2222-2222-2222-222222222222',
            orderNumber: 'ORD-0001-AA',
            amountMinor: 1000,
            currencyCode: unsupported,
          }),
        (err: unknown) => (err as { code?: string }).code === 'PAYMENT_CURRENCY_UNSUPPORTED',
      );
    }
  });

  it('sends exact minor-unit decimal amounts across currencies and handles S2S mismatch & timeouts', async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    const adapter = new CashfreePaymentAdapter({
      env: 'SANDBOX',
      clientId: 'cf_test_id_placeholder',
      clientSecret: 'cf_test_secret_placeholder',
      apiVersion: '2025-01-01',
      supportedCurrencies: ['INR', 'USD', 'JPY', 'KWD'],
      timeoutMs: 3000,
      returnUrlBase: 'https://example.test',
      fetchImpl: async (url, init) => {
        const u = String(url);
        if (init?.method === 'POST' && u.endsWith('/orders')) {
          const parsed = JSON.parse(String(init.body)) as Record<string, unknown>;
          capturedBodies.push(parsed);
          return new Response(
            JSON.stringify({
              order_id: parsed.order_id,
              payment_session_id: 'session_mock_123',
              order_expiry_time: new Date(Date.now() + 60_000).toISOString(),
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (u.includes('/orders/mismatch_ord') && !u.endsWith('/payments')) {
          return new Response(
            JSON.stringify({ order_status: 'PAID', order_amount: 1.0, order_currency: 'INR' }),
            { status: 200 },
          );
        }
        if (u.includes('/orders/timeout_ord')) {
          const err = new Error('aborted');
          err.name = 'AbortError';
          throw err;
        }
        return new Response(JSON.stringify([]), { status: 200 });
      },
    });

    await adapter.createPrepaidCheckout({
      tenantId: '11111111-1111-1111-1111-111111111111',
      orderId: '22222222-2222-2222-2222-222222222222',
      orderNumber: 'ORD-INR-1',
      amountMinor: 2550,
      currencyCode: 'INR',
    });
    await adapter.createPrepaidCheckout({
      tenantId: '11111111-1111-1111-1111-111111111111',
      orderId: '22222222-2222-2222-2222-222222222223',
      orderNumber: 'ORD-JPY-1',
      amountMinor: 1500,
      currencyCode: 'JPY',
    });
    await adapter.createPrepaidCheckout({
      tenantId: '11111111-1111-1111-1111-111111111111',
      orderId: '22222222-2222-2222-2222-222222222224',
      orderNumber: 'ORD-KWD-1',
      amountMinor: 2750,
      currencyCode: 'KWD',
    });

    assert.equal(capturedBodies[0].order_amount, 25.5);
    assert.equal(capturedBodies[0].order_currency, 'INR');
    assert.equal(capturedBodies[1].order_amount, 1500);
    assert.equal(capturedBodies[1].order_currency, 'JPY');
    assert.equal(capturedBodies[2].order_amount, 2.75);
    assert.equal(capturedBodies[2].order_currency, 'KWD');

    // Mismatched amount from gateway MUST NOT return PAID
    const mismatch = await adapter.verifyOrderStatusServerSide({
      providerOrderId: 'mismatch_ord',
      expectedAmountMinor: 2550,
      expectedCurrencyCode: 'INR',
    });
    assert.equal(mismatch.status, 'PENDING');
    assert.equal(mismatch.failureReason, 'AMOUNT_OR_CURRENCY_MISMATCH');

    // Timeout throws 504 instead of treating uncertain response as PAID
    await assert.rejects(
      () =>
        adapter.verifyOrderStatusServerSide({
          providerOrderId: 'timeout_ord',
          expectedAmountMinor: 2550,
          expectedCurrencyCode: 'INR',
        }),
      (err: unknown) => (err as { code?: string }).code === 'PAYMENT_PROVIDER_TIMEOUT',
    );
  });

  it('sanitizes payment method summaries, failure reasons, and audit metadata', () => {
    assert.equal(sanitizePaymentMethodSummary({ upi: { vpa: 'secret@upi' } }), 'UPI');
    assert.equal(sanitizePaymentMethodSummary('card'), 'CARD');
    assert.equal(
      sanitizeFailureReason('Declined card 4111111111111111 for user@example.com'),
      'Declined card [REDACTED] for [REDACTED]',
    );
    const cleaned = sanitizePaymentAuditMetadata({
      orderId: 'abc',
      amountMinor: 500,
      clientSecret: 'SHOULD_DROP',
      cardNumber: 'SHOULD_DROP',
      webhookSignature: 'SHOULD_DROP',
      provider: 'CASHFREE',
    });
    assert.deepEqual(cleaned, { orderId: 'abc', amountMinor: 500, provider: 'CASHFREE' });
  });

  it('migration 0015 is strictly additive, preserves FORCE RLS, and contains no Phase 6 tables', () => {
    const sql = fs.readFileSync(
      path.resolve(process.cwd(), 'db/migrations/0015_phase5_payments_foundation.sql'),
      'utf8',
    );
    assert.match(sql, /CREATE OR REPLACE FUNCTION public\.bf_resolve_payment_tenant/);
    assert.match(sql, /SECURITY DEFINER/);
    assert.match(sql, /SET search_path = pg_catalog/);
    assert.match(sql, /REVOKE ALL ON FUNCTION public\.bf_resolve_payment_tenant\(TEXT\) FROM PUBLIC/);
    assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.bf_resolve_payment_tenant\(TEXT\) TO begflow_app/);
    assert.doesNotMatch(sql, /\bDROP\s+TABLE\b/i);
    assert.doesNotMatch(sql, /\bDISABLE\s+ROW\s+LEVEL\s+SECURITY\b/i);
    assert.doesNotMatch(sql, /CREATE\s+TABLE\s+(IF\s+NOT\s+EXISTS\s+)?(public\.)?(kitchen_tickets|print_jobs)/i);
  });
});
