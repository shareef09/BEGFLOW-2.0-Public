import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import cookieParser from 'cookie-parser';
import { createIsolatedMemoryStore } from '../../server/modules/catalog/factory.ts';
import { createPhase2Router } from '../../server/routes/phase2Routes.ts';
import { createCashfreeWebhookHandler } from '../../server/routes/phase5Routes.ts';
import {
  errorHandlerMiddleware,
  notFoundApiHandler,
} from '../../server/middleware/errorHandler.ts';
import { requestIdMiddleware } from '../../server/middleware/security.ts';
import type {
  AuditLogDto,
  MenuItemAddonDto,
  MenuItemVariantDto,
  OrderDetailDto,
  OrderPaymentState,
  PaymentProviderAdapter,
  PaymentReconcileResultDto,
  PaymentRecordDto,
  PaymentSessionCreatedDto,
  PaymentWebhookResultDto,
  PublicOrderCreatedDto,
  TableQrBundleDto,
} from '../../shared/types/contracts.ts';

interface ClientSession {
  cookieHeader: string;
  csrfToken: string;
}

function extractCookies(res: Response): string {
  const setCookies =
    typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  return setCookies.map((raw) => raw.split(';')[0]).join('; ');
}

function signCashfreeWebhook(rawBody: string, timestamp: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(`${timestamp}${rawBody}`, 'utf8').digest('base64');
}

class MockCashfreeAdapter implements PaymentProviderAdapter {
  readonly providerCode = 'CASHFREE';
  readonly supportedCurrencies: readonly string[];
  public configured = true;
  public nextVerifyStatus: OrderPaymentState = 'PENDING';
  public nextVerifyPaymentId = 'cf_pay_mock_1';
  public nextVerifyAmountMinor: number | null = null;
  public nextVerifyCurrency: string | null = null;
  public sessionCalls = 0;

  constructor(supportedCurrencies: readonly string[] = ['INR']) {
    this.supportedCurrencies = supportedCurrencies;
  }

  isConfigured(): boolean {
    return this.configured;
  }

  async createPrepaidCheckout(input: {
    providerOrderId?: string;
  }): Promise<{ providerOrderId: string; checkoutSessionId: string; expiresAt: string }> {
    this.sessionCalls += 1;
    return {
      providerOrderId: input.providerOrderId ?? `cf_mock_${this.sessionCalls}`,
      checkoutSessionId: `session_mock_${this.sessionCalls}`,
      expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
    };
  }

  async verifyOrderStatusServerSide(input: {
    expectedAmountMinor: number;
    expectedCurrencyCode: string;
  }): Promise<{
    status: OrderPaymentState;
    providerPaymentId?: string;
    paymentMethodSummary?: string;
    amountMinorVerified?: number;
    currencyCodeVerified?: string;
    verifiedAt: string;
  }> {
    return {
      status: this.nextVerifyStatus,
      providerPaymentId: this.nextVerifyStatus === 'PAID' ? this.nextVerifyPaymentId : undefined,
      paymentMethodSummary: this.nextVerifyStatus === 'PAID' ? 'UPI' : undefined,
      amountMinorVerified: this.nextVerifyAmountMinor ?? input.expectedAmountMinor,
      currencyCodeVerified: this.nextVerifyCurrency ?? input.expectedCurrencyCode,
      verifiedAt: new Date().toISOString(),
    };
  }
}

describe('BEGFLOW 2.0 — Step 5 Cashfree Prepaid Payments Integration Tests (InMemoryDevCatalogStore + Mock Adapter)', () => {
  let server: http.Server;
  let baseUrl = '';
  const webhookSecret = 'integration-test-webhook-secret-key-0123456789';
  const store = createIsolatedMemoryStore();
  const mockAdapter = new MockCashfreeAdapter(['INR']);

  before(async () => {
    const app = express();
    app.use(requestIdMiddleware);
    app.use(cookieParser());
    app.use(
      express.json({
        limit: '1mb',
        verify: (req, _res, buf) => {
          (req as express.Request).rawBody = buf.toString('utf8');
        },
      }),
    );

    app.post(
      '/api/v1/webhooks/cashfree',
      createCashfreeWebhookHandler(store, {
        paymentAdapter: mockAdapter,
        webhookSecret,
      }),
    );

    app.use(
      '/api/v1',
      createPhase2Router(store, {
        publicQrMaxRequests: 200,
        publicOrderMaxRequests: 200,
        onboardingMaxRequests: 20,
        paymentAdapter: mockAdapter,
        webhookSecret,
      }),
    );
    app.use('/api/v1', notFoundApiHandler);
    app.use(errorHandlerMiddleware);

    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  async function req(
    urlPath: string,
    opts: {
      method?: string;
      body?: unknown;
      rawBody?: string;
      headers?: Record<string, string>;
      session?: ClientSession;
    } = {},
  ) {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.rawBody !== undefined || opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (opts.session) {
      headers.Cookie = opts.session.cookieHeader;
      headers['X-CSRF-Token'] = opts.session.csrfToken;
    }
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method: opts.method ?? 'GET',
      headers,
      body:
        opts.rawBody !== undefined
          ? opts.rawBody
          : opts.body !== undefined
            ? JSON.stringify(opts.body)
            : undefined,
    });
    const json = (await res.json().catch(() => null)) as { data?: any; error?: any } | null;
    return { status: res.status, res, json };
  }

  async function setupTenantWithOrder(opts: {
    slug: string;
    email: string;
    countryCode: string;
    currencyCode: string;
    taxRateBps: number;
    unitPriceMinor: number;
  }) {
    const onboard = await req('/restaurants/onboard', {
      method: 'POST',
      body: {
        slug: opts.slug,
        legalName: `${opts.slug} LLC`,
        displayName: opts.slug,
        ownerName: 'Owner',
        ownerEmail: opts.email,
        ownerPassword: 'SecurePassword123',
        countryCode: opts.countryCode,
        currencyCode: opts.currencyCode,
        timeZone: opts.countryCode === 'IN' ? 'Asia/Kolkata' : 'America/New_York',
        defaultTaxRateBps: opts.taxRateBps,
      },
    });
    assert.equal(onboard.status, 201);
    const session: ClientSession = {
      cookieHeader: extractCookies(onboard.res),
      csrfToken: onboard.json!.data.session.csrfToken,
    };

    const cat = await req('/menu/categories', {
      method: 'POST',
      session,
      body: { name: 'Mains', sortOrder: 0, isActive: true },
    });
    assert.equal(cat.status, 201);

    const item = await req('/menu/items', {
      method: 'POST',
      session,
      body: {
        categoryId: cat.json!.data.id,
        name: 'Signature Dish',
        pricePaise: opts.unitPriceMinor,
        taxRateBps: opts.taxRateBps,
        isVeg: true,
        isAvailable: true,
        sortOrder: 0,
      },
    });
    assert.equal(item.status, 201);

    const variant = await req(`/menu/items/${item.json!.data.id}/variants`, {
      method: 'POST',
      session,
      body: { optionGroup: 'Size', label: 'Large', priceDeltaMinor: 5000, isAvailable: true, sortOrder: 0 },
    });
    assert.equal(variant.status, 201);
    const variantDto = variant.json!.data as MenuItemVariantDto;

    const addon = await req(`/menu/items/${item.json!.data.id}/addons`, {
      method: 'POST',
      session,
      body: { name: 'Extra Sauce', priceMinor: 2000, isAvailable: true, sortOrder: 0 },
    });
    assert.equal(addon.status, 201);
    const addonDto = addon.json!.data as MenuItemAddonDto;

    const tbl1 = await req('/tables', {
      method: 'POST',
      session,
      body: { tableCode: 'T1', displayName: 'Table 1', seatingCapacity: 4 },
    });
    assert.equal(tbl1.status, 201);
    const table1Bundle = tbl1.json!.data as TableQrBundleDto;

    const tbl2 = await req('/tables', {
      method: 'POST',
      session,
      body: { tableCode: 'T2', displayName: 'Table 2', seatingCapacity: 4 },
    });
    assert.equal(tbl2.status, 201);
    const table2Bundle = tbl2.json!.data as TableQrBundleDto;

    const createOrder = async (idemKey: string, qrToken = table1Bundle.token) => {
      const res = await req(`/public/qr/${encodeURIComponent(qrToken)}/orders`, {
        method: 'POST',
        body: {
          idempotencyKey: idemKey,
          customerName: 'Guest One',
          items: [
            {
              menuItemId: item.json!.data.id,
              variantId: variantDto.id,
              addonIds: [addonDto.id],
              quantity: 1,
            },
          ],
        },
      });
      assert.equal(res.status, 201);
      return res.json!.data as PublicOrderCreatedDto;
    };

    return { session, table1Bundle, table2Bundle, createOrder };
  }

  it('runs full prepaid session, HMAC webhook, idempotency, out-of-order, mismatch, spoofing, and tenant isolation checks', async () => {
    const tenantIn = await setupTenantWithOrder({
      slug: 'p5-india-bistro',
      email: 'owner-in@phase5.test',
      countryCode: 'IN',
      currencyCode: 'INR',
      taxRateBps: 500,
      unitPriceMinor: 20000,
    });
    const tenantUs = await setupTenantWithOrder({
      slug: 'p5-us-diner',
      email: 'owner-us@phase5.test',
      countryCode: 'US',
      currencyCode: 'USD',
      taxRateBps: 800,
      unitPriceMinor: 1200,
    });

    // 1. Unconfigured credentials return 503 honestly
    const orderUnconf = await tenantIn.createOrder('idem-unconf-1');
    mockAdapter.configured = false;
    const unconfRes = await req(
      `/public/qr/${encodeURIComponent(tenantIn.table1Bundle.token)}/orders/${orderUnconf.order.id}/payment-session`,
      { method: 'POST', body: {} },
    );
    assert.equal(unconfRes.status, 503);
    assert.equal(unconfRes.json?.error?.code, 'CASHFREE_NOT_CONFIGURED');
    mockAdapter.configured = true;

    // 2. Unsupported currency on Cashfree returns 409 honestly
    const usOrder = await tenantUs.createOrder('idem-us-1');
    const usSessionRes = await req(
      `/public/qr/${encodeURIComponent(tenantUs.table1Bundle.token)}/orders/${usOrder.order.id}/payment-session`,
      { method: 'POST', body: {} },
    );
    assert.equal(usSessionRes.status, 409);
    assert.equal(usSessionRes.json?.error?.code, 'PAYMENT_CURRENCY_UNSUPPORTED');

    // 3. Create payment session & verify active session reuse prevents duplicate active attempts
    const order1 = await tenantIn.createOrder('idem-in-paid-1');
    const originalItemsSnapshot = structuredClone(order1.order.items);
    const sess1 = await req(
      `/public/qr/${encodeURIComponent(tenantIn.table1Bundle.token)}/orders/${order1.order.id}/payment-session`,
      { method: 'POST', body: {} },
    );
    assert.equal(sess1.status, 201);
    const pSess1 = sess1.json!.data as PaymentSessionCreatedDto;
    assert.equal(pSess1.status, 'PENDING');
    assert.equal(pSess1.attemptNumber, 1);
    assert.equal(pSess1.reused, false);
    assert.equal(pSess1.amountMinor, order1.order.totalPaise);

    const sess1Again = await req(
      `/public/qr/${encodeURIComponent(tenantIn.table1Bundle.token)}/orders/${order1.order.id}/payment-session`,
      { method: 'POST', body: {} },
    );
    assert.equal(sess1Again.status, 200);
    assert.equal((sess1Again.json!.data as PaymentSessionCreatedDto).reused, true);
    assert.equal((sess1Again.json!.data as PaymentSessionCreatedDto).paymentId, pSess1.paymentId);

    // 4. Client-side status spoofing rejected with 400; manual admin PAID blocked with 403
    const spoofVerify = await req(
      `/public/qr/${encodeURIComponent(tenantIn.table1Bundle.token)}/orders/${order1.order.id}/verify-payment`,
      { method: 'POST', body: { status: 'PAID' } },
    );
    assert.equal(spoofVerify.status, 400);

    const spoofReconcile = await req(`/orders/${order1.order.id}/payments/reconcile`, {
      method: 'POST',
      session: tenantIn.session,
      body: { status: 'PAID' },
    });
    assert.equal(spoofReconcile.status, 400);

    const manualPaid = await req(`/orders/${order1.order.id}/status`, {
      method: 'PATCH',
      session: tenantIn.session,
      body: { nextStatus: 'PAID' },
    });
    assert.equal(manualPaid.status, 403);

    // 5. Cross-table & cross-tenant access strictly blocked
    const wrongTableRes = await req(
      `/public/qr/${encodeURIComponent(tenantIn.table2Bundle.token)}/orders/${order1.order.id}/payment-session`,
      { method: 'POST', body: {} },
    );
    assert.equal(wrongTableRes.status, 404);

    const crossTenantList = await req(`/orders/${order1.order.id}/payments`, {
      session: tenantUs.session,
    });
    assert.equal(crossTenantList.status, 404);

    const crossTenantReconcile = await req(`/orders/${order1.order.id}/payments/reconcile`, {
      method: 'POST',
      session: tenantUs.session,
      body: {},
    });
    assert.equal(crossTenantReconcile.status, 404);

    // 6. Invalid signature, tampered body, and stale timestamp rejected
    const badRaw = JSON.stringify({
      type: 'PAYMENT_SUCCESS_WEBHOOK',
      data: { order: { order_id: pSess1.providerOrderId, order_currency: 'INR', order_amount: order1.order.totalPaise / 100 }, payment: { cf_payment_id: '999', payment_status: 'SUCCESS' } },
    });
    const nowTs = String(Date.now());
    const badSigRes = await req('/webhooks/cashfree', {
      method: 'POST',
      rawBody: badRaw,
      headers: { 'x-webhook-timestamp': nowTs, 'x-webhook-signature': 'invalid-sig' },
    });
    assert.equal(badSigRes.status, 400);

    const validSig = signCashfreeWebhook(badRaw, nowTs, webhookSecret);
    const tamperedRes = await req('/webhooks/cashfree', {
      method: 'POST',
      rawBody: badRaw.replace('999', '888'),
      headers: { 'x-webhook-timestamp': nowTs, 'x-webhook-signature': validSig },
    });
    assert.equal(tamperedRes.status, 400);

    const staleTs = String(Date.now() - 15 * 60 * 1000);
    const staleRes = await req('/webhooks/cashfree', {
      method: 'POST',
      rawBody: badRaw,
      headers: {
        'x-webhook-timestamp': staleTs,
        'x-webhook-signature': signCashfreeWebhook(badRaw, staleTs, webhookSecret),
      },
    });
    assert.equal(staleRes.status, 400);

    // 7. Amount mismatch signed webhook MUST NOT mark order PAID
    const mismatchRaw = JSON.stringify({
      type: 'PAYMENT_SUCCESS_WEBHOOK',
      data: {
        order: { order_id: pSess1.providerOrderId, order_currency: 'INR', order_amount: 1.0 },
        payment: {
          cf_payment_id: 'cf_mismatch_1',
          payment_status: 'SUCCESS',
          payment_amount: 1.0,
          payment_currency: 'INR',
        },
      },
    });
    const mismatchTs = String(Date.now());
    const mismatchRes = await req('/webhooks/cashfree', {
      method: 'POST',
      rawBody: mismatchRaw,
      headers: {
        'x-webhook-id': 'evt_mismatch_1',
        'x-webhook-timestamp': mismatchTs,
        'x-webhook-signature': signCashfreeWebhook(mismatchRaw, mismatchTs, webhookSecret),
      },
    });
    assert.equal(mismatchRes.status, 200);
    assert.equal((mismatchRes.json!.data as PaymentWebhookResultDto).processingStatus, 'FAILED');
    assert.equal((mismatchRes.json!.data as PaymentWebhookResultDto).orderStatus, 'PAYMENT_PENDING');

    // 8. Valid signed webhook + S2S confirmation transitions payment & order to PAID
    mockAdapter.nextVerifyStatus = 'PAID';
    mockAdapter.nextVerifyPaymentId = 'cf_pay_ok_1';
    const paidRaw = JSON.stringify({
      type: 'PAYMENT_SUCCESS_WEBHOOK',
      data: {
        order: {
          order_id: pSess1.providerOrderId,
          order_currency: 'INR',
          order_amount: order1.order.totalPaise / 100,
          order_status: 'PAID',
        },
        payment: {
          cf_payment_id: 'cf_pay_ok_1',
          payment_status: 'SUCCESS',
          payment_amount: order1.order.totalPaise / 100,
          payment_currency: 'INR',
          payment_group: 'upi',
        },
      },
    });
    const paidTs = String(Date.now());
    const paidHeaders = {
      'x-webhook-id': 'evt_paid_1',
      'x-webhook-timestamp': paidTs,
      'x-webhook-signature': signCashfreeWebhook(paidRaw, paidTs, webhookSecret),
    };
    const paidRes = await req('/webhooks/cashfree', {
      method: 'POST',
      rawBody: paidRaw,
      headers: paidHeaders,
    });
    assert.equal(paidRes.status, 200);
    const paidOutcome = paidRes.json!.data as PaymentWebhookResultDto;
    assert.equal(paidOutcome.processingStatus, 'PROCESSED');
    assert.equal(paidOutcome.orderStatus, 'PAID');
    assert.equal(paidOutcome.paymentStatus, 'PAID');

    // 9. Duplicate replay returns 200 IGNORED_DUPLICATE without duplicating history
    const replayRes = await req('/webhooks/cashfree', {
      method: 'POST',
      rawBody: paidRaw,
      headers: paidHeaders,
    });
    assert.equal(replayRes.status, 200);
    assert.equal((replayRes.json!.data as PaymentWebhookResultDto).duplicate, true);
    assert.equal((replayRes.json!.data as PaymentWebhookResultDto).processingStatus, 'IGNORED_DUPLICATE');

    // 10. Out-of-order delayed FAILED webhook after PAID MUST be ignored (order stays PAID)
    const lateFailRaw = JSON.stringify({
      type: 'PAYMENT_FAILED_WEBHOOK',
      data: {
        order: {
          order_id: pSess1.providerOrderId,
          order_currency: 'INR',
          order_amount: order1.order.totalPaise / 100,
        },
        payment: {
          cf_payment_id: 'cf_pay_ok_1',
          payment_status: 'FAILED',
          payment_amount: order1.order.totalPaise / 100,
          payment_currency: 'INR',
        },
      },
    });
    const lateTs = String(Date.now());
    const lateFailRes = await req('/webhooks/cashfree', {
      method: 'POST',
      rawBody: lateFailRaw,
      headers: {
        'x-webhook-id': 'evt_late_fail_1',
        'x-webhook-timestamp': lateTs,
        'x-webhook-signature': signCashfreeWebhook(lateFailRaw, lateTs, webhookSecret),
      },
    });
    assert.equal(lateFailRes.status, 200);
    assert.equal(
      (lateFailRes.json!.data as PaymentWebhookResultDto).processingStatus,
      'IGNORED_OUT_OF_ORDER',
    );
    assert.equal((lateFailRes.json!.data as PaymentWebhookResultDto).orderStatus, 'PAID');

    // Verify order snapshots, s2sVerifiedAt, history count, and sanitized audit logs
    const orderDetailRes = await req(`/orders/${order1.order.id}`, { session: tenantIn.session });
    assert.equal(orderDetailRes.status, 200);
    const detail = orderDetailRes.json!.data as OrderDetailDto;
    assert.equal(detail.status, 'PAID');
    assert.equal(detail.paymentStatus, 'PAID');
    assert.deepEqual(detail.items, originalItemsSnapshot);
    assert.equal(
      detail.statusHistory.filter((h) => h.toStatus === 'PAID' && h.actorType === 'SYSTEM_WEBHOOK')
        .length,
      1,
    );

    const payListRes = await req(`/orders/${order1.order.id}/payments`, {
      session: tenantIn.session,
    });
    assert.equal(payListRes.status, 200);
    const payments = payListRes.json!.data as PaymentRecordDto[];
    assert.equal(payments.length, 1);
    assert.ok(payments[0].s2sVerifiedAt);
    assert.equal(payments[0].paymentMethodSummary, 'UPI');

    const auditRes = await req('/restaurant/audit-logs?limit=50', { session: tenantIn.session });
    assert.equal(auditRes.status, 200);
    const audits = auditRes.json!.data as AuditLogDto[];
    assert.ok(audits.some((a) => a.action === 'PAYMENT_CONFIRMED_PAID'));
    assert.ok(audits.some((a) => a.action === 'PAYMENT_WEBHOOK_AMOUNT_MISMATCH'));
    const serializedAudits = JSON.stringify(audits);
    assert.ok(!serializedAudits.includes(webhookSecret));

    // 11. S2S reconciliation confirms a second order directly without waiting for webhook
    const order2 = await tenantIn.createOrder('idem-in-recon-2');
    await req(
      `/public/qr/${encodeURIComponent(tenantIn.table1Bundle.token)}/orders/${order2.order.id}/payment-session`,
      { method: 'POST', body: {} },
    );
    mockAdapter.nextVerifyStatus = 'PENDING';
    const reconPending = await req(`/orders/${order2.order.id}/payments/reconcile`, {
      method: 'POST',
      session: tenantIn.session,
      body: {},
    });
    assert.equal(reconPending.status, 200);
    assert.equal((reconPending.json!.data as PaymentReconcileResultDto).order.status, 'PAYMENT_PENDING');

    mockAdapter.nextVerifyStatus = 'PAID';
    mockAdapter.nextVerifyPaymentId = 'cf_pay_recon_2';
    const reconPaid = await req(`/orders/${order2.order.id}/payments/reconcile`, {
      method: 'POST',
      session: tenantIn.session,
      body: {},
    });
    assert.equal(reconPaid.status, 200);
    assert.equal((reconPaid.json!.data as PaymentReconcileResultDto).order.status, 'PAID');
    assert.equal((reconPaid.json!.data as PaymentReconcileResultDto).changed, true);

    // 12. FAILED and EXPIRED webhook states update order cleanly
    const orderFail = await tenantIn.createOrder('idem-in-fail-3');
    const sessFail = (
      await req(
        `/public/qr/${encodeURIComponent(tenantIn.table1Bundle.token)}/orders/${orderFail.order.id}/payment-session`,
        { method: 'POST', body: {} },
      )
    ).json!.data as PaymentSessionCreatedDto;
    const failRaw = JSON.stringify({
      type: 'PAYMENT_FAILED_WEBHOOK',
      data: {
        order: { order_id: sessFail.providerOrderId, order_currency: 'INR', order_amount: orderFail.order.totalPaise / 100 },
        payment: { cf_payment_id: 'cf_fail_3', payment_status: 'FAILED', payment_message: 'Insufficient funds' },
      },
    });
    const failTs = String(Date.now());
    const failRes = await req('/webhooks/cashfree', {
      method: 'POST',
      rawBody: failRaw,
      headers: {
        'x-webhook-id': 'evt_fail_3',
        'x-webhook-timestamp': failTs,
        'x-webhook-signature': signCashfreeWebhook(failRaw, failTs, webhookSecret),
      },
    });
    assert.equal(failRes.status, 200);
    assert.equal((failRes.json!.data as PaymentWebhookResultDto).orderStatus, 'PAYMENT_FAILED');

    const orderExp = await tenantIn.createOrder('idem-in-exp-4');
    const sessExp = (
      await req(
        `/public/qr/${encodeURIComponent(tenantIn.table1Bundle.token)}/orders/${orderExp.order.id}/payment-session`,
        { method: 'POST', body: {} },
      )
    ).json!.data as PaymentSessionCreatedDto;
    const expRaw = JSON.stringify({
      type: 'ORDER_EXPIRED_WEBHOOK',
      data: {
        order: { order_id: sessExp.providerOrderId, order_currency: 'INR', order_amount: orderExp.order.totalPaise / 100, order_status: 'EXPIRED' },
      },
    });
    const expTs = String(Date.now());
    const expRes = await req('/webhooks/cashfree', {
      method: 'POST',
      rawBody: expRaw,
      headers: {
        'x-webhook-id': 'evt_exp_4',
        'x-webhook-timestamp': expTs,
        'x-webhook-signature': signCashfreeWebhook(expRaw, expTs, webhookSecret),
      },
    });
    assert.equal(expRes.status, 200);
    assert.equal((expRes.json!.data as PaymentWebhookResultDto).orderStatus, 'PAYMENT_EXPIRED');

    // Tenant US payment list remains strictly empty (cross-tenant isolated)
    const usPayments = await req('/payments', { session: tenantUs.session });
    assert.equal(usPayments.status, 200);
    assert.equal((usPayments.json!.data as PaymentRecordDto[]).length, 0);
  });
});
