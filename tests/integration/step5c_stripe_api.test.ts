import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import cookieParser from 'cookie-parser';
import { createIsolatedMemoryStore } from '../../server/modules/catalog/factory.ts';
import { createPhase2Router } from '../../server/routes/phase2Routes.ts';
import {
  createCashfreeWebhookHandler,
  createMultiProviderWebhookHandler,
} from '../../server/routes/phase5Routes.ts';
import { CashfreePaymentAdapter } from '../../server/modules/payments/cashfreeAdapter.ts';
import { StripePaymentAdapter } from '../../server/modules/payments/stripeAdapter.ts';
import { PaymentProviderRegistry } from '../../server/modules/payments/providerRegistry.ts';
import {
  errorHandlerMiddleware,
  notFoundApiHandler,
} from '../../server/middleware/errorHandler.ts';
import { requestIdMiddleware } from '../../server/middleware/security.ts';
import type {
  AuditLogDto,
  OrderDetailDto,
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

function signStripe(rawBody: string, tsSec: number, secret: string): string {
  const sig = crypto.createHmac('sha256', secret).update(`${tsSec}.${rawBody}`, 'utf8').digest('hex');
  return `t=${tsSec},v1=${sig}`;
}

function signCashfree(rawBody: string, ts: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(`${ts}${rawBody}`, 'utf8').digest('base64');
}

describe('BEGFLOW 2.0 — Step 5C Stripe Adapter End-to-End API Integration Tests (Mocked Stripe HTTP)', () => {
  const fakeStripeSecret = 'fake_stripe_api_secret_5c_only';
  const fakeStripeWebhook = 'fake_stripe_wh_secret_5c_only';
  const fakeCfSecret = 'fake_cf_wh_secret_5c_only';

  const mockSessions = new Map<
    string,
    {
      id: string;
      status: string;
      payment_status: string;
      amount_total: number;
      currency: string;
      payment_method_types: string[];
      payment_intent?: {
        id: string;
        status: string;
        amount_received?: number;
        last_payment_error?: { message: string };
      };
    }
  >();

  let sessionSeq = 0;

  const stripeAdapter = new StripePaymentAdapter({
    env: 'SANDBOX',
    secretKey: fakeStripeSecret,
    webhookSecret: fakeStripeWebhook,
    apiVersion: '2025-02-24.acacia',
    returnUrlBase: 'https://begflow-test.example.invalid',
    supportedCountries: ['US', 'DE', 'JP', 'KW'],
    supportedCurrencies: ['USD', 'EUR', 'JPY', 'KWD'],
    fetchImpl: async (url, init) => {
      const urlStr = String(url);
      if (init?.method === 'POST' && urlStr === 'https://api.stripe.com/v1/checkout/sessions') {
        const params = new URLSearchParams(String(init.body ?? ''));
        sessionSeq += 1;
        const id = `cs_test_5c_${sessionSeq}`;
        const amount = Number(params.get('line_items[0][price_data][unit_amount]'));
        const currency = String(params.get('line_items[0][price_data][currency]'));
        mockSessions.set(id, {
          id,
          status: 'open',
          payment_status: 'unpaid',
          amount_total: amount,
          currency,
          payment_method_types: ['card'],
        });
        return new Response(
          JSON.stringify({
            id,
            object: 'checkout.session',
            url: `https://checkout.stripe.com/c/pay/${id}`,
            expires_at: Math.floor(Date.now() / 1000) + 1800,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (init?.method === 'GET' && urlStr.includes('/v1/checkout/sessions/')) {
        const idPart = urlStr.split('/v1/checkout/sessions/')[1].split('?')[0];
        const decodedId = decodeURIComponent(idPart);
        const sess = mockSessions.get(decodedId);
        if (!sess) {
          return new Response(JSON.stringify({ error: { message: 'No such checkout session' } }), {
            status: 404,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify(sess), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ error: { message: 'Unexpected URL' } }), { status: 400 });
    },
  });

  const cashfreeAdapter = new CashfreePaymentAdapter({
    env: 'SANDBOX',
    clientId: 'fake_cf_id',
    clientSecret: fakeCfSecret,
    apiVersion: '2025-01-01',
    supportedCountries: ['IN'],
    supportedCurrencies: ['INR'],
    timeoutMs: 5000,
    returnUrlBase: null,
  });

  const registry = new PaymentProviderRegistry([cashfreeAdapter, stripeAdapter]);
  const store = createIsolatedMemoryStore();

  let server: http.Server;
  let baseUrl: string;

  let usSession: ClientSession;
  let inSession: ClientSession;
  let usToken: string;
  let deToken: string;
  let jpToken: string;
  let kwToken: string;
  let usItemId: string;
  let deItemId: string;
  let jpItemId: string;
  let kwExactItemId: string;
  let kwBadPrecisionItemId: string;

  async function api(
    method: string,
    path: string,
    body?: unknown,
    session?: ClientSession,
  ): Promise<{ status: number; json: Record<string, unknown> }> {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (session) {
      headers.Cookie = session.cookieHeader;
      if (method !== 'GET') headers['X-CSRF-Token'] = session.csrfToken;
    }
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  }

  async function onboardAndSeed(opts: {
    slug: string;
    email: string;
    countryCode: string;
    currencyCode: string;
    timeZone: string;
    priceMinor: number;
    taxRateBps?: number;
  }) {
    const res = await fetch(`${baseUrl}/restaurants/onboard`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug: opts.slug,
        legalName: `${opts.slug} Corp`,
        displayName: opts.slug,
        ownerName: 'Owner 5C',
        ownerEmail: opts.email,
        ownerPassword: 'StrongPassword!1234',
        countryCode: opts.countryCode,
        currencyCode: opts.currencyCode,
        timeZone: opts.timeZone,
        defaultTaxRateBps: opts.taxRateBps ?? 0,
      }),
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as { data: { session: { csrfToken: string } } };
    const session: ClientSession = {
      cookieHeader: extractCookies(res),
      csrfToken: body.data.session.csrfToken,
    };

    const cat = await api('POST', '/menu/categories', { name: 'Menu', sortOrder: 0, isActive: true }, session);
    assert.equal(cat.status, 201);
    const catId = (cat.json.data as { id: string }).id;

    const item = await api(
      'POST',
      '/menu/items',
      {
        categoryId: catId,
        name: `${opts.currencyCode} Plate`,
        pricePaise: opts.priceMinor,
        taxRateBps: opts.taxRateBps ?? 0,
        isVeg: true,
        isAvailable: true,
        sortOrder: 0,
      },
      session,
    );
    assert.equal(item.status, 201);
    const itemId = (item.json.data as { id: string }).id;

    const tbl = await api('POST', '/tables', { tableCode: 'T1', displayName: 'Table 1', seatingCapacity: 4 }, session);
    assert.equal(tbl.status, 201);
    const token = (tbl.json.data as TableQrBundleDto).token;

    return { session, catId, itemId, token };
  }

  async function createOrder(token: string, itemId: string, key: string): Promise<OrderDetailDto> {
    const res = await api('POST', `/public/qr/${token}/orders`, {
      idempotencyKey: key,
      customerName: 'Guest 5C',
      items: [{ menuItemId: itemId, quantity: 1 }],
    });
    assert.equal(res.status, 201);
    return (res.json.data as PublicOrderCreatedDto).order;
  }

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
      createCashfreeWebhookHandler(store, { providerRegistry: registry, webhookSecret: fakeCfSecret }),
    );
    app.post(
      '/api/v1/webhooks/:provider',
      createMultiProviderWebhookHandler(store, {
        providerRegistry: registry,
        webhookSecrets: { STRIPE: fakeStripeWebhook, CASHFREE: fakeCfSecret },
      }),
    );
    app.use(
      '/api/v1',
      createPhase2Router(store, {
        providerRegistry: registry,
        webhookSecret: fakeCfSecret,
        webhookSecrets: { STRIPE: fakeStripeWebhook, CASHFREE: fakeCfSecret },
        publicOrderMaxRequests: 200,
      }),
    );
    app.use(notFoundApiHandler);
    app.use(errorHandlerMiddleware);

    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;

    const us = await onboardAndSeed({
      slug: 's5c-us-bistro',
      email: 'us5c@example.com',
      countryCode: 'US',
      currencyCode: 'USD',
      timeZone: 'America/New_York',
      priceMinor: 1995,
    });
    usSession = us.session;
    usItemId = us.itemId;
    usToken = us.token;

    const de = await onboardAndSeed({
      slug: 's5c-de-cafe',
      email: 'de5c@example.com',
      countryCode: 'DE',
      currencyCode: 'EUR',
      timeZone: 'Europe/Berlin',
      priceMinor: 1250,
    });
    deItemId = de.itemId;
    deToken = de.token;

    const jp = await onboardAndSeed({
      slug: 's5c-jp-ramen',
      email: 'jp5c@example.com',
      countryCode: 'JP',
      currencyCode: 'JPY',
      timeZone: 'Asia/Tokyo',
      priceMinor: 1200,
    });
    jpItemId = jp.itemId;
    jpToken = jp.token;

    const kw = await onboardAndSeed({
      slug: 's5c-kw-lounge',
      email: 'kw5c@example.com',
      countryCode: 'KW',
      currencyCode: 'KWD',
      timeZone: 'Asia/Kuwait',
      priceMinor: 2500,
    });
    kwToken = kw.token;
    kwExactItemId = kw.itemId;
    const kwBad = await api(
      'POST',
      '/menu/items',
      {
        categoryId: kw.catId,
        name: 'KWD Odd Fils Dish',
        pricePaise: 2505,
        taxRateBps: 0,
        isVeg: true,
        isAvailable: true,
        sortOrder: 1,
      },
      kw.session,
    );
    assert.equal(kwBad.status, 201);
    kwBadPrecisionItemId = (kwBad.json.data as { id: string }).id;

    const india = await onboardAndSeed({
      slug: 's5c-in-kitchen',
      email: 'in5c@example.com',
      countryCode: 'IN',
      currencyCode: 'INR',
      timeZone: 'Asia/Kolkata',
      priceMinor: 25000,
    });
    inSession = india.session;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('creates and reuses Stripe Checkout Sessions for 0-, 2-, and 3-decimal currencies (rejecting invalid KWD precision)', async () => {
    const usOrder = await createOrder(usToken, usItemId, 'k_5c_us_1');
    const createRes = await api('POST', `/public/qr/${usToken}/orders/${usOrder.id}/payment-session`, {});
    assert.equal(createRes.status, 201);
    const created = createRes.json.data as PaymentSessionCreatedDto;
    assert.equal(created.provider, 'STRIPE');
    assert.ok(created.providerOrderId.startsWith('cs_test_5c_'));
    assert.equal(created.redirectUrl, `https://checkout.stripe.com/c/pay/${created.providerOrderId}`);
    assert.equal(created.integrationStatus, 'IMPLEMENTED_ADAPTER');

    // Repeated call reuses active PENDING session
    const reuseRes = await api('POST', `/public/qr/${usToken}/orders/${usOrder.id}/payment-session`, {});
    assert.equal(reuseRes.status, 200);
    const reused = reuseRes.json.data as PaymentSessionCreatedDto;
    assert.equal(reused.reused, true);
    assert.equal(reused.providerOrderId, created.providerOrderId);

    // Zero-decimal JPY
    const jpOrder = await createOrder(jpToken, jpItemId, 'k_5c_jp_1');
    const jpPay = await api('POST', `/public/qr/${jpToken}/orders/${jpOrder.id}/payment-session`, {});
    assert.equal(jpPay.status, 201);
    assert.equal((jpPay.json.data as PaymentSessionCreatedDto).currencyCode, 'JPY');
    assert.equal((jpPay.json.data as PaymentSessionCreatedDto).amountMinor, 1200);

    // Three-decimal KWD divisible by 10 passes
    const kwOkOrder = await createOrder(kwToken, kwExactItemId, 'k_5c_kw_ok');
    const kwOkPay = await api('POST', `/public/qr/${kwToken}/orders/${kwOkOrder.id}/payment-session`, {});
    assert.equal(kwOkPay.status, 201);
    assert.equal((kwOkPay.json.data as PaymentSessionCreatedDto).currencyCode, 'KWD');

    // Three-decimal KWD NOT divisible by 10 fails cleanly (never silently rounded)
    const kwBadOrder = await createOrder(kwToken, kwBadPrecisionItemId, 'k_5c_kw_bad');
    const kwBadPay = await api('POST', `/public/qr/${kwToken}/orders/${kwBadOrder.id}/payment-session`, {});
    assert.equal(kwBadPay.status, 409);
    assert.equal((kwBadPay.json.error as { code: string }).code, 'PAYMENT_AMOUNT_PRECISION_UNSUPPORTED');
  });

  it('handles paid, unpaid async, failed, expired, duplicate, out-of-order, bad sig, mismatch, and cross-tenant isolation', async () => {
    const usOrder = await createOrder(usToken, usItemId, 'k_5c_flow_1');
    const payRes = await api('POST', `/public/qr/${usToken}/orders/${usOrder.id}/payment-session`, {});
    assert.equal(payRes.status, 201);
    const pay = payRes.json.data as PaymentSessionCreatedDto;
    const csId = pay.providerOrderId;
    const tsSec = Math.floor(Date.now() / 1000);

    // Client cannot spoof PAID; staff cannot manually force PAID
    assert.equal(
      (await api('POST', `/public/qr/${usToken}/orders/${usOrder.id}/verify-payment`, { status: 'PAID' })).status,
      400,
    );
    assert.equal(
      (await api('PATCH', `/orders/${usOrder.id}/status`, { nextStatus: 'PAID' }, usSession)).status,
      403,
    );

    // Invalid signature rejected
    const unpaidBody = JSON.stringify({
      id: 'evt_5c_unpaid',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: csId,
          object: 'checkout.session',
          payment_status: 'unpaid',
          amount_total: usOrder.totalPaise,
          currency: 'usd',
        },
      },
    });
    const badSig = await fetch(`${baseUrl}/webhooks/stripe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'stripe-signature': `t=${tsSec},v1=bad000` },
      body: unpaidBody,
    });
    assert.equal(badSig.status, 400);

    // Valid checkout.session.completed with unpaid stays PENDING (never falsely marked PAID)
    const unpaidRes = await fetch(`${baseUrl}/webhooks/stripe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'stripe-signature': signStripe(unpaidBody, tsSec, fakeStripeWebhook),
      },
      body: unpaidBody,
    });
    assert.equal(unpaidRes.status, 200);
    assert.equal(
      ((await unpaidRes.json()).data as PaymentWebhookResultDto).processingStatus,
      'IGNORED_DUPLICATE',
    );

    // Amount mismatch blocked without marking PAID
    const mismatchBody = JSON.stringify({
      id: 'evt_5c_mismatch',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: csId,
          object: 'checkout.session',
          payment_status: 'paid',
          amount_total: usOrder.totalPaise - 50,
          currency: 'usd',
        },
      },
    });
    const mismatchRes = await fetch(`${baseUrl}/webhooks/stripe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'stripe-signature': signStripe(mismatchBody, tsSec, fakeStripeWebhook),
      },
      body: mismatchBody,
    });
    assert.equal(mismatchRes.status, 200);
    assert.equal(((await mismatchRes.json()).data as PaymentWebhookResultDto).processingStatus, 'FAILED');

    // Mark mock Stripe session PAID on server side, then send verified PAID webhook
    const sess = mockSessions.get(csId)!;
    sess.status = 'complete';
    sess.payment_status = 'paid';
    sess.payment_intent = { id: 'pi_test_5c_paid_1', status: 'succeeded', amount_received: usOrder.totalPaise };

    const paidBody = JSON.stringify({
      id: 'evt_5c_paid_1',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: csId,
          object: 'checkout.session',
          payment_status: 'paid',
          payment_intent: 'pi_test_5c_paid_1',
          amount_total: usOrder.totalPaise,
          currency: 'usd',
          payment_method_types: ['card'],
        },
      },
    });
    const paidRes = await fetch(`${baseUrl}/webhooks/stripe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'stripe-signature': signStripe(paidBody, tsSec, fakeStripeWebhook),
      },
      body: paidBody,
    });
    assert.equal(paidRes.status, 200);
    const paidData = (await paidRes.json()).data as PaymentWebhookResultDto;
    assert.equal(paidData.processingStatus, 'PROCESSED');
    assert.equal(paidData.orderStatus, 'PAID');

    // Duplicate replay ignored
    const dupRes = await fetch(`${baseUrl}/webhooks/stripe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'stripe-signature': signStripe(paidBody, tsSec, fakeStripeWebhook),
      },
      body: paidBody,
    });
    assert.equal(dupRes.status, 200);
    assert.equal(((await dupRes.json()).data as PaymentWebhookResultDto).processingStatus, 'IGNORED_DUPLICATE');

    // Late failed event ignored (no regression after PAID)
    const lateFailBody = JSON.stringify({
      id: 'evt_5c_late_fail',
      type: 'payment_intent.payment_failed',
      data: {
        object: {
          id: 'pi_test_5c_paid_1',
          object: 'payment_intent',
          status: 'requires_payment_method',
          amount: usOrder.totalPaise,
          currency: 'usd',
          metadata: { begflow_checkout_session_id: csId },
        },
      },
    });
    const lateFailRes = await fetch(`${baseUrl}/webhooks/stripe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'stripe-signature': signStripe(lateFailBody, tsSec, fakeStripeWebhook),
      },
      body: lateFailBody,
    });
    assert.equal(lateFailRes.status, 200);
    assert.equal(
      ((await lateFailRes.json()).data as PaymentWebhookResultDto).processingStatus,
      'IGNORED_OUT_OF_ORDER',
    );

    // Cross-tenant isolation: India owner cannot view or reconcile US Stripe order
    assert.equal((await api('GET', `/orders/${usOrder.id}/payments`, undefined, inSession)).status, 404);
    assert.equal(
      (await api('POST', `/orders/${usOrder.id}/payments/reconcile`, {}, inSession)).status,
      404,
    );

    // Failed & Expired order flows via webhook + S2S reconcile
    const deFailOrder = await createOrder(deToken, deItemId, 'k_5c_de_fail');
    const deFailPay = (
      await api('POST', `/public/qr/${deToken}/orders/${deFailOrder.id}/payment-session`, {})
    ).json.data as PaymentSessionCreatedDto;
    const deFailBody = JSON.stringify({
      id: 'evt_5c_de_fail',
      type: 'checkout.session.async_payment_failed',
      data: {
        object: {
          id: deFailPay.providerOrderId,
          object: 'checkout.session',
          payment_status: 'unpaid',
          amount_total: deFailOrder.totalPaise,
          currency: 'eur',
        },
      },
    });
    const deFailWh = await fetch(`${baseUrl}/webhooks/stripe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'stripe-signature': signStripe(deFailBody, tsSec, fakeStripeWebhook),
      },
      body: deFailBody,
    });
    assert.equal(deFailWh.status, 200);
    assert.equal(((await deFailWh.json()).data as PaymentWebhookResultDto).orderStatus, 'PAYMENT_FAILED');

    const deExpOrder = await createOrder(deToken, deItemId, 'k_5c_de_exp');
    const deExpPay = (
      await api('POST', `/public/qr/${deToken}/orders/${deExpOrder.id}/payment-session`, {})
    ).json.data as PaymentSessionCreatedDto;
    const expSess = mockSessions.get(deExpPay.providerOrderId)!;
    expSess.status = 'expired';
    const verifyExp = await api('POST', `/public/qr/${deToken}/orders/${deExpOrder.id}/verify-payment`, {});
    assert.equal(verifyExp.status, 200);
    assert.equal((verifyExp.json.data as PaymentReconcileResultDto).order.status, 'PAYMENT_EXPIRED');

    // Audit logs contain zero Stripe secret keys or webhook secrets
    const auditRes = await api('GET', '/restaurant/audit-logs?limit=25', undefined, usSession);
    assert.equal(auditRes.status, 200);
    const auditText = JSON.stringify(auditRes.json.data as AuditLogDto[]);
    assert.equal(auditText.includes(fakeStripeSecret), false);
    assert.equal(auditText.includes(fakeStripeWebhook), false);

    // Cashfree webhook route remains intact
    const cfTs = String(Date.now());
    const cfRaw = JSON.stringify({ type: 'PAYMENT_SUCCESS_WEBHOOK', data: { order: { order_id: 'bf_cf_5c_check' } } });
    const cfRes = await fetch(`${baseUrl}/webhooks/cashfree`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-webhook-timestamp': cfTs,
        'x-webhook-signature': signCashfree(cfRaw, cfTs, fakeCfSecret),
      },
      body: cfRaw,
    });
    assert.equal(cfRes.status, 200);
    assert.equal(((await cfRes.json()).data as PaymentWebhookResultDto).processingStatus, 'UNMATCHED');

    // US owner sees verified STRIPE payment record
    const usList = await api('GET', `/orders/${usOrder.id}/payments`, undefined, usSession);
    assert.equal(usList.status, 200);
    const payments = usList.json.data as PaymentRecordDto[];
    assert.equal(payments[0].provider, 'STRIPE');
    assert.equal(payments[0].status, 'PAID');
  });
});
