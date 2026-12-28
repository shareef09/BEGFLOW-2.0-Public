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
import { PaymentProviderRegistry } from '../../server/modules/payments/providerRegistry.ts';
import { verifyStripeWebhookSignature } from '../../server/modules/payments/stripeAdapter.ts';
import {
  errorHandlerMiddleware,
  notFoundApiHandler,
} from '../../server/middleware/errorHandler.ts';
import { requestIdMiddleware } from '../../server/middleware/security.ts';
import type {
  AuditLogDto,
  OrderDetailDto,
  OrderPaymentState,
  ParsedProviderWebhookEvent,
  PaymentProviderAdapter,
  PaymentReconcileResultDto,
  PaymentRecordDto,
  PaymentSessionCreatedDto,
  PaymentWebhookResultDto,
  PublicOrderCreatedDto,
  TableQrBundleDto,
  TenantPaymentProvidersOverviewDto,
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
  const sig = crypto.createHmac('sha256', secret).update(`${tsSec}.${rawBody}`, 'utf8').digest('hex');
  return `t=${tsSec},v1=${sig}`;
}

class ControlledMockProvider implements PaymentProviderAdapter {
  readonly providerCode: string;
  readonly displayName: string;
  readonly integrationStatus = 'IMPLEMENTED_ADAPTER' as const;
  readonly supportedCountries: readonly string[];
  readonly supportedCurrencies: readonly string[];
  public configured = true;
  public nextVerifyStatus: OrderPaymentState = 'PENDING';
  public nextVerifyAmountMinor: number | null = null;
  public nextVerifyCurrency: string | null = null;
  public sessionCalls = 0;
  public verifyCalls = 0;
  private readonly webhookSecret: string;

  constructor(opts: {
    providerCode: string;
    supportedCountries: readonly string[];
    supportedCurrencies: readonly string[];
    webhookSecret: string;
  }) {
    this.providerCode = opts.providerCode;
    this.displayName = `Controlled Mock ${opts.providerCode}`;
    this.supportedCountries = opts.supportedCountries;
    this.supportedCurrencies = opts.supportedCurrencies;
    this.webhookSecret = opts.webhookSecret;
  }

  isConfigured(): boolean {
    return this.configured;
  }

  isWebhookConfigured(): boolean {
    return Boolean(this.webhookSecret);
  }

  verifyWebhook(input: {
    rawBody: string;
    headers: Record<string, string | undefined>;
    maxAgeMs?: number;
  }) {
    return verifyStripeWebhookSignature({
      rawBody: input.rawBody,
      signatureHeader: input.headers['stripe-signature'],
      webhookSecret: this.webhookSecret,
      maxAgeMs: input.maxAgeMs,
    });
  }

  parseWebhookEvent(input: {
    decodedJson: unknown;
    payloadSha256: string;
  }): ParsedProviderWebhookEvent | null {
    const body = input.decodedJson as Record<string, unknown> | null;
    if (!body || typeof body.eventType !== 'string') return null;
    return {
      eventId: typeof body.eventId === 'string' ? body.eventId : input.payloadSha256.slice(0, 16),
      eventType: body.eventType,
      providerOrderId: typeof body.providerOrderId === 'string' ? body.providerOrderId : null,
      providerPaymentId: typeof body.providerPaymentId === 'string' ? body.providerPaymentId : null,
      incomingPaymentStatus: (body.status as Exclude<OrderPaymentState, 'NOT_INITIATED'>) ?? 'PENDING',
      incomingEventKind: 'PAYMENT',
      reportedAmountMinor: typeof body.amountMinor === 'number' ? body.amountMinor : null,
      reportedCurrencyCode: typeof body.currencyCode === 'string' ? body.currencyCode : null,
      paymentMethodSummary: typeof body.method === 'string' ? body.method : 'CARD',
      failureReason: typeof body.failureReason === 'string' ? body.failureReason : null,
    };
  }

  async createPrepaidCheckout(input: { providerOrderId?: string }) {
    this.sessionCalls += 1;
    return {
      providerOrderId: input.providerOrderId ?? `${this.providerCode}_ord_${this.sessionCalls}`,
      checkoutSessionId: `${this.providerCode.toLowerCase()}_sess_${this.sessionCalls}`,
      redirectUrl: `https://mock.example/${this.providerCode.toLowerCase()}/checkout/${this.sessionCalls}`,
      expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
    };
  }

  async verifyOrderStatusServerSide(input: {
    expectedAmountMinor: number;
    expectedCurrencyCode: string;
  }) {
    this.verifyCalls += 1;
    return {
      status: this.nextVerifyStatus,
      providerPaymentId: this.nextVerifyStatus === 'PAID' ? `${this.providerCode}_pay_v_${this.verifyCalls}` : undefined,
      paymentMethodSummary: 'CARD',
      amountMinorVerified: this.nextVerifyAmountMinor ?? input.expectedAmountMinor,
      currencyCodeVerified: this.nextVerifyCurrency ?? input.expectedCurrencyCode,
      verifiedAt: new Date().toISOString(),
    };
  }
}

describe('BEGFLOW 2.0 — Step 5B Global Multi-Provider Payment API Integration Tests (Mocked Only)', () => {
  const cfSecret = 'cf_step5b_mock_secret_only';
  const stripeSecret = 'whsec_step5b_mock_stripe_only';
  const adyenSecret = 'whsec_step5b_mock_adyen_only';

  const mockCashfree = new ControlledMockProvider({
    providerCode: 'CASHFREE',
    supportedCountries: ['IN'],
    supportedCurrencies: ['INR'],
    webhookSecret: cfSecret,
  });
  const mockStripe = new ControlledMockProvider({
    providerCode: 'STRIPE',
    supportedCountries: ['US', 'GB', 'DE', 'JP'],
    supportedCurrencies: ['USD', 'GBP', 'EUR', 'JPY'],
    webhookSecret: stripeSecret,
  });
  const mockAdyen = new ControlledMockProvider({
    providerCode: 'ADYEN',
    supportedCountries: ['DE', 'FR', 'NL'],
    supportedCurrencies: ['EUR'],
    webhookSecret: adyenSecret,
  });

  const registry = new PaymentProviderRegistry([mockCashfree, mockStripe, mockAdyen]);
  const store = createIsolatedMemoryStore();

  let server: http.Server;
  let baseUrl: string;

  let inSession: ClientSession;
  let usSession: ClientSession;
  let deSession: ClientSession;
  let kwSession: ClientSession;
  let inTenantId: string;
  let usTenantId: string;
  let usToken: string;
  let deToken: string;
  let inToken: string;
  let kwToken: string;
  let usItemId: string;
  let deItemId: string;
  let inItemId: string;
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
    const json = (await res.json()) as Record<string, unknown>;
    return { status: res.status, json };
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
        legalName: `${opts.slug} Hospitality`,
        displayName: opts.slug,
        ownerName: 'Owner Test',
        ownerEmail: opts.email,
        ownerPassword: 'StrongPassword!1234',
        countryCode: opts.countryCode,
        currencyCode: opts.currencyCode,
        timeZone: opts.timeZone,
        defaultTaxRateBps: 500,
      }),
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as {
      data: { restaurant: { id: string }; session: { csrfToken: string } };
    };
    const session: ClientSession = {
      cookieHeader: extractCookies(res),
      csrfToken: body.data.session.csrfToken,
    };

    const cat = await api('POST', '/menu/categories', { name: 'Mains', sortOrder: 0, isActive: true }, session);
    assert.equal(cat.status, 201);
    const catId = (cat.json.data as { id: string }).id;

    const item = await api(
      'POST',
      '/menu/items',
      {
        categoryId: catId,
        name: `${opts.currencyCode} Signature Dish`,
        pricePaise: opts.priceMinor,
        taxRateBps: 500,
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

    return { tenantId: body.data.restaurant.id, session, itemId, token };
  }

  async function createOrder(token: string, itemId: string, key: string): Promise<OrderDetailDto> {
    const res = await api('POST', `/public/qr/${token}/orders`, {
      idempotencyKey: key,
      customerName: 'Guest Tester',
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
      createCashfreeWebhookHandler(store, {
        providerRegistry: registry,
        webhookSecret: cfSecret,
      }),
    );
    app.post(
      '/api/v1/webhooks/:provider',
      createMultiProviderWebhookHandler(store, {
        providerRegistry: registry,
        webhookSecrets: {
          CASHFREE: cfSecret,
          STRIPE: stripeSecret,
          ADYEN: adyenSecret,
        },
      }),
    );
    app.use(
      '/api/v1',
      createPhase2Router(store, {
        providerRegistry: registry,
        webhookSecret: cfSecret,
        webhookSecrets: {
          CASHFREE: cfSecret,
          STRIPE: stripeSecret,
          ADYEN: adyenSecret,
        },
        publicOrderMaxRequests: 200,
      }),
    );
    app.use(notFoundApiHandler);
    app.use(errorHandlerMiddleware);

    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;

    const india = await onboardAndSeed({
      slug: 'mp-india-bistro',
      email: 'owner-in@example.com',
      countryCode: 'IN',
      currencyCode: 'INR',
      timeZone: 'Asia/Kolkata',
      priceMinor: 25000,
    });
    inTenantId = india.tenantId;
    inSession = india.session;
    inItemId = india.itemId;
    inToken = india.token;

    const us = await onboardAndSeed({
      slug: 'mp-us-diner',
      email: 'owner-us@example.com',
      countryCode: 'US',
      currencyCode: 'USD',
      timeZone: 'America/New_York',
      priceMinor: 1500,
    });
    usTenantId = us.tenantId;
    usSession = us.session;
    usItemId = us.itemId;
    usToken = us.token;

    const de = await onboardAndSeed({
      slug: 'mp-de-cafe',
      email: 'owner-de@example.com',
      countryCode: 'DE',
      currencyCode: 'EUR',
      timeZone: 'Europe/Berlin',
      priceMinor: 1200,
    });
    deSession = de.session;
    deItemId = de.itemId;
    deToken = de.token;

    const kw = await onboardAndSeed({
      slug: 'mp-kw-lounge',
      email: 'owner-kw@example.com',
      countryCode: 'KW',
      currencyCode: 'KWD',
      timeZone: 'Asia/Kuwait',
      priceMinor: 2500,
    });
    kwSession = kw.session;
    kwItemId = kw.itemId;
    kwToken = kw.token;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('enforces RBAC on provider discovery/settings and rejects secret fields in settings payloads', async () => {
    const unauth = await api('GET', '/payments/providers');
    assert.equal(unauth.status, 401);

    const overviewRes = await api('GET', '/payments/providers', undefined, usSession);
    assert.equal(overviewRes.status, 200);
    const overview = overviewRes.json.data as TenantPaymentProvidersOverviewDto;
    assert.equal(overview.countryCode, 'US');
    assert.equal(overview.currencyCode, 'USD');
    assert.equal(overview.resolvedProvider, 'STRIPE');

    // Secret injection must be rejected by `.strict()` schema
    const secretInject = await api(
      'PUT',
      '/payments/settings',
      { preferredProvider: 'STRIPE', secretKey: 'sk_live_hack' },
      usSession,
    );
    assert.equal(secretInject.status, 400);

    // US restaurant cannot enable Cashfree (IN/INR only)
    const ineligible = await api(
      'PUT',
      '/payments/settings',
      { preferredProvider: 'CASHFREE', enabledProviders: ['CASHFREE'] },
      usSession,
    );
    assert.equal(ineligible.status, 409);
    assert.equal((ineligible.json.error as { code: string }).code, 'PAYMENT_PROVIDER_NOT_ELIGIBLE');

    // Unknown provider rejected
    const unknown = await api(
      'PUT',
      '/payments/settings',
      { preferredProvider: 'FAKEPAY', enabledProviders: ['FAKEPAY'] },
      usSession,
    );
    assert.equal(unknown.status, 400);

    // Valid DE config selects ADYEN as preferred over STRIPE
    const deConfig = await api(
      'PUT',
      '/payments/settings',
      { preferredProvider: 'ADYEN', enabledProviders: ['ADYEN', 'STRIPE'] },
      deSession,
    );
    assert.equal(deConfig.status, 200);
    assert.equal((deConfig.json.data as TenantPaymentProvidersOverviewDto).resolvedProvider, 'ADYEN');

    // Settings isolated per tenant (US tenant unaffected by DE preference)
    const usAfter = await api('GET', '/payments/providers', undefined, usSession);
    assert.equal((usAfter.json.data as TenantPaymentProvidersOverviewDto).settings.preferredProvider, null);

    // Kitchen staff role cannot manage payment settings or read payments
    await store.createDevRoleMembership(usTenantId, 'KITCHEN_STAFF');
    const loginRes = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: `kitchen_staff+${usTenantId.slice(0, 6)}@begflow.local`,
        password: 'DevPassword!123',
        tenantSlug: 'mp-us-diner',
      }),
    });
    if (loginRes.status === 200) {
      const kitchenBody = (await loginRes.json()) as { data: { csrfToken: string } };
      const kitchenSess: ClientSession = {
        cookieHeader: extractCookies(loginRes),
        csrfToken: kitchenBody.data.csrfToken,
      };
      const kRead = await api('GET', '/payments/providers', undefined, kitchenSess);
      assert.equal(kRead.status, 403);
      const kWrite = await api('PUT', '/payments/settings', { preferredProvider: 'STRIPE' }, kitchenSess);
      assert.equal(kWrite.status, 403);
    }
  });

  it('routes IN/INR to Cashfree, US/USD to Stripe, DE/EUR to Adyen, and blocks unsupported KWD', async () => {
    const inOrder = await createOrder(inToken, inItemId, 'key_in_5b_01');
    const inPay = await api('POST', `/public/qr/${inToken}/orders/${inOrder.id}/payment-session`, {});
    assert.equal(inPay.status, 201);
    assert.equal((inPay.json.data as PaymentSessionCreatedDto).provider, 'CASHFREE');

    const usOrder = await createOrder(usToken, usItemId, 'key_us_5b_01');
    const usPay = await api('POST', `/public/qr/${usToken}/orders/${usOrder.id}/payment-session`, {});
    assert.equal(usPay.status, 201);
    const usSessionData = usPay.json.data as PaymentSessionCreatedDto;
    assert.equal(usSessionData.provider, 'STRIPE');
    assert.equal(usSessionData.currencyCode, 'USD');

    const deOrder = await createOrder(deToken, deItemId, 'key_de_5b_01');
    const dePay = await api('POST', `/public/qr/${deToken}/orders/${deOrder.id}/payment-session`, {});
    assert.equal(dePay.status, 201);
    assert.equal((dePay.json.data as PaymentSessionCreatedDto).provider, 'ADYEN');

    const kwOrder = await createOrder(kwToken, kwItemId, 'key_kw_5b_01');
    const kwPay = await api('POST', `/public/qr/${kwToken}/orders/${kwOrder.id}/payment-session`, {});
    assert.equal(kwPay.status, 409);
    assert.equal((kwPay.json.error as { code: string }).code, 'PAYMENT_PROVIDER_NOT_ELIGIBLE');
  });

  it('processes verified multi-provider webhooks, blocks invalid sigs, duplicates, mismatches, cross-provider spoofing, and manual PAID', async () => {
    const usOrder = await createOrder(usToken, usItemId, 'key_us_5b_wh');
    const usPayRes = await api('POST', `/public/qr/${usToken}/orders/${usOrder.id}/payment-session`, {});
    assert.equal(usPayRes.status, 201);
    const usPay = usPayRes.json.data as PaymentSessionCreatedDto;

    // Customer cannot spoof PAID status
    const spoof = await api('POST', `/public/qr/${usToken}/orders/${usOrder.id}/verify-payment`, {
      status: 'PAID',
    });
    assert.equal(spoof.status, 400);

    // Staff cannot manually force PAID transition
    const manualPaid = await api('PATCH', `/orders/${usOrder.id}/status`, { nextStatus: 'PAID' }, usSession);
    assert.equal(manualPaid.status, 403);

    // Cross-provider webhook isolation: ADYEN webhook referencing STRIPE's providerOrderId is UNMATCHED
    const crossBody = JSON.stringify({
      eventId: 'evt_cross_1',
      eventType: 'AUTHORISATION',
      providerOrderId: usPay.providerOrderId,
      status: 'PAID',
      amountMinor: usOrder.totalPaise,
      currencyCode: 'USD',
    });
    const tsSec = Math.floor(Date.now() / 1000);
    const crossRes = await fetch(`${baseUrl}/webhooks/adyen`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'stripe-signature': signStripe(crossBody, tsSec, adyenSecret),
      },
      body: crossBody,
    });
    assert.equal(crossRes.status, 200);
    assert.equal(((await crossRes.json()).data as PaymentWebhookResultDto).processingStatus, 'UNMATCHED');

    // Invalid signature rejected
    const paidBody = JSON.stringify({
      eventId: 'evt_stripe_paid_1',
      eventType: 'PAYMENT_INTENT.SUCCEEDED',
      providerOrderId: usPay.providerOrderId,
      providerPaymentId: 'pi_mock_5b_1',
      status: 'PAID',
      amountMinor: usOrder.totalPaise,
      currencyCode: 'USD',
      method: 'CARD',
    });
    const badSig = await fetch(`${baseUrl}/webhooks/stripe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'stripe-signature': `t=${tsSec},v1=deadbeef` },
      body: paidBody,
    });
    assert.equal(badSig.status, 400);

    // Amount mismatch rejected without confirming PAID
    const mismatchBody = JSON.stringify({
      eventId: 'evt_stripe_mismatch_1',
      eventType: 'PAYMENT_INTENT.SUCCEEDED',
      providerOrderId: usPay.providerOrderId,
      status: 'PAID',
      amountMinor: usOrder.totalPaise - 100,
      currencyCode: 'USD',
    });
    mockStripe.nextVerifyStatus = 'PAID';
    const mismatchRes = await fetch(`${baseUrl}/webhooks/stripe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'stripe-signature': signStripe(mismatchBody, tsSec, stripeSecret),
      },
      body: mismatchBody,
    });
    assert.equal(mismatchRes.status, 200);
    assert.equal(((await mismatchRes.json()).data as PaymentWebhookResultDto).processingStatus, 'FAILED');

    // Valid signature + S2S match confirms PAID
    const okRes = await fetch(`${baseUrl}/webhooks/stripe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'stripe-signature': signStripe(paidBody, tsSec, stripeSecret),
      },
      body: paidBody,
    });
    assert.equal(okRes.status, 200);
    const okData = (await okRes.json()).data as PaymentWebhookResultDto;
    assert.equal(okData.processingStatus, 'PROCESSED');
    assert.equal(okData.orderStatus, 'PAID');

    // Duplicate replay ignored
    const dupRes = await fetch(`${baseUrl}/webhooks/stripe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'stripe-signature': signStripe(paidBody, tsSec, stripeSecret),
      },
      body: paidBody,
    });
    assert.equal(dupRes.status, 200);
    assert.equal(((await dupRes.json()).data as PaymentWebhookResultDto).processingStatus, 'IGNORED_DUPLICATE');

    // Delayed FAILED after PAID ignored
    const lateFailBody = JSON.stringify({
      eventId: 'evt_stripe_late_fail_1',
      eventType: 'PAYMENT_INTENT.PAYMENT_FAILED',
      providerOrderId: usPay.providerOrderId,
      status: 'FAILED',
      amountMinor: usOrder.totalPaise,
      currencyCode: 'USD',
    });
    const lateFailRes = await fetch(`${baseUrl}/webhooks/stripe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'stripe-signature': signStripe(lateFailBody, tsSec, stripeSecret),
      },
      body: lateFailBody,
    });
    assert.equal(lateFailRes.status, 200);
    assert.equal(
      ((await lateFailRes.json()).data as PaymentWebhookResultDto).processingStatus,
      'IGNORED_OUT_OF_ORDER',
    );

    // Cross-tenant isolation: IN owner cannot view US order payments
    const crossRead = await api('GET', `/orders/${usOrder.id}/payments`, undefined, inSession);
    assert.equal(crossRead.status, 404);
    assert.notEqual(inTenantId, usTenantId);

    // US owner sees payment record & sanitized audit log
    const listRes = await api('GET', `/orders/${usOrder.id}/payments`, undefined, usSession);
    assert.equal(listRes.status, 200);
    const payments = listRes.json.data as PaymentRecordDto[];
    assert.equal(payments[0].provider, 'STRIPE');
    assert.equal(payments[0].status, 'PAID');

    const auditRes = await api('GET', '/restaurant/audit-logs?limit=20', undefined, usSession);
    assert.equal(auditRes.status, 200);
    const serializedAudit = JSON.stringify(auditRes.json.data as AuditLogDto[]);
    assert.equal(serializedAudit.includes(stripeSecret), false);
    assert.equal(serializedAudit.includes(cfSecret), false);
  });

  it('handles failed payments and provider-matched reconciliation cleanly', async () => {
    const deOrder = await createOrder(deToken, deItemId, 'key_de_5b_fail');
    const dePayRes = await api('POST', `/public/qr/${deToken}/orders/${deOrder.id}/payment-session`, {});
    assert.equal(dePayRes.status, 201);
    const dePay = dePayRes.json.data as PaymentSessionCreatedDto;
    assert.equal(dePay.provider, 'ADYEN');

    mockAdyen.nextVerifyStatus = 'FAILED';
    const reconcile = await api('POST', `/orders/${deOrder.id}/payments/reconcile`, {}, deSession);
    assert.equal(reconcile.status, 200);
    const recData = reconcile.json.data as PaymentReconcileResultDto;
    assert.equal(recData.payment?.provider, 'ADYEN');
    assert.equal(recData.verifiedStatus, 'FAILED');
    assert.equal(recData.order.status, 'PAYMENT_FAILED');
  });

  it('preserves Cashfree raw-body webhook compatibility and rejects unknown webhook providers', async () => {
    const unknownWh = await fetch(`${baseUrl}/webhooks/unknownpay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(unknownWh.status, 404);

    const ts = String(Date.now());
    const rawBody = JSON.stringify({
      type: 'PAYMENT_SUCCESS_WEBHOOK',
      data: { order: { order_id: 'bf_missing_cf_order' } },
    });
    const cfRes = await fetch(`${baseUrl}/webhooks/cashfree`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-webhook-timestamp': ts,
        'x-webhook-signature': signCashfree(rawBody, ts, cfSecret),
      },
      body: rawBody,
    });
    assert.equal(cfRes.status, 200);
    assert.equal(((await cfRes.json()).data as PaymentWebhookResultDto).processingStatus, 'UNMATCHED');
  });
});
