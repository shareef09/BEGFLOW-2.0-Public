import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import cookieParser from 'cookie-parser';
import { createIsolatedMemoryStore } from '../../server/modules/catalog/factory.ts';
import { createPhase2Router } from '../../server/routes/phase2Routes.ts';
import { createMultiProviderWebhookHandler } from '../../server/routes/phase5Routes.ts';
import { StripePaymentAdapter } from '../../server/modules/payments/stripeAdapter.ts';
import { PaymentProviderRegistry } from '../../server/modules/payments/providerRegistry.ts';
import {
  errorHandlerMiddleware,
  notFoundApiHandler,
} from '../../server/middleware/errorHandler.ts';
import { requestIdMiddleware } from '../../server/middleware/security.ts';
import type {
  ActiveSessionDto,
  ClaimedPrintJobDto,
  KdsTicketDto,
  OrderDetailDto,
  PaymentSessionCreatedDto,
  PrintBridgeDeviceDto,
  PrintBridgeProvisionedDto,
  PrinterDto,
  PrintJobDto,
  PublicOrderCreatedDto,
  TableQrBundleDto,
} from '../../shared/types/contracts.ts';

interface ClientSession {
  cookieHeader: string;
  csrfToken: string;
  session: ActiveSessionDto;
}

function extractCookies(res: Response): string {
  const setCookies =
    typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  return setCookies.map((raw) => raw.split(';')[0]).join('; ');
}

function signStripe(rawBody: string, tsSec: number, secret: string): string {
  const sig = crypto
    .createHmac('sha256', secret)
    .update(`${tsSec}.${rawBody}`, 'utf8')
    .digest('hex');
  return `t=${tsSec},v1=${sig}`;
}

describe('BEGFLOW 2.0 — Phase 6B Local Print Bridge API, Lifecycle, RBAC & Tenant Isolation', () => {
  const fakeStripeSecret = 'fake_stripe_secret_6b';
  const fakeStripeWebhook = 'fake_stripe_wh_6b';
  const stripeSessions = new Map<
    string,
    { id: string; currency: string; amountTotal: number; paymentStatus: string; status: string }
  >();
  let stripeSeq = 0;

  const stripeAdapter = new StripePaymentAdapter({
    env: 'SANDBOX',
    secretKey: fakeStripeSecret,
    webhookSecret: fakeStripeWebhook,
    apiVersion: '2025-02-24.acacia',
    timeoutMs: 5000,
    returnUrlBase: 'https://begflow-test.example.invalid',
    supportedCountries: ['DE', 'US', 'GB'],
    supportedCurrencies: ['EUR', 'USD', 'GBP'],
    fetchImpl: async (url, init) => {
      const urlStr = String(url);
      if (init?.method === 'POST' && urlStr.endsWith('/v1/checkout/sessions')) {
        const params = new URLSearchParams(String(init.body ?? ''));
        stripeSeq += 1;
        const id = `cs_6b_${stripeSeq}`;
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
            url: `https://checkout.stripe.test/pay/${id}`,
            expires_at: Math.floor(Date.now() / 1000) + 1800,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      const getMatch = urlStr.match(/\/v1\/checkout\/sessions\/([^?]+)/);
      if (getMatch) {
        const rec = stripeSessions.get(decodeURIComponent(getMatch[1]));
        if (!rec) return new Response('{}', { status: 404 });
        return new Response(
          JSON.stringify({
            id: rec.id,
            status: rec.status,
            payment_status: rec.paymentStatus,
            amount_total: rec.amountTotal,
            currency: rec.currency,
            payment_method_types: ['card'],
            payment_intent:
              rec.paymentStatus === 'paid'
                ? { id: `pi_${rec.id}`, status: 'succeeded', amount_received: rec.amountTotal }
                : undefined,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    },
  });

  const registry = new PaymentProviderRegistry([stripeAdapter]);
  const store = createIsolatedMemoryStore();
  let server: http.Server;
  let baseUrl = '';

  before(async () => {
    const app = express();
    app.use(requestIdMiddleware);
    app.use(cookieParser());
    app.use(
      express.json({
        limit: '512kb',
        verify: (req, _res, buf) => {
          (req as express.Request).rawBody = buf.toString('utf8');
        },
      }),
    );
    app.post(
      '/api/v1/webhooks/:provider',
      createMultiProviderWebhookHandler(store, { providerRegistry: registry }),
    );
    app.use(
      '/api/v1',
      createPhase2Router(store, {
        providerRegistry: registry,
        publicQrMaxRequests: 200,
        publicOrderMaxRequests: 200,
        onboardingMaxRequests: 50,
        bridgePollMaxRequests: 200,
      }),
    );
    app.use(notFoundApiHandler);
    app.use(errorHandlerMiddleware);

    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function apiJson<T>(
    path: string,
    opts: {
      method?: string;
      body?: unknown;
      session?: ClientSession;
      bridgeToken?: string;
    } = {},
  ): Promise<{ status: number; data: T; error?: { code: string; message: string }; cookies: string }> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    if (opts.session) {
      headers.Cookie = opts.session.cookieHeader;
      if (opts.method && opts.method !== 'GET') {
        headers['x-csrf-token'] = opts.session.csrfToken;
      }
    }
    if (opts.bridgeToken) {
      headers.Authorization = `Bearer ${opts.bridgeToken}`;
    }
    const res = await fetch(`${baseUrl}${path}`, {
      method: opts.method ?? 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const cookies = extractCookies(res);
    const json = (await res.json()) as { data: T; error?: { code: string; message: string } };
    return { status: res.status, data: json.data, error: json.error, cookies };
  }

  async function onboardTenant(slug: string, countryCode: string, currencyCode: string, timeZone: string) {
    const res = await apiJson<{ restaurant: { id: string }; session: ActiveSessionDto }>(
      '/restaurants/onboard',
      {
        method: 'POST',
        body: {
          slug,
          legalName: `${slug} Legal Ltd`,
          displayName: `Bistro ${slug}`,
          ownerName: 'Owner Test',
          ownerEmail: `owner@${slug}.test`,
          ownerPassword: 'StrongPassword123',
          countryCode,
          currencyCode,
          timeZone,
          taxRegistered: true,
          taxName: 'VAT',
          defaultTaxRateBps: 1000,
        },
      },
    );
    assert.equal(res.status, 201);
    return {
      cookieHeader: res.cookies,
      csrfToken: res.data.session.csrfToken,
      session: res.data.session,
    } as ClientSession;
  }

  async function switchDevRole(owner: ClientSession, role: string): Promise<ClientSession> {
    const res = await apiJson<ActiveSessionDto>('/auth/dev-role-session', {
      method: 'POST',
      session: owner,
      body: { role },
    });
    assert.equal(res.status, 200);
    return {
      cookieHeader: res.cookies || owner.cookieHeader,
      csrfToken: res.data.csrfToken,
      session: res.data,
    };
  }

  it('runs complete Phase 6B print bridge workflow, RBAC, retries, idempotency, security, and cross-tenant isolation', async () => {
    const ownerA = await onboardTenant('pb-bistro-a', 'DE', 'EUR', 'Europe/Berlin');
    const ownerB = await onboardTenant('pb-bistro-b', 'GB', 'GBP', 'Europe/London');

    // Configure Stripe for Tenant A
    const cfgRes = await apiJson('/payments/settings', {
      method: 'PUT',
      session: ownerA,
      body: { preferredProvider: 'STRIPE', enabledProviders: ['STRIPE'] },
    });
    assert.equal(cfgRes.status, 200);

    // Seed category, item, variant, addon, table for Tenant A
    const cat = await apiJson<{ id: string }>('/menu/categories', {
      method: 'POST',
      session: ownerA,
      body: { name: 'Mains', sortOrder: 0, isActive: true },
    });
    const item = await apiJson<{ id: string }>('/menu/items', {
      method: 'POST',
      session: ownerA,
      body: {
        categoryId: cat.data.id,
        name: 'Woodfired Margherita',
        pricePaise: 1500,
        taxRateBps: 1000,
        isVeg: true,
        isAvailable: true,
        sortOrder: 0,
      },
    });
    const qrRes = await apiJson<TableQrBundleDto>('/tables', {
      method: 'POST',
      session: ownerA,
      body: { tableCode: 'T4', displayName: 'Window 4', seatingCapacity: 4 },
    });

    // Create unpaid order
    const orderRes = await apiJson<PublicOrderCreatedDto>(
      `/public/qr/${encodeURIComponent(qrRes.data.token)}/orders`,
      {
        method: 'POST',
        body: {
          idempotencyKey: 'pb-order-key-001',
          customerName: 'Guest Alice',
          customerPhone: '+491701234567',
          items: [{ menuItemId: item.data.id, quantity: 2, notes: 'Crispy crust' }],
        },
      },
    );
    assert.equal(orderRes.status, 201);
    const orderId = orderRes.data.order.id;

    // 1. Register Bridge Device A -> token shown ONCE, never returned in list
    const regA = await apiJson<PrintBridgeProvisionedDto>('/print-bridges', {
      method: 'POST',
      session: ownerA,
      body: { deviceName: 'Kitchen Host A', osPlatform: 'LINUX', tokenTtlDays: 30 },
    });
    assert.equal(regA.status, 201);
    assert.ok(regA.data.deviceToken.startsWith('bfb_'));
    const tokenA1 = regA.data.deviceToken;

    const listDevA = await apiJson<PrintBridgeDeviceDto[]>('/print-bridges', { session: ownerA });
    assert.equal(listDevA.status, 200);
    assert.equal(listDevA.data.length, 1);
    assert.equal('deviceToken' in listDevA.data[0], false);
    assert.equal('deviceTokenHash' in listDevA.data[0], false);

    // 2. Rotate token -> old token immediately rejected with 401
    const rotA = await apiJson<PrintBridgeProvisionedDto>(
      `/print-bridges/${regA.data.device.id}/rotate-token`,
      { method: 'POST', session: ownerA, body: { tokenTtlDays: 60 } },
    );
    assert.equal(rotA.status, 200);
    const tokenA2 = rotA.data.deviceToken;
    assert.notEqual(tokenA1, tokenA2);

    const oldTokenTry = await apiJson('/print-bridge/jobs/claim', {
      method: 'POST',
      bridgeToken: tokenA1,
      body: { maxJobs: 5 },
    });
    assert.equal(oldTokenTry.status, 401);

    // 3. Printer creation: cross-tenant device rejected (404), incompatible driver rejected (400)
    const crossPrinter = await apiJson('/printers', {
      method: 'POST',
      session: ownerB,
      body: {
        bridgeDeviceId: regA.data.device.id,
        name: 'Cross Spoof',
        transport: 'USB',
        driverProtocol: 'ESCPOS',
        endpointHint: 'USB001',
        paperWidthMm: 80,
      },
    });
    assert.equal(crossPrinter.status, 404);

    const incompatPrinter = await apiJson('/printers', {
      method: 'POST',
      session: ownerA,
      body: {
        bridgeDeviceId: regA.data.device.id,
        name: 'Bad Combo',
        transport: 'BLUETOOTH',
        driverProtocol: 'NETWORK_RAW_9100',
        endpointHint: 'BT-001',
        paperWidthMm: 58,
      },
    });
    assert.equal(incompatPrinter.status, 400);

    const printerA = await apiJson<PrinterDto>('/printers', {
      method: 'POST',
      session: ownerA,
      body: {
        bridgeDeviceId: regA.data.device.id,
        name: 'Hot Kitchen Epson',
        transport: 'WIFI_LAN',
        driverProtocol: 'NETWORK_RAW_9100',
        endpointHint: '192.168.10.25:9100',
        paperWidthMm: 80,
        copies: 1,
        isDefaultKitchen: true,
        isActive: true,
      },
    });
    assert.equal(printerA.status, 201);
    assert.equal(printerA.data.isDefaultKitchen, true);

    // 4. Unpaid order print MUST be blocked (409)
    const unpaidPrint = await apiJson('/print-jobs/reprint', {
      method: 'POST',
      session: ownerA,
      body: { orderId },
    });
    assert.equal(unpaidPrint.status, 409);
    assert.equal(unpaidPrint.error?.code, 'ORDER_NOT_PRINT_ELIGIBLE');

    // 5. Pay order via verified Stripe webhook -> order transitions to PAID
    const payInit = await apiJson<PaymentSessionCreatedDto>(
      `/public/qr/${encodeURIComponent(qrRes.data.token)}/orders/${orderId}/payment-session`,
      { method: 'POST', body: { provider: 'STRIPE' } },
    );
    assert.equal(payInit.status, 201);
    const csRec = stripeSessions.get(payInit.data.providerOrderId)!;
    csRec.paymentStatus = 'paid';
    csRec.status = 'complete';

    const whBody = JSON.stringify({
      id: 'evt_6b_paid_1',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: csRec.id,
          object: 'checkout.session',
          payment_intent: `pi_${csRec.id}`,
          payment_status: 'paid',
          status: 'complete',
          amount_total: csRec.amountTotal,
          currency: csRec.currency,
        },
      },
    });
    const whRes = await fetch(`${baseUrl}/webhooks/stripe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'stripe-signature': signStripe(whBody, Math.floor(Date.now() / 1000), fakeStripeWebhook),
      },
      body: whBody,
    });
    const whText = await whRes.text();
    assert.equal(whRes.status, 200, whText);

    // 6. KDS ACCEPT auto-enqueues ONE kitchen ticket job to the default printer
    const kitchenStaff = await switchDevRole(ownerA, 'KITCHEN_STAFF');
    const acceptRes = await apiJson<KdsTicketDto>(`/kds/tickets/${orderId}/action`, {
      method: 'POST',
      session: kitchenStaff,
      body: { action: 'ACCEPT' },
    });
    assert.equal(acceptRes.status, 200);
    assert.equal(acceptRes.data.orderStatus, 'ACCEPTED');

    const jobsAfterAccept = await apiJson<PrintJobDto[]>('/print-jobs', { session: kitchenStaff });
    assert.equal(jobsAfterAccept.status, 200);
    assert.equal(jobsAfterAccept.data.length, 1);
    const autoJob = jobsAfterAccept.data[0];
    assert.equal(autoJob.status, 'QUEUED');
    assert.equal(autoJob.jobType, 'KOT');
    assert.match(String(autoJob.ticketText), /\[ PAID \]/);
    assert.doesNotMatch(String(autoJob.ticketText), /subtotal|tax|15\.00|16\.50|491701234567|€|\bEUR\b/i);

    // 7. Duplicate idempotency key returns existing job without creating duplicate
    const dupReprint = await apiJson<{ job: PrintJobDto; idempotentReplay: boolean }>(
      '/print-jobs/reprint',
      {
        method: 'POST',
        session: kitchenStaff,
        body: { orderId, idempotencyKey: 'kot-reprint-idem-1', reason: 'Paper jammed' },
      },
    );
    assert.equal(dupReprint.status, 201);
    assert.equal(dupReprint.data.idempotentReplay, false);

    const dupReprintReplay = await apiJson<{ job: PrintJobDto; idempotentReplay: boolean }>(
      '/print-jobs/reprint',
      {
        method: 'POST',
        session: kitchenStaff,
        body: { orderId, idempotencyKey: 'kot-reprint-idem-1', reason: 'Retry click' },
      },
    );
    assert.equal(dupReprintReplay.status, 200);
    assert.equal(dupReprintReplay.data.idempotentReplay, true);
    assert.equal(dupReprintReplay.data.job.id, dupReprint.data.job.id);

    // 8. Bridge health report + claim -> PROCESSING (NOT PRINTED yet!)
    const healthRes = await apiJson<PrintBridgeDeviceDto>('/print-bridge/health', {
      method: 'POST',
      bridgeToken: tokenA2,
      body: {
        status: 'ONLINE',
        agentVersion: '1.0.0',
        printers: [{ printerId: printerA.data.id, status: 'ONLINE' }],
      },
    });
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.data.healthStatus, 'ONLINE');

    const claimed = await apiJson<ClaimedPrintJobDto[]>('/print-bridge/jobs/claim', {
      method: 'POST',
      bridgeToken: tokenA2,
      body: { maxJobs: 5 },
    });
    assert.equal(claimed.status, 200);
    assert.equal(claimed.data.length, 2);

    const checkMid = await apiJson<PrintJobDto>(`/print-jobs/${autoJob.id}`, { session: ownerA });
    assert.equal(checkMid.data.status, 'PROCESSING');
    assert.equal(checkMid.data.printedAt, null);

    // 9. Valid ack PRINTED transitions autoJob -> PRINTED; order/payment status untouched!
    const ackOk = await apiJson<PrintJobDto>(`/print-bridge/jobs/${autoJob.id}/ack`, {
      method: 'POST',
      bridgeToken: tokenA2,
      body: { outcome: 'PRINTED', driverStatus: 'OK' },
    });
    assert.equal(ackOk.status, 200);
    assert.equal(ackOk.data.status, 'PRINTED');
    assert.ok(ackOk.data.printedAt);

    // Cancelling a PRINTED job fails 409
    const cancelPrinted = await apiJson(`/print-jobs/${autoJob.id}/cancel`, {
      method: 'POST',
      session: ownerA,
      body: {},
    });
    assert.equal(cancelPrinted.status, 409);

    // 10. Failed ack sanitizes secret error, retry allowed up to maxAttempts, then cancelled
    const reprintId = dupReprint.data.job.id;
    const ackFail1 = await apiJson<PrintJobDto>(`/print-bridge/jobs/${reprintId}/ack`, {
      method: 'POST',
      bridgeToken: tokenA2,
      body: { outcome: 'FAILED', errorMessage: 'Cover open Bearer secretXYZ', retryable: true },
    });
    assert.equal(ackFail1.status, 200);
    assert.equal(ackFail1.data.status, 'FAILED');
    assert.doesNotMatch(String(ackFail1.data.lastError), /secretXYZ/);

    const retry1 = await apiJson<PrintJobDto>(`/print-jobs/${reprintId}/retry`, {
      method: 'POST',
      session: kitchenStaff,
    });
    assert.equal(retry1.status, 200);
    assert.equal(retry1.data.status, 'QUEUED');

    const cancelRes = await apiJson<PrintJobDto>(`/print-jobs/${reprintId}/cancel`, {
      method: 'POST',
      session: ownerA,
      body: { reason: 'Customer left' },
    });
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.data.status, 'CANCELLED');

    // Verify order status & payment status were NEVER mutated by printing
    const orderAfter = await apiJson<OrderDetailDto>(`/orders/${orderId}`, { session: ownerA });
    assert.equal(orderAfter.status, 200);
    assert.equal(orderAfter.data.status, 'ACCEPTED');
    assert.equal(orderAfter.data.paymentStatus, 'PAID');

    // 11. RBAC checks: WAITER denied (403); KITCHEN_STAFF cannot manage printers/bridges (403)
    const waiter = await switchDevRole(ownerA, 'WAITER');
    assert.equal((await apiJson('/print-bridges', { session: waiter })).status, 403);
    assert.equal((await apiJson('/printers', { session: waiter })).status, 403);
    assert.equal((await apiJson('/print-jobs', { session: waiter })).status, 403);

    assert.equal(
      (
        await apiJson('/print-bridges', {
          method: 'POST',
          session: kitchenStaff,
          body: { deviceName: 'Unauthorized Host', osPlatform: 'WINDOWS' },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await apiJson(`/print-jobs/${autoJob.id}/cancel`, {
          method: 'POST',
          session: kitchenStaff,
          body: {},
        })
      ).status,
      403,
    );

    // 12. Cross-tenant isolation: Tenant B cannot read/cancel/retry Tenant A resources (404)
    assert.equal((await apiJson(`/print-jobs/${autoJob.id}`, { session: ownerB })).status, 404);
    assert.equal(
      (await apiJson(`/print-bridges/${regA.data.device.id}/revoke`, { method: 'POST', session: ownerB })).status,
      404,
    );

    // 13. Revoke bridge device -> future device calls return 401
    const revokeRes = await apiJson<PrintBridgeDeviceDto>(
      `/print-bridges/${regA.data.device.id}/revoke`,
      { method: 'POST', session: ownerA },
    );
    assert.equal(revokeRes.status, 200);
    assert.ok(revokeRes.data.revokedAt);

    const revokedClaim = await apiJson('/print-bridge/jobs/claim', {
      method: 'POST',
      bridgeToken: tokenA2,
      body: { maxJobs: 5 },
    });
    assert.equal(revokedClaim.status, 401);
  });
});
