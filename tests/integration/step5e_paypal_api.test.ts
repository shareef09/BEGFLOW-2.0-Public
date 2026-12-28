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

function makePayPalHeaders(sig: string, opts?: { certUrl?: string; txTime?: string }) {
  return {
    'Content-Type': 'application/json',
    'paypal-auth-algo': 'SHA256withRSA',
    'paypal-cert-url':
      opts?.certUrl ?? 'https://api.sandbox.paypal.com/v1/notifications/certs/CERT-5E',
    'paypal-transmission-id': `tx_${crypto.randomBytes(4).toString('hex')}`,
    'paypal-transmission-sig': sig,
    'paypal-transmission-time': opts?.txTime ?? new Date().toISOString(),
  };
}

function signCashfree(rawBody: string, ts: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(`${ts}${rawBody}`, 'utf8').digest('base64');
}

function signStripe(rawBody: string, tsSec: number, secret: string): string {
  const sig = crypto.createHmac('sha256', secret).update(`${tsSec}.${rawBody}`, 'utf8').digest('hex');
  return `t=${tsSec},v1=${sig}`;
}

function signAdyen(item: Record<string, unknown>, hmacKeyHex: string): string {
  const amount = item.amount as Record<string, unknown>;
  const str = [
    item.pspReference ?? '',
    item.originalReference ?? '',
    item.merchantAccountCode ?? '',
    item.merchantReference ?? '',
    amount.value ?? '',
    amount.currency ?? '',
    item.eventCode ?? '',
    item.success ?? '',
  ]
    .map((v) => String(v).replace(/\\/g, '\\\\').replace(/:/g, '\\:'))
    .join(':');
  return crypto.createHmac('sha256', Buffer.from(hmacKeyHex, 'hex')).update(str, 'utf8').digest('base64');
}

describe('BEGFLOW 2.0 — Step 5E PayPal Adapter End-to-End API Integration Tests (Mocked PayPal HTTP)', () => {
  const fakePpClientId = 'fake_pp_client_id_5e_only';
  const fakePpSecret = 'fake_pp_client_secret_5e_only';
  const fakePpWebhookId = 'WH-FAKE-5E-ONLY';
  const fakePpMerchantId = 'PP_MERCH_5E';
  const fakeCfSecret = 'fake_cf_wh_5e_only';
  const fakeStripeWebhook = 'fake_stripe_wh_5e_only';
  const fakeAdyenHmacHex = '00112233445566778899AABBCCDDEEFF00112233445566778899AABBCCDDEEFF';

  const mockOrders = new Map<
    string,
    {
      id: string;
      status: string;
      currency: string;
      value: string;
      captureId?: string;
      captureStatus?: string;
    }
  >();
  let orderSeq = 0;

  const paypalAdapter = new PayPalPaymentAdapter({
    env: 'SANDBOX',
    clientId: fakePpClientId,
    clientSecret: fakePpSecret,
    webhookId: fakePpWebhookId,
    merchantId: fakePpMerchantId,
    returnUrlBase: 'https://begflow-test.example.invalid',
    supportedCountries: ['US', 'JP', 'KW', 'TW'],
    supportedCurrencies: ['USD', 'JPY', 'KWD', 'TWD'],
    fetchImpl: async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/v1/oauth2/token')) {
        return new Response(JSON.stringify({ access_token: 'pp_tok_5e', expires_in: 3600 }), {
          status: 200,
        });
      }
      if (urlStr.endsWith('/v1/notifications/verify-webhook-signature')) {
        const reqBody = JSON.parse(String(init?.body ?? '{}')) as { transmission_sig?: string };
        const valid = reqBody.transmission_sig === 'VALID_SIG_5E';
        return new Response(
          JSON.stringify({ verification_status: valid ? 'SUCCESS' : 'FAILURE' }),
          { status: 200 },
        );
      }
      if (init?.method === 'POST' && urlStr.endsWith('/v2/checkout/orders')) {
        const reqBody = JSON.parse(String(init.body ?? '{}')) as {
          purchase_units: Array<{ amount: { currency_code: string; value: string } }>;
        };
        orderSeq += 1;
        const id = `PP5E_${orderSeq}`;
        const amt = reqBody.purchase_units[0].amount;
        mockOrders.set(id, {
          id,
          status: 'PAYER_ACTION_REQUIRED',
          currency: amt.currency_code,
          value: amt.value,
        });
        return new Response(
          JSON.stringify({
            id,
            status: 'PAYER_ACTION_REQUIRED',
            links: [
              { rel: 'payer-action', href: `https://www.sandbox.paypal.com/checkoutnow?token=${id}` },
            ],
          }),
          { status: 201 },
        );
      }
      if (init?.method === 'POST' && urlStr.includes('/v2/checkout/orders/') && urlStr.endsWith('/capture')) {
        const id = decodeURIComponent(urlStr.split('/v2/checkout/orders/')[1].replace(/\/capture$/, ''));
        const rec = mockOrders.get(id);
        if (!rec) return new Response(JSON.stringify({ message: 'Not found' }), { status: 404 });
        rec.status = 'COMPLETED';
        rec.captureId = `CAP_${id}`;
        rec.captureStatus = 'COMPLETED';
        return new Response(
          JSON.stringify({
            id: rec.id,
            status: 'COMPLETED',
            purchase_units: [
              {
                payee: { merchant_id: fakePpMerchantId },
                payments: {
                  captures: [
                    {
                      id: rec.captureId,
                      status: 'COMPLETED',
                      amount: { currency_code: rec.currency, value: rec.value },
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
        const id = decodeURIComponent(urlStr.split('/v2/checkout/orders/')[1]);
        const rec = mockOrders.get(id);
        if (!rec) return new Response(JSON.stringify({ message: 'Not found' }), { status: 404 });
        return new Response(
          JSON.stringify({
            id: rec.id,
            status: rec.status,
            purchase_units: [
              {
                payee: { merchant_id: fakePpMerchantId },
                amount: { currency_code: rec.currency, value: rec.value },
                ...(rec.captureId
                  ? {
                      payments: {
                        captures: [
                          {
                            id: rec.captureId,
                            status: rec.captureStatus ?? 'COMPLETED',
                            amount: { currency_code: rec.currency, value: rec.value },
                          },
                        ],
                      },
                    }
                  : {}),
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ message: 'Unexpected URL' }), { status: 400 });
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
  const stripeAdapter = new StripePaymentAdapter({
    env: 'SANDBOX',
    secretKey: 'fake_stripe_key_5e',
    webhookSecret: fakeStripeWebhook,
    returnUrlBase: 'https://begflow-test.example.invalid',
    supportedCountries: ['DE'],
    supportedCurrencies: ['EUR'],
  });
  const adyenAdapter = new AdyenPaymentAdapter({
    env: 'SANDBOX',
    apiKey: 'fake_adyen_key_5e',
    merchantAccount: 'BegflowTest5E',
    hmacKey: fakeAdyenHmacHex,
    returnUrlBase: 'https://begflow-test.example.invalid',
    supportedCountries: ['NL'],
    supportedCurrencies: ['EUR'],
  });

  const registry = new PaymentProviderRegistry([
    cashfreeAdapter,
    stripeAdapter,
    adyenAdapter,
    paypalAdapter,
  ]);
  const store = createIsolatedMemoryStore();

  let server: http.Server;
  let baseUrl: string;
  let usSession: ClientSession;
  let inSession: ClientSession;
  let usToken: string;
  let jpToken: string;
  let kwToken: string;
  let twToken: string;
  let usItemId: string;
  let jpItemId: string;
  let kwItemId: string;
  let twBadItemId: string;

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
  }) {
    const res = await fetch(`${baseUrl}/restaurants/onboard`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug: opts.slug,
        legalName: `${opts.slug} Corp`,
        displayName: opts.slug,
        ownerName: 'Owner 5E',
        ownerEmail: opts.email,
        ownerPassword: 'StrongPassword!1234',
        countryCode: opts.countryCode,
        currencyCode: opts.currencyCode,
        timeZone: opts.timeZone,
        defaultTaxRateBps: 0,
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
        taxRateBps: 0,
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

    return { session, itemId, token };
  }

  async function createOrder(token: string, itemId: string, key: string): Promise<OrderDetailDto> {
    const res = await api('POST', `/public/qr/${token}/orders`, {
      idempotencyKey: key,
      customerName: 'Guest 5E',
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
        webhookSecrets: {
          PAYPAL: fakePpWebhookId,
          STRIPE: fakeStripeWebhook,
          ADYEN: fakeAdyenHmacHex,
          CASHFREE: fakeCfSecret,
        },
      }),
    );
    app.use(
      '/api/v1',
      createPhase2Router(store, {
        providerRegistry: registry,
        webhookSecret: fakeCfSecret,
        webhookSecrets: {
          PAYPAL: fakePpWebhookId,
          STRIPE: fakeStripeWebhook,
          ADYEN: fakeAdyenHmacHex,
          CASHFREE: fakeCfSecret,
        },
        publicOrderMaxRequests: 200,
      }),
    );
    app.use(notFoundApiHandler);
    app.use(errorHandlerMiddleware);

    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;

    const us = await onboardAndSeed({
      slug: 's5e-us-diner',
      email: 'us5e@example.com',
      countryCode: 'US',
      currencyCode: 'USD',
      timeZone: 'America/New_York',
      priceMinor: 1995,
    });
    usSession = us.session;
    usItemId = us.itemId;
    usToken = us.token;

    const jp = await onboardAndSeed({
      slug: 's5e-jp-sushi',
      email: 'jp5e@example.com',
      countryCode: 'JP',
      currencyCode: 'JPY',
      timeZone: 'Asia/Tokyo',
      priceMinor: 1500,
    });
    jpItemId = jp.itemId;
    jpToken = jp.token;

    const kw = await onboardAndSeed({
      slug: 's5e-kw-bistro',
      email: 'kw5e@example.com',
      countryCode: 'KW',
      currencyCode: 'KWD',
      timeZone: 'Asia/Kuwait',
      priceMinor: 2505,
    });
    kwItemId = kw.itemId;
    kwToken = kw.token;

    const tw = await onboardAndSeed({
      slug: 's5e-tw-tea',
      email: 'tw5e@example.com',
      countryCode: 'TW',
      currencyCode: 'TWD',
      timeZone: 'Asia/Taipei',
      priceMinor: 15050, // non-whole TWD fails PayPal zero-decimal precision check
    });
    twBadItemId = tw.itemId;
    twToken = tw.token;

    const india = await onboardAndSeed({
      slug: 's5e-in-kitchen',
      email: 'in5e@example.com',
      countryCode: 'IN',
      currencyCode: 'INR',
      timeZone: 'Asia/Kolkata',
      priceMinor: 21000,
    });
    inSession = india.session;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('creates and reuses PayPal Orders v2 sessions across 0-, 2-, and 3-decimal currencies (rejecting fractional TWD)', async () => {
    const usOrder = await createOrder(usToken, usItemId, 'k_5e_us_1');
    const createRes = await api('POST', `/public/qr/${usToken}/orders/${usOrder.id}/payment-session`, {});
    assert.equal(createRes.status, 201);
    const created = createRes.json.data as PaymentSessionCreatedDto;
    assert.equal(created.provider, 'PAYPAL');
    assert.equal(created.integrationStatus, 'IMPLEMENTED_ADAPTER');
    assert.ok(created.providerOrderId.startsWith('PP5E_'));
    assert.equal(
      created.redirectUrl,
      `https://www.sandbox.paypal.com/checkoutnow?token=${created.providerOrderId}`,
    );

    const reuseRes = await api('POST', `/public/qr/${usToken}/orders/${usOrder.id}/payment-session`, {});
    assert.equal(reuseRes.status, 200);
    assert.equal((reuseRes.json.data as PaymentSessionCreatedDto).reused, true);

    const jpOrder = await createOrder(jpToken, jpItemId, 'k_5e_jp_1');
    const jpPay = await api('POST', `/public/qr/${jpToken}/orders/${jpOrder.id}/payment-session`, {});
    assert.equal(jpPay.status, 201);
    assert.equal((jpPay.json.data as PaymentSessionCreatedDto).currencyCode, 'JPY');

    const kwOrder = await createOrder(kwToken, kwItemId, 'k_5e_kw_1');
    const kwPay = await api('POST', `/public/qr/${kwToken}/orders/${kwOrder.id}/payment-session`, {});
    assert.equal(kwPay.status, 201);
    assert.equal((kwPay.json.data as PaymentSessionCreatedDto).currencyCode, 'KWD');

    const twOrder = await createOrder(twToken, twBadItemId, 'k_5e_tw_bad');
    const twPay = await api('POST', `/public/qr/${twToken}/orders/${twOrder.id}/payment-session`, {});
    assert.equal(twPay.status, 409);
    assert.equal((twPay.json.error as { code: string }).code, 'PAYMENT_AMOUNT_PRECISION_UNSUPPORTED');
  });

  it('handles capture, APPROVED, COMPLETED, DENIED, VOIDED, REFUNDED, bad sig, spoofed cert, mismatch, cross-tenant, and preserves all other providers', async () => {
    // 1. Two-step Orders v2 flow: APPROVED stays PENDING, explicit capture marks PAID
    const capOrder = await createOrder(usToken, usItemId, 'k_5e_cap_1');
    const capPay = (
      await api('POST', `/public/qr/${usToken}/orders/${capOrder.id}/payment-session`, {})
    ).json.data as PaymentSessionCreatedDto;
    const ppCapId = capPay.providerOrderId;

    // Client spoofing & manual staff PAID rejected
    assert.equal(
      (await api('POST', `/public/qr/${usToken}/orders/${capOrder.id}/verify-payment`, { status: 'PAID' })).status,
      400,
    );
    assert.equal(
      (await api('PATCH', `/orders/${capOrder.id}/status`, { nextStatus: 'PAID' }, usSession)).status,
      403,
    );

    mockOrders.get(ppCapId)!.status = 'APPROVED';
    const verifyApproved = await api('POST', `/public/qr/${usToken}/orders/${capOrder.id}/verify-payment`, {});
    assert.equal(verifyApproved.status, 200);
    assert.equal((verifyApproved.json.data as PaymentReconcileResultDto).order.status, 'PAYMENT_PENDING');

    const captureRes = await api('POST', `/public/qr/${usToken}/orders/${capOrder.id}/capture-payment`, {});
    assert.equal(captureRes.status, 200);
    assert.equal((captureRes.json.data as PaymentReconcileResultDto).order.status, 'PAID');

    // 2. Webhook-driven flow
    const whOrder = await createOrder(usToken, usItemId, 'k_5e_wh_1');
    const whPay = (
      await api('POST', `/public/qr/${usToken}/orders/${whOrder.id}/payment-session`, {})
    ).json.data as PaymentSessionCreatedDto;
    const ppWhId = whPay.providerOrderId;

    const approvedBody = JSON.stringify({
      id: 'WH-5E-APP',
      event_type: 'CHECKOUT.ORDER.APPROVED',
      resource: {
        id: ppWhId,
        status: 'APPROVED',
        purchase_units: [{ amount: { currency_code: 'USD', value: '19.95' } }],
      },
    });

    // Invalid signature rejected
    assert.equal(
      (
        await fetch(`${baseUrl}/webhooks/paypal`, {
          method: 'POST',
          headers: makePayPalHeaders('BAD_SIG'),
          body: approvedBody,
        })
      ).status,
      400,
    );
    // Spoofed cert URL rejected
    assert.equal(
      (
        await fetch(`${baseUrl}/webhooks/paypal`, {
          method: 'POST',
          headers: makePayPalHeaders('VALID_SIG_5E', { certUrl: 'https://evil.example.invalid/c' }),
          body: approvedBody,
        })
      ).status,
      400,
    );
    // Stale transmission timestamp rejected
    assert.equal(
      (
        await fetch(`${baseUrl}/webhooks/paypal`, {
          method: 'POST',
          headers: makePayPalHeaders('VALID_SIG_5E', {
            txTime: new Date(Date.now() - 15 * 60 * 1000).toISOString(),
          }),
          body: approvedBody,
        })
      ).status,
      400,
    );

    // Valid CHECKOUT.ORDER.APPROVED stays PENDING
    const appRes = await fetch(`${baseUrl}/webhooks/paypal`, {
      method: 'POST',
      headers: makePayPalHeaders('VALID_SIG_5E'),
      body: approvedBody,
    });
    assert.equal(appRes.status, 200);
    assert.equal(((await appRes.json()).data as PaymentWebhookResultDto).processingStatus, 'IGNORED_DUPLICATE');

    // Amount mismatch blocked
    const mismatchBody = JSON.stringify({
      id: 'WH-5E-MISMATCH',
      event_type: 'PAYMENT.CAPTURE.COMPLETED',
      resource: {
        id: 'CAP_BAD_5E',
        status: 'COMPLETED',
        amount: { currency_code: 'USD', value: '10.00' },
        supplementary_data: { related_ids: { order_id: ppWhId } },
      },
    });
    const mismatchRes = await fetch(`${baseUrl}/webhooks/paypal`, {
      method: 'POST',
      headers: makePayPalHeaders('VALID_SIG_5E'),
      body: mismatchBody,
    });
    assert.equal(mismatchRes.status, 200);
    assert.equal(((await mismatchRes.json()).data as PaymentWebhookResultDto).processingStatus, 'FAILED');

    // Mark mock order COMPLETED server-side, then send PAYMENT.CAPTURE.COMPLETED webhook
    const mockRec = mockOrders.get(ppWhId)!;
    mockRec.status = 'COMPLETED';
    mockRec.captureId = 'CAP_5E_OK';
    mockRec.captureStatus = 'COMPLETED';

    const compBody = JSON.stringify({
      id: 'WH-5E-COMP',
      event_type: 'PAYMENT.CAPTURE.COMPLETED',
      resource: {
        id: 'CAP_5E_OK',
        status: 'COMPLETED',
        amount: { currency_code: 'USD', value: '19.95' },
        payee: { merchant_id: fakePpMerchantId },
        supplementary_data: { related_ids: { order_id: ppWhId } },
      },
    });
    const compRes = await fetch(`${baseUrl}/webhooks/paypal`, {
      method: 'POST',
      headers: makePayPalHeaders('VALID_SIG_5E'),
      body: compBody,
    });
    assert.equal(compRes.status, 200);
    const compData = (await compRes.json()).data as PaymentWebhookResultDto;
    assert.equal(compData.processingStatus, 'PROCESSED');
    assert.equal(compData.orderStatus, 'PAID');

    // Duplicate replay ignored
    const dupRes = await fetch(`${baseUrl}/webhooks/paypal`, {
      method: 'POST',
      headers: makePayPalHeaders('VALID_SIG_5E'),
      body: compBody,
    });
    assert.equal(dupRes.status, 200);
    assert.equal(((await dupRes.json()).data as PaymentWebhookResultDto).processingStatus, 'IGNORED_DUPLICATE');

    // Late DENIED ignored
    const lateDeny = JSON.stringify({
      id: 'WH-5E-LATE-DENY',
      event_type: 'PAYMENT.CAPTURE.DENIED',
      resource: {
        id: 'CAP_5E_DENY_LATE',
        status: 'DENIED',
        amount: { currency_code: 'USD', value: '19.95' },
        supplementary_data: { related_ids: { order_id: ppWhId } },
      },
    });
    const lateDenyRes = await fetch(`${baseUrl}/webhooks/paypal`, {
      method: 'POST',
      headers: makePayPalHeaders('VALID_SIG_5E'),
      body: lateDeny,
    });
    assert.equal(lateDenyRes.status, 200);
    assert.equal(((await lateDenyRes.json()).data as PaymentWebhookResultDto).processingStatus, 'IGNORED_OUT_OF_ORDER');

    // REFUNDED transitions PAID -> REFUNDED
    const refundBody = JSON.stringify({
      id: 'WH-5E-REFUND',
      event_type: 'PAYMENT.CAPTURE.REFUNDED',
      resource: {
        id: 'REF_5E_1',
        status: 'REFUNDED',
        amount: { currency_code: 'USD', value: '19.95' },
        supplementary_data: { related_ids: { order_id: ppWhId, capture_id: 'CAP_5E_OK' } },
      },
    });
    const refundRes = await fetch(`${baseUrl}/webhooks/paypal`, {
      method: 'POST',
      headers: makePayPalHeaders('VALID_SIG_5E'),
      body: refundBody,
    });
    assert.equal(refundRes.status, 200);
    assert.equal(((await refundRes.json()).data as PaymentWebhookResultDto).orderStatus, 'REFUNDED');

    // 3. DENIED & VOIDED flows on pending orders
    const denyOrder = await createOrder(usToken, usItemId, 'k_5e_deny');
    const denyPay = (
      await api('POST', `/public/qr/${usToken}/orders/${denyOrder.id}/payment-session`, {})
    ).json.data as PaymentSessionCreatedDto;
    const denyWh = await fetch(`${baseUrl}/webhooks/paypal`, {
      method: 'POST',
      headers: makePayPalHeaders('VALID_SIG_5E'),
      body: JSON.stringify({
        id: 'WH-5E-DENY',
        event_type: 'PAYMENT.CAPTURE.DENIED',
        resource: {
          id: 'CAP_5E_DENY',
          status: 'DENIED',
          amount: { currency_code: 'USD', value: '19.95' },
          supplementary_data: { related_ids: { order_id: denyPay.providerOrderId } },
        },
      }),
    });
    assert.equal(denyWh.status, 200);
    assert.equal(((await denyWh.json()).data as PaymentWebhookResultDto).orderStatus, 'PAYMENT_FAILED');

    const voidOrder = await createOrder(usToken, usItemId, 'k_5e_void');
    const voidPay = (
      await api('POST', `/public/qr/${usToken}/orders/${voidOrder.id}/payment-session`, {})
    ).json.data as PaymentSessionCreatedDto;
    const voidWh = await fetch(`${baseUrl}/webhooks/paypal`, {
      method: 'POST',
      headers: makePayPalHeaders('VALID_SIG_5E'),
      body: JSON.stringify({
        id: 'WH-5E-VOID',
        event_type: 'CHECKOUT.ORDER.VOIDED',
        resource: {
          id: voidPay.providerOrderId,
          status: 'VOIDED',
          purchase_units: [{ amount: { currency_code: 'USD', value: '19.95' } }],
        },
      }),
    });
    assert.equal(voidWh.status, 200);
    assert.equal(((await voidWh.json()).data as PaymentWebhookResultDto).orderStatus, 'CANCELLED');

    // 4. Cross-tenant isolation (IN owner cannot read or reconcile US PayPal order)
    assert.equal((await api('GET', `/orders/${whOrder.id}/payments`, undefined, inSession)).status, 404);
    assert.equal(
      (await api('POST', `/orders/${whOrder.id}/payments/reconcile`, {}, inSession)).status,
      404,
    );

    // 5. Secret redaction checks
    const usList = await api('GET', `/orders/${whOrder.id}/payments`, undefined, usSession);
    assert.equal(usList.status, 200);
    const listText = JSON.stringify(usList.json.data as PaymentRecordDto[]);
    assert.equal(listText.includes(fakePpSecret), false);
    assert.equal(listText.includes(fakePpWebhookId), false);
    assert.equal(listText.includes('pp_tok_5e'), false);

    const auditRes = await api('GET', '/restaurant/audit-logs?limit=30', undefined, usSession);
    assert.equal(auditRes.status, 200);
    const auditText = JSON.stringify(auditRes.json.data as AuditLogDto[]);
    assert.equal(auditText.includes(fakePpSecret), false);
    assert.equal(auditText.includes(fakePpWebhookId), false);

    // 6. Cashfree, Stripe, and Adyen webhook routes remain intact
    const cfTs = String(Date.now());
    const cfRaw = JSON.stringify({ type: 'PAYMENT_SUCCESS_WEBHOOK', data: { order: { order_id: 'bf_cf_5e' } } });
    assert.equal(
      (
        await fetch(`${baseUrl}/webhooks/cashfree`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-webhook-timestamp': cfTs,
            'x-webhook-signature': signCashfree(cfRaw, cfTs, fakeCfSecret),
          },
          body: cfRaw,
        })
      ).status,
      200,
    );

    const stTs = Math.floor(Date.now() / 1000);
    const stRaw = JSON.stringify({
      id: 'evt_5e_st',
      type: 'checkout.session.expired',
      data: { object: { id: 'cs_5e_unmatched', object: 'checkout.session' } },
    });
    assert.equal(
      (
        await fetch(`${baseUrl}/webhooks/stripe`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'stripe-signature': signStripe(stRaw, stTs, fakeStripeWebhook),
          },
          body: stRaw,
        })
      ).status,
      200,
    );

    const adItem: Record<string, unknown> = {
      pspReference: 'PSP_5E_AD',
      originalReference: '',
      merchantAccountCode: 'BegflowTest5E',
      merchantReference: 'bf_ad_5e_unmatched',
      amount: { value: 1200, currency: 'EUR' },
      eventCode: 'AUTHORISATION',
      eventDate: new Date().toISOString(),
      success: 'true',
    };
    adItem.additionalData = { hmacSignature: signAdyen(adItem, fakeAdyenHmacHex) };
    assert.equal(
      (
        await fetch(`${baseUrl}/webhooks/adyen`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ live: 'false', notificationItems: [{ NotificationRequestItem: adItem }] }),
        })
      ).status,
      200,
    );
  });
});
