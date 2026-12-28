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

function escapeField(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/:/g, '\\:');
}

function buildSignedAdyenWebhook(opts: {
  live?: string;
  hmacKeyHex: string;
  merchantAccountCode: string;
  merchantReference: string;
  pspReference: string;
  originalReference?: string;
  amountMinor: number;
  currencyCode: string;
  eventCode: string;
  success: 'true' | 'false';
  eventDate?: string;
  paymentMethod?: string;
  reason?: string;
  tamperSig?: boolean;
}): string {
  const item: Record<string, unknown> = {
    pspReference: opts.pspReference,
    originalReference: opts.originalReference ?? '',
    merchantAccountCode: opts.merchantAccountCode,
    merchantReference: opts.merchantReference,
    amount: { value: opts.amountMinor, currency: opts.currencyCode },
    eventCode: opts.eventCode,
    eventDate: opts.eventDate ?? new Date().toISOString(),
    success: opts.success,
    ...(opts.paymentMethod ? { paymentMethod: opts.paymentMethod } : {}),
    ...(opts.reason ? { reason: opts.reason } : {}),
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
    .map((v) => escapeField(String(v)))
    .join(':');

  const sig = crypto
    .createHmac('sha256', Buffer.from(opts.hmacKeyHex, 'hex'))
    .update(signingString, 'utf8')
    .digest('base64');

  item.additionalData = {
    hmacSignature: opts.tamperSig ? 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=' : sig,
  };

  return JSON.stringify({
    live: opts.live ?? 'false',
    notificationItems: [{ NotificationRequestItem: item }],
  });
}

function signCashfree(rawBody: string, ts: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(`${ts}${rawBody}`, 'utf8').digest('base64');
}

function signStripe(rawBody: string, tsSec: number, secret: string): string {
  const sig = crypto.createHmac('sha256', secret).update(`${tsSec}.${rawBody}`, 'utf8').digest('hex');
  return `t=${tsSec},v1=${sig}`;
}

describe('BEGFLOW 2.0 — Step 5D Adyen Adapter End-to-End API Integration Tests (Mocked Adyen HTTP)', () => {
  const fakeAdyenApiKey = 'fake_adyen_api_key_5d_only';
  const fakeAdyenMerchant = 'BegflowTest5D';
  const fakeAdyenHmacHex = 'A1B2C3D4E5F60718293A4B5C6D7E8F90A1B2C3D4E5F60718293A4B5C6D7E8F90';
  const fakeStripeWebhook = 'fake_stripe_wh_5d_only';
  const fakeCfSecret = 'fake_cf_wh_5d_only';

  const mockSessions = new Map<
    string,
    {
      id: string;
      reference: string;
      status: string;
      amount: { currency: string; value: number };
      payments: Array<{ pspReference: string; paymentMethod: { type: string } }>;
    }
  >();
  let sessionSeq = 0;

  const adyenAdapter = new AdyenPaymentAdapter({
    env: 'SANDBOX',
    apiKey: fakeAdyenApiKey,
    merchantAccount: fakeAdyenMerchant,
    hmacKey: fakeAdyenHmacHex,
    apiVersion: 'v71',
    returnUrlBase: 'https://begflow-test.example.invalid',
    supportedCountries: ['NL', 'DE', 'JP', 'KW'],
    supportedCurrencies: ['EUR', 'JPY', 'KWD'],
    fetchImpl: async (url, init) => {
      const urlStr = String(url);
      if (init?.method === 'POST' && urlStr === 'https://checkout-test.adyen.com/v71/sessions') {
        const body = JSON.parse(String(init.body ?? '{}')) as {
          reference: string;
          amount: { currency: string; value: number };
        };
        sessionSeq += 1;
        const id = `CS_5D_${sessionSeq}`;
        mockSessions.set(id, {
          id,
          reference: body.reference,
          status: 'active',
          amount: body.amount,
          payments: [],
        });
        return new Response(
          JSON.stringify({
            id,
            url: `https://test.adyen.link/pay/${id}`,
            expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (init?.method === 'GET' && urlStr.includes('/v71/sessions/')) {
        const parsedUrl = new URL(urlStr);
        const sessionId = decodeURIComponent(parsedUrl.pathname.split('/v71/sessions/')[1]);
        const resultTok = parsedUrl.searchParams.get('sessionResult');
        if (!resultTok) {
          return new Response(JSON.stringify({ message: 'sessionResult required' }), { status: 400 });
        }
        const sess = mockSessions.get(sessionId);
        if (!sess) {
          return new Response(JSON.stringify({ message: 'Session not found' }), { status: 404 });
        }
        return new Response(JSON.stringify(sess), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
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
    secretKey: 'fake_stripe_key_5d_only',
    webhookSecret: fakeStripeWebhook,
    returnUrlBase: 'https://begflow-test.example.invalid',
    supportedCountries: ['US'],
    supportedCurrencies: ['USD'],
  });

  const registry = new PaymentProviderRegistry([cashfreeAdapter, stripeAdapter, adyenAdapter]);
  const store = createIsolatedMemoryStore();

  let server: http.Server;
  let baseUrl: string;
  let nlSession: ClientSession;
  let inSession: ClientSession;
  let nlToken: string;
  let jpToken: string;
  let kwToken: string;
  let nlItemId: string;
  let jpItemId: string;
  let kwItemId: string;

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
        ownerName: 'Owner 5D',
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
      customerName: 'Guest 5D',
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
          ADYEN: fakeAdyenHmacHex,
          STRIPE: fakeStripeWebhook,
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
          ADYEN: fakeAdyenHmacHex,
          STRIPE: fakeStripeWebhook,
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

    const nl = await onboardAndSeed({
      slug: 's5d-nl-bistro',
      email: 'nl5d@example.com',
      countryCode: 'NL',
      currencyCode: 'EUR',
      timeZone: 'Europe/Amsterdam',
      priceMinor: 1650,
    });
    nlSession = nl.session;
    nlItemId = nl.itemId;
    nlToken = nl.token;

    const jp = await onboardAndSeed({
      slug: 's5d-jp-izakaya',
      email: 'jp5d@example.com',
      countryCode: 'JP',
      currencyCode: 'JPY',
      timeZone: 'Asia/Tokyo',
      priceMinor: 1400,
    });
    jpItemId = jp.itemId;
    jpToken = jp.token;

    const kw = await onboardAndSeed({
      slug: 's5d-kw-cafe',
      email: 'kw5d@example.com',
      countryCode: 'KW',
      currencyCode: 'KWD',
      timeZone: 'Asia/Kuwait',
      priceMinor: 2505, // 3-decimal odd fils natively supported by Adyen
    });
    kwItemId = kw.itemId;
    kwToken = kw.token;

    const india = await onboardAndSeed({
      slug: 's5d-in-kitchen',
      email: 'in5d@example.com',
      countryCode: 'IN',
      currencyCode: 'INR',
      timeZone: 'Asia/Kolkata',
      priceMinor: 22000,
    });
    inSession = india.session;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('creates and reuses Adyen hosted sessions for 0-, 2-, and 3-decimal currencies (including KWD odd fils)', async () => {
    const nlOrder = await createOrder(nlToken, nlItemId, 'k_5d_nl_1');
    const createRes = await api('POST', `/public/qr/${nlToken}/orders/${nlOrder.id}/payment-session`, {});
    assert.equal(createRes.status, 201);
    const created = createRes.json.data as PaymentSessionCreatedDto;
    assert.equal(created.provider, 'ADYEN');
    assert.equal(created.integrationStatus, 'IMPLEMENTED_ADAPTER');
    assert.ok(created.providerOrderId.startsWith('bf_'));
    assert.ok(created.paymentSessionId.startsWith('CS_5D_'));
    assert.equal(created.redirectUrl, `https://test.adyen.link/pay/${created.paymentSessionId}`);

    // Idempotent reuse
    const reuseRes = await api('POST', `/public/qr/${nlToken}/orders/${nlOrder.id}/payment-session`, {});
    assert.equal(reuseRes.status, 200);
    assert.equal((reuseRes.json.data as PaymentSessionCreatedDto).reused, true);

    // Zero-decimal JPY
    const jpOrder = await createOrder(jpToken, jpItemId, 'k_5d_jp_1');
    const jpPay = await api('POST', `/public/qr/${jpToken}/orders/${jpOrder.id}/payment-session`, {});
    assert.equal(jpPay.status, 201);
    assert.equal((jpPay.json.data as PaymentSessionCreatedDto).currencyCode, 'JPY');
    assert.equal((jpPay.json.data as PaymentSessionCreatedDto).amountMinor, 1400);

    // Three-decimal KWD odd fils (2505) supported natively by Adyen
    const kwOrder = await createOrder(kwToken, kwItemId, 'k_5d_kw_1');
    const kwPay = await api('POST', `/public/qr/${kwToken}/orders/${kwOrder.id}/payment-session`, {});
    assert.equal(kwPay.status, 201);
    assert.equal((kwPay.json.data as PaymentSessionCreatedDto).currencyCode, 'KWD');
    assert.equal((kwPay.json.data as PaymentSessionCreatedDto).amountMinor, 2505);
  });

  it('enforces HMAC, replay, live parity, mismatch, AUTHORISATION, ADJUSTMENT, CANCELLATION, REFUND, sessionResult S2S, cross-tenant isolation, and secret redaction', async () => {
    // 1. Order confirmed via official webhook flow + refunded
    const order1 = await createOrder(nlToken, nlItemId, 'k_5d_flow_1');
    const pay1 = (
      await api('POST', `/public/qr/${nlToken}/orders/${order1.id}/payment-session`, {})
    ).json.data as PaymentSessionCreatedDto;
    const ref1 = pay1.providerOrderId;

    // Client spoofing PAID rejected; staff forcing PAID rejected
    assert.equal(
      (await api('POST', `/public/qr/${nlToken}/orders/${order1.id}/verify-payment`, { status: 'PAID' })).status,
      400,
    );
    assert.equal(
      (await api('PATCH', `/orders/${order1.id}/status`, { nextStatus: 'PAID' }, nlSession)).status,
      403,
    );

    // Verify without sessionResult fails closed to PENDING (does not fabricate verification)
    const verifyNoResult = await api('POST', `/public/qr/${nlToken}/orders/${order1.id}/verify-payment`, {});
    assert.equal(verifyNoResult.status, 200);
    assert.equal((verifyNoResult.json.data as PaymentReconcileResultDto).order.status, 'PAYMENT_PENDING');

    // Invalid HMAC rejected
    const badHmac = buildSignedAdyenWebhook({
      hmacKeyHex: fakeAdyenHmacHex,
      merchantAccountCode: fakeAdyenMerchant,
      merchantReference: ref1,
      pspReference: 'PSP_BAD_1',
      amountMinor: order1.totalPaise,
      currencyCode: 'EUR',
      eventCode: 'AUTHORISATION',
      success: 'true',
      tamperSig: true,
    });
    assert.equal(
      (
        await fetch(`${baseUrl}/webhooks/adyen`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: badHmac,
        })
      ).status,
      400,
    );

    // Wrong merchantAccountCode rejected
    const wrongMerchant = buildSignedAdyenWebhook({
      hmacKeyHex: fakeAdyenHmacHex,
      merchantAccountCode: 'EvilMerchant',
      merchantReference: ref1,
      pspReference: 'PSP_EVIL_1',
      amountMinor: order1.totalPaise,
      currencyCode: 'EUR',
      eventCode: 'AUTHORISATION',
      success: 'true',
    });
    assert.equal(
      (
        await fetch(`${baseUrl}/webhooks/adyen`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: wrongMerchant,
        })
      ).status,
      400,
    );

    // Stale eventDate replay rejected
    const staleBody = buildSignedAdyenWebhook({
      hmacKeyHex: fakeAdyenHmacHex,
      merchantAccountCode: fakeAdyenMerchant,
      merchantReference: ref1,
      pspReference: 'PSP_STALE_1',
      amountMinor: order1.totalPaise,
      currencyCode: 'EUR',
      eventCode: 'AUTHORISATION',
      success: 'true',
      eventDate: new Date(Date.now() - 15 * 60 * 1000).toISOString(),
    });
    assert.equal(
      (
        await fetch(`${baseUrl}/webhooks/adyen`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: staleBody,
        })
      ).status,
      400,
    );

    // Wrong live flag in SANDBOX rejected
    const liveMismatch = buildSignedAdyenWebhook({
      live: 'true',
      hmacKeyHex: fakeAdyenHmacHex,
      merchantAccountCode: fakeAdyenMerchant,
      merchantReference: ref1,
      pspReference: 'PSP_LIVE_1',
      amountMinor: order1.totalPaise,
      currencyCode: 'EUR',
      eventCode: 'AUTHORISATION',
      success: 'true',
    });
    assert.equal(
      (
        await fetch(`${baseUrl}/webhooks/adyen`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: liveMismatch,
        })
      ).status,
      400,
    );

    // Amount mismatch fails safely without marking PAID
    const mismatchBody = buildSignedAdyenWebhook({
      hmacKeyHex: fakeAdyenHmacHex,
      merchantAccountCode: fakeAdyenMerchant,
      merchantReference: ref1,
      pspReference: 'PSP_MISMATCH_1',
      amountMinor: order1.totalPaise - 100,
      currencyCode: 'EUR',
      eventCode: 'AUTHORISATION',
      success: 'true',
    });
    const mismatchRes = await fetch(`${baseUrl}/webhooks/adyen`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: mismatchBody,
    });
    assert.equal(mismatchRes.status, 200);
    assert.equal(((await mismatchRes.json()).data as PaymentWebhookResultDto).processingStatus, 'FAILED');

    // Verified AUTHORISATION (success=true) -> PAID
    const authBody = buildSignedAdyenWebhook({
      hmacKeyHex: fakeAdyenHmacHex,
      merchantAccountCode: fakeAdyenMerchant,
      merchantReference: ref1,
      pspReference: 'PSP_AUTH_5D_1',
      amountMinor: order1.totalPaise,
      currencyCode: 'EUR',
      eventCode: 'AUTHORISATION',
      success: 'true',
      paymentMethod: 'ideal',
    });
    const authRes = await fetch(`${baseUrl}/webhooks/adyen`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: authBody,
    });
    assert.equal(authRes.status, 200);
    const authData = (await authRes.json()).data as PaymentWebhookResultDto;
    assert.equal(authData.processingStatus, 'PROCESSED');
    assert.equal(authData.orderStatus, 'PAID');

    // Duplicate replay ignored
    const dupRes = await fetch(`${baseUrl}/webhooks/adyen`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: authBody,
    });
    assert.equal(dupRes.status, 200);
    assert.equal(((await dupRes.json()).data as PaymentWebhookResultDto).processingStatus, 'IGNORED_DUPLICATE');

    // AUTHORISATION_ADJUSTMENT ignored safely (does not regress PAID)
    const adjBody = buildSignedAdyenWebhook({
      hmacKeyHex: fakeAdyenHmacHex,
      merchantAccountCode: fakeAdyenMerchant,
      merchantReference: ref1,
      pspReference: 'PSP_ADJ_5D_1',
      originalReference: 'PSP_AUTH_5D_1',
      amountMinor: order1.totalPaise,
      currencyCode: 'EUR',
      eventCode: 'AUTHORISATION_ADJUSTMENT',
      success: 'true',
    });
    const adjRes = await fetch(`${baseUrl}/webhooks/adyen`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: adjBody,
    });
    assert.equal(adjRes.status, 200);
    assert.equal(((await adjRes.json()).data as PaymentWebhookResultDto).processingStatus, 'IGNORED_OUT_OF_ORDER');

    // Late CANCELLATION after PAID ignored (no regression)
    const lateCancelBody = buildSignedAdyenWebhook({
      hmacKeyHex: fakeAdyenHmacHex,
      merchantAccountCode: fakeAdyenMerchant,
      merchantReference: ref1,
      pspReference: 'PSP_LATE_CXL_1',
      originalReference: 'PSP_AUTH_5D_1',
      amountMinor: order1.totalPaise,
      currencyCode: 'EUR',
      eventCode: 'CANCELLATION',
      success: 'true',
    });
    const lateCancelRes = await fetch(`${baseUrl}/webhooks/adyen`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: lateCancelBody,
    });
    assert.equal(lateCancelRes.status, 200);
    assert.equal(
      ((await lateCancelRes.json()).data as PaymentWebhookResultDto).processingStatus,
      'IGNORED_OUT_OF_ORDER',
    );

    // Verified REFUND (success=true) transitions PAID -> REFUNDED
    const refundBody = buildSignedAdyenWebhook({
      hmacKeyHex: fakeAdyenHmacHex,
      merchantAccountCode: fakeAdyenMerchant,
      merchantReference: ref1,
      pspReference: 'PSP_REFUND_5D_1',
      originalReference: 'PSP_AUTH_5D_1',
      amountMinor: order1.totalPaise,
      currencyCode: 'EUR',
      eventCode: 'REFUND',
      success: 'true',
    });
    const refundRes = await fetch(`${baseUrl}/webhooks/adyen`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: refundBody,
    });
    assert.equal(refundRes.status, 200);
    const refundData = (await refundRes.json()).data as PaymentWebhookResultDto;
    assert.equal(refundData.processingStatus, 'PROCESSED');
    assert.equal(refundData.orderStatus, 'REFUNDED');
    assert.equal(refundData.paymentStatus, 'REFUNDED');

    // 2. Failed payment flow
    const orderFail = await createOrder(nlToken, nlItemId, 'k_5d_fail');
    const payFail = (
      await api('POST', `/public/qr/${nlToken}/orders/${orderFail.id}/payment-session`, {})
    ).json.data as PaymentSessionCreatedDto;
    const failRes = await fetch(`${baseUrl}/webhooks/adyen`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: buildSignedAdyenWebhook({
        hmacKeyHex: fakeAdyenHmacHex,
        merchantAccountCode: fakeAdyenMerchant,
        merchantReference: payFail.providerOrderId,
        pspReference: 'PSP_FAIL_5D',
        amountMinor: orderFail.totalPaise,
        currencyCode: 'EUR',
        eventCode: 'AUTHORISATION',
        success: 'false',
        reason: 'Refused',
      }),
    });
    assert.equal(failRes.status, 200);
    assert.equal(((await failRes.json()).data as PaymentWebhookResultDto).orderStatus, 'PAYMENT_FAILED');

    // 3. Cancellation flow on PENDING order
    const orderCancel = await createOrder(nlToken, nlItemId, 'k_5d_cancel');
    const payCancel = (
      await api('POST', `/public/qr/${nlToken}/orders/${orderCancel.id}/payment-session`, {})
    ).json.data as PaymentSessionCreatedDto;
    const cancelRes = await fetch(`${baseUrl}/webhooks/adyen`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: buildSignedAdyenWebhook({
        hmacKeyHex: fakeAdyenHmacHex,
        merchantAccountCode: fakeAdyenMerchant,
        merchantReference: payCancel.providerOrderId,
        pspReference: 'PSP_CXL_5D',
        amountMinor: orderCancel.totalPaise,
        currencyCode: 'EUR',
        eventCode: 'CANCELLATION',
        success: 'true',
      }),
    });
    assert.equal(cancelRes.status, 200);
    assert.equal(((await cancelRes.json()).data as PaymentWebhookResultDto).orderStatus, 'CANCELLED');

    // 4. Redirect S2S verification using official sessionResult
    const orderS2S = await createOrder(nlToken, nlItemId, 'k_5d_s2s');
    const payS2S = (
      await api('POST', `/public/qr/${nlToken}/orders/${orderS2S.id}/payment-session`, {})
    ).json.data as PaymentSessionCreatedDto;
    const sessS2S = mockSessions.get(payS2S.paymentSessionId)!;
    sessS2S.status = 'completed';
    sessS2S.payments = [{ pspReference: 'PSP_S2S_5D', paymentMethod: { type: 'card' } }];
    const s2sRes = await api('POST', `/public/qr/${nlToken}/orders/${orderS2S.id}/verify-payment`, {
      sessionResult: 'valid_opaque_session_result_token',
    });
    assert.equal(s2sRes.status, 200);
    assert.equal((s2sRes.json.data as PaymentReconcileResultDto).order.status, 'PAID');

    // 5. Cross-tenant isolation (India owner cannot read or reconcile NL Adyen order)
    assert.equal((await api('GET', `/orders/${order1.id}/payments`, undefined, inSession)).status, 404);
    assert.equal(
      (await api('POST', `/orders/${order1.id}/payments/reconcile`, {}, inSession)).status,
      404,
    );

    // 6. Payment list does not expose secrets or raw paymentSessionId
    const nlList = await api('GET', `/orders/${order1.id}/payments`, undefined, nlSession);
    assert.equal(nlList.status, 200);
    const listText = JSON.stringify(nlList.json.data as PaymentRecordDto[]);
    assert.equal(listText.includes(fakeAdyenApiKey), false);
    assert.equal(listText.includes(fakeAdyenHmacHex), false);
    assert.equal(listText.includes('paymentSessionId'), false);

    // Audit logs contain zero secrets
    const auditRes = await api('GET', '/restaurant/audit-logs?limit=30', undefined, nlSession);
    assert.equal(auditRes.status, 200);
    const auditText = JSON.stringify(auditRes.json.data as AuditLogDto[]);
    assert.equal(auditText.includes(fakeAdyenApiKey), false);
    assert.equal(auditText.includes(fakeAdyenHmacHex), false);

    // 7. Cashfree & Stripe webhooks remain completely intact
    const cfTs = String(Date.now());
    const cfRaw = JSON.stringify({ type: 'PAYMENT_SUCCESS_WEBHOOK', data: { order: { order_id: 'bf_cf_5d_check' } } });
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

    const stTs = Math.floor(Date.now() / 1000);
    const stRaw = JSON.stringify({
      id: 'evt_5d_stripe_check',
      type: 'checkout.session.expired',
      data: { object: { id: 'cs_test_5d_unmatched', object: 'checkout.session' } },
    });
    const stRes = await fetch(`${baseUrl}/webhooks/stripe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'stripe-signature': signStripe(stRaw, stTs, fakeStripeWebhook),
      },
      body: stRaw,
    });
    assert.equal(stRes.status, 200);
  });
});
