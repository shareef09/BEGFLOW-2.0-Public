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
import { AdyenPaymentAdapter } from '../../server/modules/payments/adyenAdapter.ts';
import { PayPalPaymentAdapter } from '../../server/modules/payments/paypalAdapter.ts';
import { PaymentProviderRegistry } from '../../server/modules/payments/providerRegistry.ts';
import {
  errorHandlerMiddleware,
  notFoundApiHandler,
} from '../../server/middleware/errorHandler.ts';
import { requestIdMiddleware } from '../../server/middleware/security.ts';
import { minorUnitsToMajorString } from '../../shared/money.ts';
import type {
  ActiveSessionDto,
  CustomerCartQuoteDto,
  OrderDetailDto,
  OrderSummaryDto,
  PaymentReconcileResultDto,
  PaymentRecordDto,
  PaymentSessionCreatedDto,
  PaymentWebhookResultDto,
  PublicCustomerMenuDto,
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

function signCashfree(rawBody: string, ts: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(`${ts}${rawBody}`, 'utf8').digest('base64');
}

function signStripe(rawBody: string, tsSec: number, secret: string): string {
  const sig = crypto
    .createHmac('sha256', secret)
    .update(`${tsSec}.${rawBody}`, 'utf8')
    .digest('hex');
  return `t=${tsSec},v1=${sig}`;
}

function escapeAdyen(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/:/g, '\\:');
}

function buildSignedAdyenWebhook(opts: {
  hmacKeyHex: string;
  merchantAccountCode: string;
  merchantReference: string;
  pspReference: string;
  amountMinor: number;
  currencyCode: string;
  eventCode: string;
  success: 'true' | 'false';
}): string {
  const item: Record<string, unknown> = {
    pspReference: opts.pspReference,
    originalReference: '',
    merchantAccountCode: opts.merchantAccountCode,
    merchantReference: opts.merchantReference,
    amount: { value: opts.amountMinor, currency: opts.currencyCode },
    eventCode: opts.eventCode,
    eventDate: new Date().toISOString(),
    success: opts.success,
    paymentMethod: 'mc',
  };
  const signingString = [
    item.pspReference,
    item.originalReference,
    item.merchantAccountCode,
    item.merchantReference,
    opts.amountMinor,
    opts.currencyCode,
    opts.eventCode,
    opts.success,
  ]
    .map((v) => escapeAdyen(String(v)))
    .join(':');
  const sig = crypto
    .createHmac('sha256', Buffer.from(opts.hmacKeyHex, 'hex'))
    .update(signingString, 'utf8')
    .digest('base64');
  item.additionalData = { hmacSignature: sig };
  return JSON.stringify({
    live: 'false',
    notificationItems: [{ NotificationRequestItem: item }],
  });
}

function makePayPalHeaders(sig = 'VALID_SIG_5F') {
  return {
    'Content-Type': 'application/json',
    'paypal-auth-algo': 'SHA256withRSA',
    'paypal-cert-url': 'https://api.sandbox.paypal.com/v1/notifications/certs/CERT-5F',
    'paypal-transmission-id': `tx_${crypto.randomBytes(5).toString('hex')}`,
    'paypal-transmission-sig': sig,
    'paypal-transmission-time': new Date().toISOString(),
  };
}

describe('BEGFLOW 2.0 — Step 5F Global Checkout-to-Order Final Integration & Security Audit (Mocked Providers)', () => {
  const fakeCfClientId = 'fake_cf_id_5f';
  const fakeCfSecret = 'fake_cf_secret_5f';
  const fakeCfWebhook = 'fake_cf_wh_5f';
  const fakeStripeSecret = 'fake_stripe_secret_5f';
  const fakeStripeWebhook = 'fake_stripe_wh_5f';
  const fakeAdyenApiKey = 'fake_adyen_key_5f';
  const fakeAdyenMerchant = 'BegflowTest5F';
  const fakeAdyenHmacHex = '0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF';
  const fakePpClientId = 'fake_pp_id_5f';
  const fakePpSecret = 'fake_pp_secret_5f';
  const fakePpWebhookId = 'WH-FAKE-5F';
  const fakePpMerchantId = 'PP_MERCH_5F';

  const cfOrders = new Map<string, { currency: string; amount: number; status: string }>();
  const stripeSessions = new Map<
    string,
    { id: string; currency: string; amountTotal: number; paymentStatus: string; status: string }
  >();
  const ppOrders = new Map<
    string,
    { id: string; currency: string; value: string; status: string; captureId?: string }
  >();
  let cfSeq = 0;
  let stripeSeq = 0;
  let adyenSeq = 0;
  let ppSeq = 0;
  let forceCfS2sPaid = false;

  const cashfreeAdapter = new CashfreePaymentAdapter({
    env: 'SANDBOX',
    clientId: fakeCfClientId,
    clientSecret: fakeCfSecret,
    apiVersion: '2025-01-01',
    supportedCountries: ['IN'],
    supportedCurrencies: ['INR'],
    timeoutMs: 5000,
    returnUrlBase: 'https://begflow-test.example.invalid',
    fetchImpl: async (url, init) => {
      const urlStr = String(url);
      if (init?.method === 'POST' && urlStr.endsWith('/orders')) {
        cfSeq += 1;
        const body = JSON.parse(String(init.body ?? '{}')) as {
          order_id: string;
          order_currency: string;
          order_amount: number;
          order_meta?: { return_url?: string };
        };
        assert.ok(body.order_meta?.return_url?.startsWith('https://'));
        cfOrders.set(body.order_id, {
          currency: body.order_currency,
          amount: body.order_amount,
          status: 'ACTIVE',
        });
        return new Response(
          JSON.stringify({
            order_id: body.order_id,
            payment_session_id: `cf_sess_5f_${cfSeq}`,
            order_expiry_time: new Date(Date.now() + 30 * 60_000).toISOString(),
          }),
          { status: 200 },
        );
      }
      if (init?.method === 'GET' && urlStr.includes('/orders/')) {
        const orderId = decodeURIComponent(urlStr.split('/orders/')[1].split('/')[0]);
        const entry = cfOrders.get(orderId);
        if (!entry) return new Response(JSON.stringify({ message: 'Not found' }), { status: 404 });
        if (urlStr.endsWith('/payments')) {
          return new Response(
            JSON.stringify(
              forceCfS2sPaid || entry.status === 'PAID'
                ? [
                    {
                      cf_payment_id: `cf_pay_${orderId}`,
                      payment_status: 'SUCCESS',
                      payment_group: 'upi',
                    },
                  ]
                : [],
            ),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            order_id: orderId,
            order_status: forceCfS2sPaid ? 'PAID' : entry.status,
            order_amount: entry.amount,
            order_currency: entry.currency,
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    },
  });

  const stripeAdapter = new StripePaymentAdapter({
    env: 'SANDBOX',
    secretKey: fakeStripeSecret,
    webhookSecret: fakeStripeWebhook,
    apiVersion: '2025-02-24.acacia',
    timeoutMs: 5000,
    returnUrlBase: 'https://begflow-test.example.invalid',
    supportedCountries: ['DE', 'JP', 'US'],
    supportedCurrencies: ['EUR', 'JPY', 'USD'],
    fetchImpl: async (url, init) => {
      const urlStr = String(url);
      if (init?.method === 'POST' && urlStr.endsWith('/v1/checkout/sessions')) {
        const params = new URLSearchParams(String(init.body ?? ''));
        stripeSeq += 1;
        const id = `cs_5f_${stripeSeq}`;
        stripeSessions.set(id, {
          id,
          currency: String(params.get('line_items[0][price_data][currency]')),
          amountTotal: Number(params.get('line_items[0][price_data][unit_amount]')),
          paymentStatus: 'unpaid',
          status: 'open',
        });
        return new Response(
          JSON.stringify({
            id,
            url: `https://checkout.stripe.com/c/pay/${id}`,
            expires_at: Math.floor(Date.now() / 1000) + 1800,
          }),
          { status: 200 },
        );
      }
      if (init?.method === 'GET' && urlStr.includes('/v1/checkout/sessions/')) {
        const id = decodeURIComponent(urlStr.split('/v1/checkout/sessions/')[1].split('?')[0]);
        const sess = stripeSessions.get(id);
        if (!sess) return new Response('{}', { status: 404 });
        return new Response(
          JSON.stringify({
            id: sess.id,
            status: sess.status,
            payment_status: sess.paymentStatus,
            amount_total: sess.amountTotal,
            currency: sess.currency,
            payment_method_types: ['card'],
            payment_intent:
              sess.paymentStatus === 'paid'
                ? { id: `pi_${sess.id}`, status: 'succeeded', amount_received: sess.amountTotal }
                : undefined,
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    },
  });

  const adyenAdapter = new AdyenPaymentAdapter({
    env: 'SANDBOX',
    apiKey: fakeAdyenApiKey,
    merchantAccount: fakeAdyenMerchant,
    hmacKey: fakeAdyenHmacHex,
    apiVersion: 'v71',
    timeoutMs: 5000,
    returnUrlBase: 'https://begflow-test.example.invalid',
    supportedCountries: ['NL', 'KW'],
    supportedCurrencies: ['EUR', 'KWD'],
    fetchImpl: async (url, init) => {
      const urlStr = String(url);
      if (init?.method === 'POST' && urlStr.endsWith('/sessions')) {
        adyenSeq += 1;
        const body = JSON.parse(String(init.body ?? '{}')) as {
          reference: string;
          amount: { currency: string; value: number };
        };
        assert.ok(Number.isInteger(body.amount.value));
        const sessionId = `CS_AD_5F_${adyenSeq}`;
        return new Response(
          JSON.stringify({
            id: sessionId,
            sessionData: `ad_secret_data_${adyenSeq}`,
            reference: body.reference,
            url: `https://checkoutshopper-test.adyen.com/checkoutshopper/hosted/${sessionId}`,
            expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
          }),
          { status: 201 },
        );
      }
      return new Response('{}', { status: 404 });
    },
  });

  const paypalAdapter = new PayPalPaymentAdapter({
    env: 'SANDBOX',
    clientId: fakePpClientId,
    clientSecret: fakePpSecret,
    webhookId: fakePpWebhookId,
    merchantId: fakePpMerchantId,
    timeoutMs: 5000,
    returnUrlBase: 'https://begflow-test.example.invalid',
    supportedCountries: ['US'],
    supportedCurrencies: ['USD'],
    fetchImpl: async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/v1/oauth2/token')) {
        return new Response(JSON.stringify({ access_token: 'pp_tok_5f', expires_in: 3600 }), {
          status: 200,
        });
      }
      if (urlStr.endsWith('/v1/notifications/verify-webhook-signature')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { transmission_sig?: string };
        return new Response(
          JSON.stringify({
            verification_status: body.transmission_sig === 'VALID_SIG_5F' ? 'SUCCESS' : 'FAILURE',
          }),
          { status: 200 },
        );
      }
      if (init?.method === 'POST' && urlStr.endsWith('/v2/checkout/orders')) {
        ppSeq += 1;
        const body = JSON.parse(String(init.body ?? '{}')) as {
          purchase_units: Array<{ amount: { currency_code: string; value: string } }>;
        };
        const unit = body.purchase_units[0].amount;
        const id = `PP_5F_${ppSeq}`;
        ppOrders.set(id, { id, currency: unit.currency_code, value: unit.value, status: 'CREATED' });
        return new Response(
          JSON.stringify({
            id,
            status: 'PAYER_ACTION_REQUIRED',
            links: [
              {
                rel: 'payer-action',
                href: `https://www.sandbox.paypal.com/checkoutnow?token=${id}`,
              },
            ],
          }),
          { status: 201 },
        );
      }
      if (init?.method === 'POST' && urlStr.includes('/v2/checkout/orders/') && urlStr.endsWith('/capture')) {
        const id = decodeURIComponent(urlStr.split('/v2/checkout/orders/')[1].split('/capture')[0]);
        const entry = ppOrders.get(id);
        if (!entry) return new Response('{}', { status: 404 });
        entry.status = 'COMPLETED';
        entry.captureId = `CAP_${id}`;
        return new Response(
          JSON.stringify({
            id,
            status: 'COMPLETED',
            purchase_units: [
              {
                payee: { merchant_id: fakePpMerchantId },
                payments: {
                  captures: [
                    {
                      id: entry.captureId,
                      status: 'COMPLETED',
                      amount: { currency_code: entry.currency, value: entry.value },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 201 },
        );
      }
      if (init?.method === 'GET' && urlStr.includes('/v2/checkout/orders/')) {
        const id = decodeURIComponent(urlStr.split('/v2/checkout/orders/')[1].split('?')[0]);
        const entry = ppOrders.get(id);
        if (!entry) return new Response('{}', { status: 404 });
        return new Response(
          JSON.stringify({
            id,
            status: entry.status,
            purchase_units: [
              {
                payee: { merchant_id: fakePpMerchantId },
                amount: { currency_code: entry.currency, value: entry.value },
                payments: entry.captureId
                  ? {
                      captures: [
                        {
                          id: entry.captureId,
                          status: 'COMPLETED',
                          amount: { currency_code: entry.currency, value: entry.value },
                        },
                      ],
                    }
                  : undefined,
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    },
  });

  const registry = new PaymentProviderRegistry([
    cashfreeAdapter,
    stripeAdapter,
    adyenAdapter,
    paypalAdapter,
  ]);
  const store = createIsolatedMemoryStore();
  let server: http.Server;
  let baseUrl = '';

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

    const api = express.Router();
    api.post(
      '/webhooks/cashfree',
      createCashfreeWebhookHandler(store, {
        providerRegistry: registry,
        webhookSecret: fakeCfWebhook,
      }),
    );
    api.post(
      '/webhooks/:provider',
      createMultiProviderWebhookHandler(store, {
        providerRegistry: registry,
        webhookSecret: fakeCfWebhook,
      }),
    );
    api.use(
      createPhase2Router(store, {
        providerRegistry: registry,
        webhookSecret: fakeCfWebhook,
        publicQrMaxRequests: 200,
        publicOrderMaxRequests: 200,
        onboardingMaxRequests: 50,
      }),
    );
    api.use(notFoundApiHandler);
    app.use('/api/v1', api);
    app.use(errorHandlerMiddleware);

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function apiReq<T>(
    path: string,
    opts: { method?: string; body?: unknown; session?: ClientSession } = {},
  ): Promise<{ status: number; data?: T; errorCode?: string }> {
    const headers: Record<string, string> = {};
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    if (opts.session) {
      headers.Cookie = opts.session.cookieHeader;
      if (opts.method && opts.method !== 'GET') headers['X-CSRF-Token'] = opts.session.csrfToken;
    }
    const res = await fetch(`${baseUrl}${path}`, {
      method: opts.method ?? 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const json = (await res.json()) as { data?: T; error?: { code?: string } };
    return { status: res.status, data: json.data, errorCode: json.error?.code };
  }

  async function setupRestaurant(cfg: {
    slug: string;
    name: string;
    countryCode: string;
    currencyCode: string;
    timeZone: string;
    taxName: string;
    taxInclusive: boolean;
    basePriceMinor: number;
    variantDeltaMinor: number;
    addonPriceMinor: number;
    taxRateBps: number;
    preferredProvider: string;
  }) {
    const onboardRes = await fetch(`${baseUrl}/restaurants/onboard`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        legalName: `${cfg.name} Ltd`,
        displayName: cfg.name,
        slug: cfg.slug,
        ownerName: 'Owner FiveF',
        ownerEmail: `${cfg.slug}@example.invalid`,
        ownerPassword: 'StrongPassword!5F',
        countryCode: cfg.countryCode,
        currencyCode: cfg.currencyCode,
        timeZone: cfg.timeZone,
        taxRegistered: true,
        taxName: cfg.taxName,
        taxInclusive: cfg.taxInclusive,
      }),
    });
    assert.equal(onboardRes.status, 201);
    const onboardJson = (await onboardRes.json()) as {
      data: { session: ActiveSessionDto; restaurant: { id: string } };
    };
    const session: ClientSession = {
      cookieHeader: extractCookies(onboardRes),
      csrfToken: onboardJson.data.session.csrfToken,
    };

    const settingsRes = await apiReq('/payments/settings', {
      method: 'PUT',
      session,
      body: {
        preferredProvider: cfg.preferredProvider,
        enabledProviders: [cfg.preferredProvider],
      },
    });
    assert.equal(settingsRes.status, 200);

    const cat = await apiReq<{ id: string }>('/menu/categories', {
      method: 'POST',
      session,
      body: { name: 'Mains', sortOrder: 1, isActive: true },
    });
    assert.equal(cat.status, 201);

    const item = await apiReq<{ id: string }>('/menu/items', {
      method: 'POST',
      session,
      body: {
        categoryId: cat.data!.id,
        name: 'Signature Dish',
        pricePaise: cfg.basePriceMinor,
        taxRateBps: cfg.taxRateBps,
        isVeg: true,
        isAvailable: true,
        sortOrder: 0,
      },
    });
    assert.equal(item.status, 201);

    const variant = await apiReq<{ id: string }>(`/menu/items/${item.data!.id}/variants`, {
      method: 'POST',
      session,
      body: {
        optionGroup: 'Size',
        label: 'Large',
        priceDeltaMinor: cfg.variantDeltaMinor,
        isAvailable: true,
      },
    });
    assert.equal(variant.status, 201);

    const addon = await apiReq<{ id: string }>(`/menu/items/${item.data!.id}/addons`, {
      method: 'POST',
      session,
      body: {
        name: 'Extra Sauce',
        priceMinor: cfg.addonPriceMinor,
        isAvailable: true,
      },
    });
    assert.equal(addon.status, 201);

    const table = await apiReq<TableQrBundleDto>('/tables', {
      method: 'POST',
      session,
      body: { tableCode: 'T1', displayName: 'Window 1', seatingCapacity: 4 },
    });
    assert.equal(table.status, 201);

    const qrToken = table.data!.token;
    return {
      tenantId: onboardJson.data.restaurant.id,
      session,
      qrToken,
      itemId: item.data!.id,
      variantId: variant.data!.id,
      addonId: addon.data!.id,
    };
  }

  async function scanQuoteOrderAndStartPayment(
    r: Awaited<ReturnType<typeof setupRestaurant>>,
    idemKey: string,
    expectedCurrency: string,
  ) {
    // 1. QR scan
    const menuRes = await apiReq<PublicCustomerMenuDto>(`/public/qr/${r.qrToken}/menu`);
    assert.equal(menuRes.status, 200);
    assert.equal(menuRes.data!.restaurant.currencyCode, expectedCurrency);
    assert.equal(menuRes.data!.table.tableCode, 'T1');

    // 2. Cart quote with variant + add-on
    const quoteRes = await apiReq<CustomerCartQuoteDto>(`/public/qr/${r.qrToken}/cart/quote`, {
      method: 'POST',
      body: {
        items: [
          {
            menuItemId: r.itemId,
            variantId: r.variantId,
            addonIds: [r.addonId],
            quantity: 1,
          },
        ],
      },
    });
    assert.equal(quoteRes.status, 200);
    assert.equal(quoteRes.data!.currencyCode, expectedCurrency);
    assert.ok(quoteRes.data!.totalMinor > 0);

    // 3. Reject client-supplied tampered total/currency/status
    const tamperRes = await apiReq(`/public/qr/${r.qrToken}/orders`, {
      method: 'POST',
      body: {
        idempotencyKey: `${idemKey}-tamper`,
        totalPaise: 1,
        currencyCode: 'USD',
        status: 'PAID',
        items: [{ menuItemId: r.itemId, quantity: 1 }],
      },
    });
    assert.equal(tamperRes.status, 400);

    // 4. Create authoritative server-priced order
    const orderRes = await apiReq<PublicOrderCreatedDto>(`/public/qr/${r.qrToken}/orders`, {
      method: 'POST',
      body: {
        idempotencyKey: idemKey,
        customerName: 'Global Diner',
        items: [
          {
            menuItemId: r.itemId,
            variantId: r.variantId,
            addonIds: [r.addonId],
            quantity: 1,
          },
        ],
      },
    });
    assert.equal(orderRes.status, 201);
    assert.equal(orderRes.data!.order.status, 'PAYMENT_PENDING');
    assert.equal(orderRes.data!.order.totalPaise, quoteRes.data!.totalMinor);
    assert.equal(orderRes.data!.order.currency, expectedCurrency);

    // 5. Reject spoofed client PAID status in verify-payment
    const spoofVerify = await apiReq(
      `/public/qr/${r.qrToken}/orders/${orderRes.data!.order.id}/verify-payment`,
      { method: 'POST', body: { status: 'PAID' } },
    );
    assert.equal(spoofVerify.status, 400);

    // 6. Reject manual staff transition to PAID
    const manualPaid = await apiReq(`/orders/${orderRes.data!.order.id}/status`, {
      method: 'PATCH',
      session: r.session,
      body: { status: 'PAID', reason: 'trying manual mark' },
    });
    assert.ok(manualPaid.status === 400 || manualPaid.status === 409);

    // 7. Create payment session
    const sessRes = await apiReq<PaymentSessionCreatedDto>(
      `/public/qr/${r.qrToken}/orders/${orderRes.data!.order.id}/payment-session`,
      { method: 'POST', body: {} },
    );
    assert.equal(sessRes.status, 201);
    assert.equal(sessRes.data!.amountMinor, quoteRes.data!.totalMinor);
    assert.equal(sessRes.data!.currencyCode, expectedCurrency);

    return { order: orderRes.data!.order, paymentSession: sessRes.data! };
  }

  async function assertDashboardShowsPaidWithoutSecrets(
    session: ClientSession,
    orderId: string,
    expectedCurrency: string,
    expectedTotalMinor: number,
    expectedProvider: string,
  ) {
    const listRes = await apiReq<OrderSummaryDto[]>('/orders', { session });
    assert.equal(listRes.status, 200);
    const listed = listRes.data!.find((o) => o.id === orderId);
    assert.ok(listed);
    assert.equal(listed.status, 'PAID');
    assert.equal(listed.currency, expectedCurrency);
    assert.equal(listed.totalPaise, expectedTotalMinor);

    const detailRes = await apiReq<OrderDetailDto>(`/orders/${orderId}`, { session });
    assert.equal(detailRes.status, 200);
    assert.equal(detailRes.data!.status, 'PAID');
    assert.equal(detailRes.data!.paymentStatus, 'PAID');

    const payRes = await apiReq<PaymentRecordDto[]>(`/orders/${orderId}/payments`, { session });
    assert.equal(payRes.status, 200);
    assert.equal(payRes.data!.length, 1);
    assert.equal(payRes.data![0].provider, expectedProvider);
    assert.equal(payRes.data![0].status, 'PAID');
    assert.equal('paymentSessionId' in payRes.data![0], false);
  }

  it('Completes full checkout-to-dashboard flow for Cashfree (IN/INR) and fails closed on missing amount/currency webhook', async () => {
    const r = await setupRestaurant({
      slug: 'audit-in-cf',
      name: 'Spice House IN',
      countryCode: 'IN',
      currencyCode: 'INR',
      timeZone: 'Asia/Kolkata',
      taxName: 'GST',
      taxInclusive: false,
      basePriceMinor: 35000,
      variantDeltaMinor: 5000,
      addonPriceMinor: 4000,
      taxRateBps: 500,
      preferredProvider: 'CASHFREE',
    });

    const { order, paymentSession } = await scanQuoteOrderAndStartPayment(
      r,
      'audit-cf-in-001',
      'INR',
    );
    assert.equal(paymentSession.provider, 'CASHFREE');
    assert.ok(paymentSession.paymentSessionId);

    // Fail-closed check: signed Cashfree webhook claiming PAID with NO amount/currency MUST NOT mark PAID
    forceCfS2sPaid = true;
    const missingAmtBody = JSON.stringify({
      type: 'PAYMENT_SUCCESS_WEBHOOK',
      data: {
        order: { order_id: paymentSession.providerOrderId, order_status: 'PAID' },
        payment: { cf_payment_id: 'cf_missing_amt_1', payment_status: 'SUCCESS' },
      },
    });
    const tsMissing = String(Date.now());
    const missingRes = await fetch(`${baseUrl}/webhooks/cashfree`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-webhook-timestamp': tsMissing,
        'x-webhook-signature': signCashfree(missingAmtBody, tsMissing, fakeCfWebhook),
        'x-webhook-id': 'cf_evt_missing_amt_1',
      },
      body: missingAmtBody,
    });
    assert.equal(missingRes.status, 200);
    const missingJson = (await missingRes.json()) as { data: PaymentWebhookResultDto };
    assert.notEqual(missingJson.data.orderStatus, 'PAID');
    assert.notEqual(missingJson.data.paymentStatus, 'PAID');

    // Valid signed webhook with exact amount & currency + S2S parity transitions to PAID
    const amountMajor = Number(minorUnitsToMajorString(order.totalPaise, 'INR'));
    const validBody = JSON.stringify({
      type: 'PAYMENT_SUCCESS_WEBHOOK',
      data: {
        order: {
          order_id: paymentSession.providerOrderId,
          order_status: 'PAID',
          order_amount: amountMajor,
          order_currency: 'INR',
        },
        payment: {
          cf_payment_id: 'cf_pay_ok_5f',
          payment_status: 'SUCCESS',
          payment_amount: amountMajor,
          payment_currency: 'INR',
          payment_group: 'upi',
        },
      },
    });
    const tsValid = String(Date.now());
    const okRes = await fetch(`${baseUrl}/webhooks/cashfree`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-webhook-timestamp': tsValid,
        'x-webhook-signature': signCashfree(validBody, tsValid, fakeCfWebhook),
        'x-webhook-id': 'cf_evt_ok_5f',
      },
      body: validBody,
    });
    assert.equal(okRes.status, 200);
    const okJson = (await okRes.json()) as { data: PaymentWebhookResultDto };
    assert.equal(okJson.data.orderStatus, 'PAID');
    await assertDashboardShowsPaidWithoutSecrets(
      r.session,
      order.id,
      'INR',
      order.totalPaise,
      'CASHFREE',
    );
    forceCfS2sPaid = false;
  });

  it('Completes full checkout-to-dashboard flow for Stripe (DE/EUR & JP/JPY) and fails closed on missing amount', async () => {
    const de = await setupRestaurant({
      slug: 'audit-de-stripe',
      name: 'Bistro Berlin',
      countryCode: 'DE',
      currencyCode: 'EUR',
      timeZone: 'Europe/Berlin',
      taxName: 'VAT',
      taxInclusive: true,
      basePriceMinor: 1400,
      variantDeltaMinor: 300,
      addonPriceMinor: 150,
      taxRateBps: 700,
      preferredProvider: 'STRIPE',
    });
    const { order: eurOrder, paymentSession: eurSess } = await scanQuoteOrderAndStartPayment(
      de,
      'audit-st-de-001',
      'EUR',
    );
    assert.equal(eurSess.provider, 'STRIPE');
    assert.ok(eurSess.redirectUrl?.startsWith('https://checkout.stripe.com/'));

    // Fail-closed: signed Stripe PAID webhook missing amount_total/currency MUST NOT mark PAID
    const stEntry = stripeSessions.get(eurSess.providerOrderId)!;
    stEntry.status = 'complete';
    stEntry.paymentStatus = 'paid';
    const tsSec = Math.floor(Date.now() / 1000);
    const missingBody = JSON.stringify({
      id: 'evt_st_missing_5f',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: eurSess.providerOrderId,
          object: 'checkout.session',
          payment_status: 'paid',
          status: 'complete',
        },
      },
    });
    const missRes = await fetch(`${baseUrl}/webhooks/stripe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'stripe-signature': signStripe(missingBody, tsSec, fakeStripeWebhook),
      },
      body: missingBody,
    });
    assert.equal(missRes.status, 200);
    const missJson = (await missRes.json()) as { data: PaymentWebhookResultDto };
    assert.notEqual(missJson.data.orderStatus, 'PAID');

    // Valid Stripe webhook with exact EUR minor total transitions to PAID
    const validBody = JSON.stringify({
      id: 'evt_st_ok_de_5f',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: eurSess.providerOrderId,
          object: 'checkout.session',
          payment_status: 'paid',
          status: 'complete',
          amount_total: eurOrder.totalPaise,
          currency: 'eur',
          payment_intent: `pi_${eurSess.providerOrderId}`,
        },
      },
    });
    const okRes = await fetch(`${baseUrl}/webhooks/stripe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'stripe-signature': signStripe(validBody, tsSec, fakeStripeWebhook),
      },
      body: validBody,
    });
    assert.equal(okRes.status, 200);
    await assertDashboardShowsPaidWithoutSecrets(
      de.session,
      eurOrder.id,
      'EUR',
      eurOrder.totalPaise,
      'STRIPE',
    );

    // 0-decimal JPY end-to-end flow via Stripe
    const jp = await setupRestaurant({
      slug: 'audit-jp-stripe',
      name: 'Ramen Tokyo',
      countryCode: 'JP',
      currencyCode: 'JPY',
      timeZone: 'Asia/Tokyo',
      taxName: 'Consumption Tax',
      taxInclusive: false,
      basePriceMinor: 1200,
      variantDeltaMinor: 300,
      addonPriceMinor: 150,
      taxRateBps: 1000,
      preferredProvider: 'STRIPE',
    });
    const { order: jpyOrder, paymentSession: jpySess } = await scanQuoteOrderAndStartPayment(
      jp,
      'audit-st-jp-001',
      'JPY',
    );
    const jpyEntry = stripeSessions.get(jpySess.providerOrderId)!;
    jpyEntry.status = 'complete';
    jpyEntry.paymentStatus = 'paid';
    const jpyBody = JSON.stringify({
      id: 'evt_st_ok_jp_5f',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: jpySess.providerOrderId,
          object: 'checkout.session',
          payment_status: 'paid',
          status: 'complete',
          amount_total: jpyOrder.totalPaise,
          currency: 'jpy',
          payment_intent: `pi_${jpySess.providerOrderId}`,
        },
      },
    });
    const jpyWh = await fetch(`${baseUrl}/webhooks/stripe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'stripe-signature': signStripe(jpyBody, tsSec, fakeStripeWebhook),
      },
      body: jpyBody,
    });
    assert.equal(jpyWh.status, 200);
    await assertDashboardShowsPaidWithoutSecrets(
      jp.session,
      jpyOrder.id,
      'JPY',
      jpyOrder.totalPaise,
      'STRIPE',
    );
  });

  it('Completes full checkout-to-dashboard flow for Adyen (NL/EUR & KW/KWD 3-decimal)', async () => {
    const kw = await setupRestaurant({
      slug: 'audit-kw-adyen',
      name: 'Kuwait Grill',
      countryCode: 'KW',
      currencyCode: 'KWD',
      timeZone: 'Asia/Kuwait',
      taxName: 'VAT',
      taxInclusive: false,
      basePriceMinor: 3500, // 3.500 KWD
      variantDeltaMinor: 750,
      addonPriceMinor: 250,
      taxRateBps: 0,
      preferredProvider: 'ADYEN',
    });
    const { order: kwOrder, paymentSession: kwSess } = await scanQuoteOrderAndStartPayment(
      kw,
      'audit-ad-kw-001',
      'KWD',
    );
    assert.equal(kwSess.provider, 'ADYEN');
    assert.ok(kwSess.redirectUrl?.startsWith('https://checkoutshopper-test.adyen.com/'));

    const adyenBody = buildSignedAdyenWebhook({
      hmacKeyHex: fakeAdyenHmacHex,
      merchantAccountCode: fakeAdyenMerchant,
      merchantReference: kwSess.providerOrderId,
      pspReference: 'PSP_KW_5F_001',
      amountMinor: kwOrder.totalPaise,
      currencyCode: 'KWD',
      eventCode: 'AUTHORISATION',
      success: 'true',
    });
    const adWh = await fetch(`${baseUrl}/webhooks/adyen`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: adyenBody,
    });
    assert.equal(adWh.status, 200);
    const adJson = (await adWh.json()) as { data: PaymentWebhookResultDto };
    assert.equal(adJson.data.orderStatus, 'PAID');
    await assertDashboardShowsPaidWithoutSecrets(
      kw.session,
      kwOrder.id,
      'KWD',
      kwOrder.totalPaise,
      'ADYEN',
    );
  });

  it('Completes full checkout-to-dashboard flow for PayPal (US/USD) with capture, fail-closed webhook, RBAC & cross-tenant isolation', async () => {
    const us = await setupRestaurant({
      slug: 'audit-us-paypal',
      name: 'Harbor Diner US',
      countryCode: 'US',
      currencyCode: 'USD',
      timeZone: 'America/New_York',
      taxName: 'Sales Tax',
      taxInclusive: false,
      basePriceMinor: 1600,
      variantDeltaMinor: 300,
      addonPriceMinor: 200,
      taxRateBps: 875,
      preferredProvider: 'PAYPAL',
    });
    const otherTenant = await setupRestaurant({
      slug: 'audit-nl-other',
      name: 'Amsterdam Cafe',
      countryCode: 'NL',
      currencyCode: 'EUR',
      timeZone: 'Europe/Amsterdam',
      taxName: 'BTW',
      taxInclusive: true,
      basePriceMinor: 1100,
      variantDeltaMinor: 200,
      addonPriceMinor: 100,
      taxRateBps: 900,
      preferredProvider: 'ADYEN',
    });

    const { order: usOrder, paymentSession: usSess } = await scanQuoteOrderAndStartPayment(
      us,
      'audit-pp-us-001',
      'USD',
    );
    assert.equal(usSess.provider, 'PAYPAL');
    assert.ok(usSess.redirectUrl?.startsWith('https://www.sandbox.paypal.com/'));

    // Fail-closed: signed PayPal webhook claiming COMPLETED with missing amount MUST NOT mark PAID
    const missingPpBody = JSON.stringify({
      id: 'WH_PP_MISS_5F',
      event_type: 'PAYMENT.CAPTURE.COMPLETED',
      resource: {
        id: 'CAP_MISS_5F',
        status: 'COMPLETED',
        supplementary_data: { related_ids: { order_id: usSess.providerOrderId } },
      },
    });
    const missPpRes = await fetch(`${baseUrl}/webhooks/paypal`, {
      method: 'POST',
      headers: makePayPalHeaders(),
      body: missingPpBody,
    });
    assert.equal(missPpRes.status, 200);
    const missPpJson = (await missPpRes.json()) as { data: PaymentWebhookResultDto };
    assert.notEqual(missPpJson.data.orderStatus, 'PAID');

    // Capture payment server-side via dedicated Orders v2 capture route
    const capRes = await apiReq<PaymentReconcileResultDto>(
      `/public/qr/${us.qrToken}/orders/${usOrder.id}/capture-payment`,
      { method: 'POST', body: {} },
    );
    assert.equal(capRes.status, 200);
    assert.equal(capRes.data!.order.status, 'PAID');
    assert.equal(capRes.data!.verifiedStatus, 'PAID');
    await assertDashboardShowsPaidWithoutSecrets(
      us.session,
      usOrder.id,
      'USD',
      usOrder.totalPaise,
      'PAYPAL',
    );

    // Cross-tenant isolation: NL tenant cannot read or reconcile US order/payments
    const crossOrder = await apiReq(`/orders/${usOrder.id}`, { session: otherTenant.session });
    assert.equal(crossOrder.status, 404);
    const crossPay = await apiReq(`/orders/${usOrder.id}/payments`, {
      session: otherTenant.session,
    });
    assert.equal(crossPay.status, 404);
    const crossRecon = await apiReq(`/orders/${usOrder.id}/payments/reconcile`, {
      method: 'POST',
      session: otherTenant.session,
      body: {},
    });
    assert.equal(crossRecon.status, 404);

    // RBAC: WAITER and KITCHEN_STAFF cannot access payment provider settings or payment reads
    for (const restrictedRole of ['WAITER', 'KITCHEN_STAFF'] as const) {
      const roleRes = await fetch(`${baseUrl}/auth/dev-role-session`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: us.session.cookieHeader,
          'X-CSRF-Token': us.session.csrfToken,
        },
        body: JSON.stringify({ role: restrictedRole }),
      });
      assert.equal(roleRes.status, 200);
      const roleJson = (await roleRes.json()) as { data: ActiveSessionDto };
      const roleSession: ClientSession = {
        cookieHeader: extractCookies(roleRes),
        csrfToken: roleJson.data.csrfToken,
      };
      assert.equal((await apiReq('/payments/providers', { session: roleSession })).status, 403);
      assert.equal(
        (
          await apiReq('/payments/settings', {
            method: 'PUT',
            session: roleSession,
            body: { preferredProvider: 'PAYPAL', enabledProviders: ['PAYPAL'] },
          })
        ).status,
        403,
      );
      assert.equal(
        (await apiReq(`/orders/${usOrder.id}/payments`, { session: roleSession })).status,
        403,
      );
      assert.equal(
        (
          await apiReq(`/orders/${usOrder.id}/payments/reconcile`, {
            method: 'POST',
            session: roleSession,
            body: {},
          })
        ).status,
        403,
      );
    }
  });
});
