import { Router, type Request, type Response, type NextFunction } from 'express';
import { env } from '../config/env.ts';
import { createRequireAuth, requireAnyPermission } from '../middleware/authContext.ts';
import { AppError } from '../middleware/errorHandler.ts';
import { createRateLimiter } from '../middleware/security.ts';
import {
  sha256Hex,
  verifyCashfreeWebhookSignature,
  verifyTableQrToken,
} from '../modules/security/crypto.ts';
import {
  buildProviderOrderId,
  CashfreePaymentAdapter,
} from '../modules/payments/cashfreeAdapter.ts';
import { StripePaymentAdapter } from '../modules/payments/stripeAdapter.ts';
import { AdyenPaymentAdapter } from '../modules/payments/adyenAdapter.ts';
import { PayPalPaymentAdapter } from '../modules/payments/paypalAdapter.ts';
import {
  evaluateAdapterEligibility,
  normalizeProviderCode,
  PaymentProviderRegistry,
} from '../modules/payments/providerRegistry.ts';
import { mapCashfreeStatusToPaymentState } from '../modules/payments/paymentState.ts';
import { majorUnitsToMinorUnits } from '../../shared/money.ts';
import type { CatalogStore } from '../modules/catalog/store.ts';
import type {
  ApiSuccessEnvelope,
  PaymentProviderAdapter,
  PaymentSessionCreatedDto,
} from '../../shared/types/contracts.ts';
import {
  cashfreeWebhookEnvelopeSchema,
  createPaymentSessionSchema,
  paymentListQuerySchema,
  updateTenantPaymentSettingsSchema,
  uuidSchema,
  verifyPaymentRequestSchema,
} from '../../shared/validation/schemas.ts';

function ok<T>(requestId: string, data: T): ApiSuccessEnvelope<T> {
  return {
    data,
    meta: {
      requestId,
      timestamp: new Date().toISOString(),
    },
  };
}

export function createDefaultCashfreeAdapter(): CashfreePaymentAdapter {
  return new CashfreePaymentAdapter({
    env: env.cashfree.env,
    clientId: env.cashfree.clientId,
    clientSecret: env.cashfree.clientSecret,
    apiVersion: env.cashfree.apiVersion,
    supportedCountries: env.cashfree.supportedCountries,
    supportedCurrencies: env.cashfree.supportedCurrencies,
    timeoutMs: env.cashfree.timeoutMs,
    returnUrlBase: env.cashfree.returnUrlBase,
  });
}

export function createDefaultPaymentProviderRegistry(): PaymentProviderRegistry {
  return new PaymentProviderRegistry([
    createDefaultCashfreeAdapter(),
    new StripePaymentAdapter({
      env: env.stripe.env,
      secretKey: env.stripe.secretKey,
      webhookSecret: env.stripe.webhookSecret,
      apiVersion: env.stripe.apiVersion,
      timeoutMs: env.stripe.timeoutMs,
      returnUrlBase: env.stripe.returnUrlBase,
      supportedCountries: env.stripe.supportedCountries,
      supportedCurrencies: env.stripe.supportedCurrencies,
    }),
    new AdyenPaymentAdapter({
      env: env.adyen.env,
      apiKey: env.adyen.apiKey,
      merchantAccount: env.adyen.merchantAccount,
      hmacKey: env.adyen.hmacKey,
      liveEndpointUrlPrefix: env.adyen.liveEndpointUrlPrefix,
      apiVersion: env.adyen.apiVersion,
      timeoutMs: env.adyen.timeoutMs,
      returnUrlBase: env.adyen.returnUrlBase,
      supportedCountries: env.adyen.supportedCountries,
      supportedCurrencies: env.adyen.supportedCurrencies,
    }),
    new PayPalPaymentAdapter({
      env: env.paypal.env,
      clientId: env.paypal.clientId,
      clientSecret: env.paypal.clientSecret,
      webhookId: env.paypal.webhookId,
      merchantId: env.paypal.merchantId || undefined,
      timeoutMs: env.paypal.timeoutMs,
      returnUrlBase: env.paypal.returnUrlBase,
      supportedCountries: env.paypal.supportedCountries,
      supportedCurrencies: env.paypal.supportedCurrencies,
    }),
  ]);
}

export interface Phase5PaymentOptions {
  paymentAdapter?: PaymentProviderAdapter;
  providerRegistry?: PaymentProviderRegistry;
  webhookSecret?: string;
  webhookSecrets?: Record<string, string>;
  publicOrderMaxRequests?: number;
  maxWebhookAgeMs?: number;
}

function resolveRegistry(options: Phase5PaymentOptions): PaymentProviderRegistry {
  if (options.providerRegistry) return options.providerRegistry;
  if (options.paymentAdapter) return new PaymentProviderRegistry([options.paymentAdapter]);
  return createDefaultPaymentProviderRegistry();
}

function resolveAdapterMode(adapter: PaymentProviderAdapter): 'SANDBOX' | 'PRODUCTION' {
  if ('mode' in adapter && (adapter as { mode?: unknown }).mode === 'PRODUCTION') {
    return 'PRODUCTION';
  }
  return env.cashfree.env === 'PRODUCTION' ? 'PRODUCTION' : 'SANDBOX';
}

function collectLowerHeaders(req: Request): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (typeof v === 'string') {
      out[k.toLowerCase()] = v;
    } else if (Array.isArray(v) && typeof v[0] === 'string') {
      out[k.toLowerCase()] = v[0];
    }
  }
  return out;
}

function assertAdapterReadyForCurrency(
  adapter: PaymentProviderAdapter,
  currencyCode: string,
): void {
  if (!adapter.isConfigured()) {
    throw new AppError(
      503,
      adapter.providerCode.toUpperCase() === 'CASHFREE'
        ? 'CASHFREE_NOT_CONFIGURED'
        : 'PAYMENT_PROVIDER_NOT_CONFIGURED',
      'Online payment gateway credentials are not configured in this environment.',
    );
  }
  const normalized = currencyCode.trim().toUpperCase();
  if (adapter.supportedCurrencies !== '*' && !adapter.supportedCurrencies.includes(normalized)) {
    throw new AppError(
      409,
      'PAYMENT_CURRENCY_UNSUPPORTED',
      `${adapter.displayName ?? adapter.providerCode} is not configured to accept ${normalized} payments for this merchant account.`,
      {
        provider: adapter.providerCode,
        currencyCode: normalized,
        supportedCurrencies: adapter.supportedCurrencies,
      },
    );
  }
}

function parseWebhookReportedAmountMinor(
  rawAmount: number | string | undefined,
  rawCurrency: string | undefined,
): number | null {
  if (rawAmount === undefined || !rawCurrency) return null;
  try {
    return majorUnitsToMinorUnits(rawAmount, rawCurrency);
  } catch {
    return -1; // Sentinel mismatch value so callers reject cleanly instead of bypassing verification
  }
}

/**
 * Raw-body HMAC-SHA256 Cashfree webhook handler (preserved from Step 5).
 * Mounted WITHOUT cookie auth or CSRF middleware; authenticated strictly by HMAC-SHA256
 * over `${x-webhook-timestamp}${rawBody}` and replay-window freshness check.
 * Also performs server-to-server status verification before confirming PAID when configured.
 */
export function createCashfreeWebhookHandler(
  store: CatalogStore,
  options: Phase5PaymentOptions = {},
) {
  const adapter =
    options.paymentAdapter ??
    options.providerRegistry?.get('CASHFREE') ??
    createDefaultCashfreeAdapter();
  const resolveSecret = () =>
    options.webhookSecret ??
    options.webhookSecrets?.CASHFREE ??
    env.cashfree.webhookSecret;

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const secretKey = resolveSecret();
      if (!secretKey) {
        res.status(503).json({
          error: {
            code: 'PAYMENT_PROVIDER_NOT_CONFIGURED',
            message: 'Cashfree webhook secret is not configured in this environment.',
            requestId: req.requestId,
          },
        });
        return;
      }

      const rawBody = req.rawBody ?? '';
      const verification = verifyCashfreeWebhookSignature({
        rawBody,
        timestampHeader: req.header('x-webhook-timestamp'),
        signatureHeader: req.header('x-webhook-signature'),
        secretKey,
        maxAgeMs: options.maxWebhookAgeMs,
      });

      if (!verification.valid) {
        res.status(400).json({
          error: {
            code: 'INVALID_WEBHOOK_SIGNATURE',
            message: `Cashfree webhook rejected: ${verification.reason}.`,
            requestId: req.requestId,
          },
        });
        return;
      }

      let decodedJson: unknown;
      try {
        decodedJson = JSON.parse(rawBody);
      } catch {
        res.status(400).json({
          error: {
            code: 'INVALID_WEBHOOK_PAYLOAD',
            message: 'Webhook body is not valid JSON.',
            requestId: req.requestId,
          },
        });
        return;
      }

      const parsed = cashfreeWebhookEnvelopeSchema.safeParse(decodedJson);
      if (!parsed.success) {
        res.status(400).json({
          error: {
            code: 'INVALID_WEBHOOK_PAYLOAD',
            message: 'Webhook payload failed schema validation.',
            requestId: req.requestId,
          },
        });
        return;
      }

      const envelope = parsed.data;
      const eventType = envelope.type.trim().toUpperCase();
      const orderData = envelope.data?.order;
      const paymentData = envelope.data?.payment;
      const providerOrderId = orderData?.order_id?.trim() || null;
      const providerPaymentId =
        paymentData?.cf_payment_id !== undefined ? String(paymentData.cf_payment_id) : null;
      const payloadSha256 = sha256Hex(rawBody);

      const headerEventId =
        req.header('x-webhook-id')?.trim() || req.header('x-idempotency-key')?.trim() || null;
      const eventId =
        headerEventId ||
        `${eventType}:${providerOrderId ?? 'none'}:${providerPaymentId ?? 'none'}:${payloadSha256.slice(0, 16)}`;

      const reportedCurrencyCode =
        (paymentData?.payment_currency ?? orderData?.order_currency)?.trim().toUpperCase() || null;
      const reportedAmountMinor = parseWebhookReportedAmountMinor(
        paymentData?.payment_amount ?? orderData?.order_amount,
        reportedCurrencyCode ?? undefined,
      );

      let incomingEventKind: 'PAYMENT' | 'ORDER_EXPIRED' | 'ORDER_CANCELLED' = 'PAYMENT';
      let rawStatus = paymentData?.payment_status ?? orderData?.order_status;
      if (eventType.includes('EXPIRED')) {
        incomingEventKind = 'ORDER_EXPIRED';
        rawStatus = 'EXPIRED';
      } else if (eventType.includes('CANCEL')) {
        incomingEventKind = 'ORDER_CANCELLED';
        rawStatus = 'CANCELLED';
      } else if (eventType.includes('SUCCESS') && !rawStatus) {
        rawStatus = 'PAID';
      } else if (eventType.includes('FAILED') && !rawStatus) {
        rawStatus = 'FAILED';
      }

      let incomingPaymentStatus = mapCashfreeStatusToPaymentState(rawStatus);
      let s2sVerified = false;
      let verifiedMethodSummary =
        paymentData?.payment_group ??
        (typeof paymentData?.payment_method === 'object' && paymentData?.payment_method !== null
          ? Object.keys(paymentData.payment_method as Record<string, unknown>)[0]
          : null);
      let failureReason = paymentData?.payment_message ?? null;

      // Critical security control: when a webhook claims PAID, cross-check via Cashfree S2S
      // before transitioning the order to PAID whenever the provider adapter is configured.
      if (incomingPaymentStatus === 'PAID' && providerOrderId && adapter.isConfigured()) {
        if (
          reportedCurrencyCode &&
          reportedAmountMinor !== null &&
          reportedAmountMinor >= 0
        ) {
          const s2s = await adapter.verifyOrderStatusServerSide({
            providerOrderId,
            expectedAmountMinor: reportedAmountMinor,
            expectedCurrencyCode: reportedCurrencyCode,
          });
          if (s2s.status === 'PAID') {
            s2sVerified = true;
            if (s2s.paymentMethodSummary) verifiedMethodSummary = s2s.paymentMethodSummary;
          } else {
            incomingPaymentStatus =
              s2s.status === 'NOT_INITIATED' ? 'PENDING' : s2s.status;
            failureReason = s2s.failureReason ?? 'S2S_STATUS_NOT_PAID';
          }
        } else {
          // Fail closed: never accept PAID when amount or currency is missing/unparseable.
          incomingPaymentStatus = 'PENDING';
          failureReason = 'MISSING_OR_INVALID_AMOUNT_OR_CURRENCY';
        }
      }

      const result = await store.processVerifiedPaymentWebhook({
        provider: adapter.providerCode,
        eventId,
        eventType,
        payloadSha256,
        providerOrderId,
        providerPaymentId,
        incomingPaymentStatus,
        incomingEventKind,
        reportedAmountMinor,
        reportedCurrencyCode,
        paymentMethodSummary: verifiedMethodSummary ?? null,
        failureReason,
        s2sVerified,
        requestId: req.requestId,
      });

      res.status(200).json(ok(req.requestId, result));
    } catch (err) {
      next(err);
    }
  };
}

/**
 * Step 5B generic multi-provider raw-body webhook handler (`POST /webhooks/:provider`).
 * Delegates signature verification and envelope parsing to the registered provider adapter,
 * fails closed if unconfigured or unimplemented, performs S2S verification before PAID,
 * and stores events idempotently scoped by (provider, event_id).
 */
export function createMultiProviderWebhookHandler(
  store: CatalogStore,
  options: Phase5PaymentOptions = {},
) {
  const registry = resolveRegistry(options);
  const cashfreeHandler = createCashfreeWebhookHandler(store, options);

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const code = normalizeProviderCode(String(req.params.provider ?? ''));
      if (!code) {
        res.status(404).json({
          error: {
            code: 'UNKNOWN_PAYMENT_PROVIDER',
            message: 'Payment provider webhook endpoint not found.',
            requestId: req.requestId,
          },
        });
        return;
      }

      if (code === 'CASHFREE') {
        await cashfreeHandler(req, res, next);
        return;
      }

      const adapter = registry.get(code);
      if (!adapter) {
        res.status(404).json({
          error: {
            code: 'UNKNOWN_PAYMENT_PROVIDER',
            message: 'Payment provider webhook endpoint not found.',
            requestId: req.requestId,
          },
        });
        return;
      }

      if ((!adapter.verifyWebhook && !adapter.verifyWebhookAsync) || !adapter.parseWebhookEvent) {
        res.status(501).json({
          error: {
            code: 'PAYMENT_PROVIDER_NOT_IMPLEMENTED',
            message: `${adapter.displayName ?? code} webhook handling is not enabled yet.`,
            requestId: req.requestId,
          },
        });
        return;
      }

      const rawBody = req.rawBody ?? '';
      const headers = collectLowerHeaders(req);
      const secretOverride = options.webhookSecrets?.[code];

      let decodedJson: unknown;
      let verifyResult;
      if (adapter.verifyWebhookAsync) {
        try {
          decodedJson = JSON.parse(rawBody);
        } catch {
          res.status(400).json({
            error: {
              code: 'INVALID_WEBHOOK_PAYLOAD',
              message: 'Webhook body is not valid JSON.',
              requestId: req.requestId,
            },
          });
          return;
        }
        verifyResult = await adapter.verifyWebhookAsync({
          rawBody,
          decodedJson,
          headers,
          secretOverride,
          maxAgeMs: options.maxWebhookAgeMs,
        });
      } else {
        verifyResult = adapter.verifyWebhook!({
          rawBody,
          headers,
          secretOverride,
          maxAgeMs: options.maxWebhookAgeMs,
        });
      }

      if (!verifyResult.valid) {
        if (verifyResult.reason === 'not_configured') {
          res.status(503).json({
            error: {
              code: 'PAYMENT_PROVIDER_NOT_CONFIGURED',
              message: `${adapter.displayName ?? code} webhook secret is not configured in this environment.`,
              requestId: req.requestId,
            },
          });
          return;
        }
        if (verifyResult.reason === 'not_implemented') {
          res.status(501).json({
            error: {
              code: 'PAYMENT_PROVIDER_NOT_IMPLEMENTED',
              message: `${adapter.displayName ?? code} webhook signature verification is not enabled yet.`,
              requestId: req.requestId,
            },
          });
          return;
        }
        res.status(400).json({
          error: {
            code: 'INVALID_WEBHOOK_SIGNATURE',
            message: `${adapter.displayName ?? code} webhook rejected: ${verifyResult.reason ?? 'invalid_signature'}.`,
            requestId: req.requestId,
          },
        });
        return;
      }

      if (decodedJson === undefined) {
        try {
          decodedJson = JSON.parse(rawBody);
        } catch {
          res.status(400).json({
            error: {
              code: 'INVALID_WEBHOOK_PAYLOAD',
              message: 'Webhook body is not valid JSON.',
              requestId: req.requestId,
            },
          });
          return;
        }
      }

      const payloadSha256 = sha256Hex(rawBody);
      const parsedEvent = adapter.parseWebhookEvent({
        rawBody,
        decodedJson,
        headers,
        payloadSha256,
      });
      if (!parsedEvent) {
        res.status(400).json({
          error: {
            code: 'INVALID_WEBHOOK_PAYLOAD',
            message: 'Webhook payload failed provider schema validation.',
            requestId: req.requestId,
          },
        });
        return;
      }

      let incomingPaymentStatus = parsedEvent.incomingPaymentStatus;
      let s2sVerified = false;
      let paymentMethodSummary = parsedEvent.paymentMethodSummary;
      let failureReason = parsedEvent.failureReason;

      // Cross-check server-to-server before confirming PAID whenever the adapter is configured,
      // is not merely a foundation stub, and does not rely on HMAC-verified webhooks as authoritative
      // (e.g., Adyen Checkout v71, where GET /sessions/{id} requires a browser sessionResult).
      if (
        incomingPaymentStatus === 'PAID' &&
        parsedEvent.providerOrderId &&
        adapter.isConfigured() &&
        (adapter.integrationStatus ?? 'IMPLEMENTED_ADAPTER') === 'IMPLEMENTED_ADAPTER' &&
        !adapter.webhookIsAuthoritative
      ) {
        if (
          parsedEvent.reportedCurrencyCode &&
          parsedEvent.reportedAmountMinor !== null &&
          parsedEvent.reportedAmountMinor >= 0
        ) {
          const s2s = await adapter.verifyOrderStatusServerSide({
            providerOrderId: parsedEvent.providerOrderId,
            expectedAmountMinor: parsedEvent.reportedAmountMinor,
            expectedCurrencyCode: parsedEvent.reportedCurrencyCode,
          });
          if (s2s.status === 'PAID') {
            s2sVerified = true;
            if (s2s.paymentMethodSummary) paymentMethodSummary = s2s.paymentMethodSummary;
          } else {
            incomingPaymentStatus = s2s.status === 'NOT_INITIATED' ? 'PENDING' : s2s.status;
            failureReason = s2s.failureReason ?? 'S2S_STATUS_NOT_PAID';
          }
        } else {
          // Fail closed: never accept PAID when amount or currency is missing/unparseable.
          incomingPaymentStatus = 'PENDING';
          failureReason = 'MISSING_OR_INVALID_AMOUNT_OR_CURRENCY';
        }
      }

      const result = await store.processVerifiedPaymentWebhook({
        provider: adapter.providerCode,
        eventId: parsedEvent.eventId,
        eventType: parsedEvent.eventType,
        payloadSha256,
        providerOrderId: parsedEvent.providerOrderId,
        providerPaymentId: parsedEvent.providerPaymentId,
        incomingPaymentStatus,
        incomingEventKind: parsedEvent.incomingEventKind,
        reportedAmountMinor: parsedEvent.reportedAmountMinor,
        reportedCurrencyCode: parsedEvent.reportedCurrencyCode,
        paymentMethodSummary,
        failureReason,
        s2sVerified,
        requestId: req.requestId,
      });

      res.status(200).json(ok(req.requestId, result));
    } catch (err) {
      next(err);
    }
  };
}

export function createPhase5Router(store: CatalogStore, options: Phase5PaymentOptions = {}) {
  const router = Router();
  const requireAuth = createRequireAuth(store);
  const registry = resolveRegistry(options);

  const publicPaymentLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: options.publicOrderMaxRequests ?? 30,
  });

  function verifyQrOrRespond(
    tokenRaw: string,
    requestId: string,
    res: Response,
  ): { tenantId: string; tableId: string; qrVersion: number } | null {
    const verified = verifyTableQrToken(tokenRaw, env.qrSigningSecret);
    if (!verified.valid) {
      res.status(403).json({
        error: {
          code: 'INVALID_QR_TOKEN',
          message: 'This table QR code could not be verified.',
          requestId,
        },
      });
      return null;
    }
    return {
      tenantId: verified.payload.tenantId,
      tableId: verified.payload.tableId,
      qrVersion: verified.payload.qrVersion,
    };
  }

  // ---------------------------------------------------------------------------
  // A. Public QR Customer Prepaid Checkout Session & Server-Side Verification
  // ---------------------------------------------------------------------------
  router.post(
    '/public/qr/:token/orders/:orderId/payment-session',
    publicPaymentLimiter,
    async (req, res, next) => {
      try {
        const verified = verifyQrOrRespond(String(req.params.token ?? ''), req.requestId, res);
        if (!verified) return;

        const orderId = uuidSchema.parse(req.params.orderId);
        // Reject any client-supplied amount, currency, status, or secrets via `.strict()`.
        const bodyParsed = createPaymentSessionSchema.parse(req.body ?? {});

        const scope = {
          tenantId: verified.tenantId,
          orderId,
          tableId: verified.tableId,
        };

        const [prep, region, settings] = await Promise.all([
          store.preparePaymentAttempt(scope),
          store.getTenantPaymentRegionByTenantId(verified.tenantId),
          store.getTenantPaymentSettingsByTenantId(verified.tenantId),
        ]);

        const adapter = registry.selectProvider({
          tenantId: verified.tenantId,
          countryCode: region.countryCode,
          currencyCode: prep.order.currency,
          settings,
          requestedProvider: bodyParsed.provider ?? null,
        });

        if (
          prep.reusablePayment &&
          (!bodyParsed.provider ||
            prep.reusablePayment.payment.provider.toUpperCase() ===
              adapter.providerCode.toUpperCase())
        ) {
          const dto: PaymentSessionCreatedDto = {
            paymentId: prep.reusablePayment.payment.id,
            orderId: prep.order.id,
            orderNumber: prep.order.orderNumber,
            provider: prep.reusablePayment.payment.provider,
            providerOrderId: prep.reusablePayment.payment.providerOrderId,
            paymentSessionId: prep.reusablePayment.paymentSessionId,
            status: prep.reusablePayment.payment.status,
            amountMinor: prep.reusablePayment.payment.amountMinor,
            currencyCode: prep.reusablePayment.payment.currencyCode,
            attemptNumber: prep.reusablePayment.payment.attemptNumber,
            expiresAt: prep.reusablePayment.payment.expiresAt,
            mode: resolveAdapterMode(adapter),
            reused: true,
            integrationStatus: adapter.integrationStatus ?? 'IMPLEMENTED_ADAPTER',
          };
          res.status(200).json(ok(req.requestId, dto));
          return;
        }

        const providerOrderId = buildProviderOrderId(prep.order.orderNumber, prep.nextAttemptNumber);
        const expiresAt = new Date(Date.now() + 30 * 60 * 1000);
        const checkout = await adapter.createPrepaidCheckout({
          tenantId: prep.order.tenantId,
          orderId: prep.order.id,
          orderNumber: prep.order.orderNumber,
          amountMinor: prep.order.totalPaise,
          currencyCode: prep.order.currency,
          countryCode: region.countryCode,
          providerOrderId,
          attemptNumber: prep.nextAttemptNumber,
          customerName: prep.order.customerName,
          customerPhone: prep.order.customerPhone,
          expiresAt,
        });

        if (!checkout.checkoutSessionId) {
          throw new AppError(
            502,
            'PAYMENT_SESSION_MISSING',
            'Payment provider did not return a checkout session identifier.',
          );
        }

        const saved = await store.recordCreatedPaymentSession({
          scope,
          provider: adapter.providerCode,
          providerOrderId: checkout.providerOrderId,
          paymentSessionId: checkout.checkoutSessionId,
          expiresAt: checkout.expiresAt ?? expiresAt.toISOString(),
          attemptNumber: prep.nextAttemptNumber,
          requestId: req.requestId,
        });

        const dto: PaymentSessionCreatedDto = {
          paymentId: saved.id,
          orderId: saved.orderId,
          orderNumber: saved.orderNumber,
          provider: saved.provider,
          providerOrderId: saved.providerOrderId,
          paymentSessionId: checkout.checkoutSessionId,
          status: saved.status,
          amountMinor: saved.amountMinor,
          currencyCode: saved.currencyCode,
          attemptNumber: saved.attemptNumber,
          expiresAt: saved.expiresAt,
          mode: resolveAdapterMode(adapter),
          reused: false,
          redirectUrl: checkout.redirectUrl ?? null,
          integrationStatus: adapter.integrationStatus ?? 'IMPLEMENTED_ADAPTER',
        };
        res.status(201).json(ok(req.requestId, dto));
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/public/qr/:token/orders/:orderId/verify-payment',
    publicPaymentLimiter,
    async (req, res, next) => {
      try {
        const verified = verifyQrOrRespond(String(req.params.token ?? ''), req.requestId, res);
        if (!verified) return;

        const orderId = uuidSchema.parse(req.params.orderId);
        // Strictly reject any client-sent status/amount/currency fields via `.strict()`.
        // Optional opaque `sessionResult` is forwarded directly to Adyen's S2S verifier.
        const bodyParsed = verifyPaymentRequestSchema.parse(req.body ?? {});

        const scope = {
          tenantId: verified.tenantId,
          orderId,
          tableId: verified.tableId,
        };

        const { order, payment, paymentSessionId } = await store.getLatestPaymentForOrderScope(scope);
        if (!payment) {
          res.json(
            ok(req.requestId, {
              order,
              payment: null,
              verifiedStatus: 'NOT_INITIATED',
              changed: false,
              message: 'No payment session has been initiated for this order yet.',
            }),
          );
          return;
        }

        if (order.status === 'PAID' || payment.status === 'PAID') {
          res.json(
            ok(req.requestId, {
              order,
              payment,
              verifiedStatus: payment.status,
              changed: false,
              message: 'Payment is confirmed on the server.',
            }),
          );
          return;
        }

        const adapter = registry.get(payment.provider);
        if (!adapter) {
          throw new AppError(
            503,
            'PAYMENT_PROVIDER_NOT_CONFIGURED',
            `Payment provider ${payment.provider} is not registered in this environment.`,
          );
        }
        assertAdapterReadyForCurrency(adapter, order.currency);

        const s2s = await adapter.verifyOrderStatusServerSide({
          providerOrderId: payment.providerOrderId,
          expectedAmountMinor: order.totalPaise,
          expectedCurrencyCode: order.currency,
          checkoutSessionId: paymentSessionId ?? null,
          sessionResult: bodyParsed.sessionResult ?? null,
        });

        const result = await store.applyVerifiedPaymentVerification({
          scope,
          paymentId: payment.id,
          verifiedStatus: s2s.status,
          providerPaymentId: s2s.providerPaymentId ?? null,
          paymentMethodSummary: s2s.paymentMethodSummary ?? null,
          failureReason: s2s.failureReason ?? null,
          amountMinorVerified: s2s.amountMinorVerified ?? null,
          currencyCodeVerified: s2s.currencyCodeVerified ?? null,
          verifiedAt: s2s.verifiedAt,
          actorType: 'CUSTOMER',
          requestId: req.requestId,
        });

        res.json(ok(req.requestId, result));
      } catch (err) {
        next(err);
      }
    },
  );

  // Server-side capture endpoint for two-step Orders v2 providers (e.g., PayPal).
  // Strictly rejects client-supplied status/amount/currency fields via `.strict()`.
  router.post(
    '/public/qr/:token/orders/:orderId/capture-payment',
    publicPaymentLimiter,
    async (req, res, next) => {
      try {
        const verified = verifyQrOrRespond(String(req.params.token ?? ''), req.requestId, res);
        if (!verified) return;

        const orderId = uuidSchema.parse(req.params.orderId);
        verifyPaymentRequestSchema.parse(req.body ?? {});

        const scope = {
          tenantId: verified.tenantId,
          orderId,
          tableId: verified.tableId,
        };

        const { order, payment } = await store.getLatestPaymentForOrderScope(scope);
        if (!payment) {
          throw new AppError(404, 'PAYMENT_NOT_FOUND', 'No payment session exists for this order.');
        }

        if (order.status === 'PAID' || payment.status === 'PAID') {
          res.json(
            ok(req.requestId, {
              order,
              payment,
              verifiedStatus: payment.status,
              changed: false,
              message: 'Payment is already confirmed on the server.',
            }),
          );
          return;
        }

        const adapter = registry.get(payment.provider);
        if (!adapter) {
          throw new AppError(
            503,
            'PAYMENT_PROVIDER_NOT_CONFIGURED',
            `Payment provider ${payment.provider} is not registered in this environment.`,
          );
        }
        if (!adapter.captureOrder) {
          throw new AppError(
            501,
            'PAYMENT_PROVIDER_NOT_IMPLEMENTED',
            `${adapter.displayName ?? payment.provider} does not support explicit order capture.`,
          );
        }
        assertAdapterReadyForCurrency(adapter, order.currency);

        const captured = await adapter.captureOrder({
          providerOrderId: payment.providerOrderId,
          expectedAmountMinor: order.totalPaise,
          expectedCurrencyCode: order.currency,
          idempotencyKey: `cap_${payment.providerOrderId}`.slice(0, 108),
        });

        const result = await store.applyVerifiedPaymentVerification({
          scope,
          paymentId: payment.id,
          verifiedStatus: captured.status,
          providerPaymentId: captured.providerPaymentId ?? null,
          paymentMethodSummary: captured.paymentMethodSummary ?? null,
          failureReason: captured.failureReason ?? null,
          amountMinorVerified: captured.amountMinorVerified ?? null,
          currencyCodeVerified: captured.currencyCodeVerified ?? null,
          verifiedAt: captured.verifiedAt,
          actorType: 'CUSTOMER',
          requestId: req.requestId,
        });

        res.json(ok(req.requestId, result));
      } catch (err) {
        next(err);
      }
    },
  );

  // ---------------------------------------------------------------------------
  // B. Step 5B — Tenant Payment Provider Eligibility & Preferences (NO secrets!)
  // ---------------------------------------------------------------------------
  router.get(
    '/payments/providers',
    requireAuth,
    requireAnyPermission('payments:read'),
    async (req, res, next) => {
      try {
        const [region, settings] = await Promise.all([
          store.getTenantPaymentRegionByTenantId(req.actor!.tenantId),
          store.getTenantPaymentSettings(req.actor!),
        ]);
        const overview = registry.describeForTenant({
          tenantId: req.actor!.tenantId,
          countryCode: region.countryCode,
          currencyCode: region.currencyCode,
          settings,
        });
        res.json(ok(req.requestId, overview));
      } catch (err) {
        next(err);
      }
    },
  );

  router.put(
    '/payments/settings',
    requireAuth,
    requireAnyPermission('tenant:settings:manage'),
    async (req, res, next) => {
      try {
        // Strictly rejects any secret/apiKey/webhookSecret/credential fields via `.strict()`.
        const parsed = updateTenantPaymentSettingsSchema.parse(req.body ?? {});
        const region = await store.getTenantPaymentRegionByTenantId(req.actor!.tenantId);
        const current = await store.getTenantPaymentSettings(req.actor!);

        const nextEnabled =
          parsed.enabledProviders !== undefined
            ? [...new Set(parsed.enabledProviders)]
            : current.enabledProviders;
        const nextPreferred =
          parsed.preferredProvider !== undefined
            ? parsed.preferredProvider
            : current.preferredProvider;

        const validateProviderRegisteredAndEligible = (code: string): void => {
          const adapter = registry.get(code);
          if (!adapter) {
            throw new AppError(
              400,
              'UNKNOWN_PAYMENT_PROVIDER',
              `Payment provider "${code}" is not registered.`,
            );
          }
          const ev = evaluateAdapterEligibility(adapter, {
            countryCode: region.countryCode,
            currencyCode: region.currencyCode,
          });
          if (!ev.eligible) {
            throw new AppError(
              409,
              'PAYMENT_PROVIDER_NOT_ELIGIBLE',
              `${adapter.displayName ?? code} is not eligible for ${region.countryCode ?? 'unset country'} / ${region.currencyCode ?? 'unset currency'}.`,
              {
                provider: code,
                countryCode: region.countryCode,
                currencyCode: region.currencyCode,
                reasons: ev.ineligibilityReasons,
              },
            );
          }
        };

        for (const code of nextEnabled) {
          validateProviderRegisteredAndEligible(code);
        }
        if (nextPreferred) {
          validateProviderRegisteredAndEligible(nextPreferred);
          if (nextEnabled.length > 0 && !nextEnabled.includes(nextPreferred)) {
            throw new AppError(
              400,
              'PREFERRED_PROVIDER_NOT_ENABLED',
              'Preferred payment provider must also be included in enabledProviders.',
            );
          }
        }

        const updated = await store.updateTenantPaymentSettings(req.actor!, {
          preferredProvider: nextPreferred,
          enabledProviders: nextEnabled,
        });

        const overview = registry.describeForTenant({
          tenantId: req.actor!.tenantId,
          countryCode: region.countryCode,
          currencyCode: region.currencyCode,
          settings: updated,
        });
        res.json(ok(req.requestId, overview));
      } catch (err) {
        next(err);
      }
    },
  );

  // ---------------------------------------------------------------------------
  // C. Staff Tenant-Scoped Payment Read & Reconciliation Endpoints (RBAC: payments:read)
  // ---------------------------------------------------------------------------
  router.get(
    '/payments',
    requireAuth,
    requireAnyPermission('payments:read'),
    async (req, res, next) => {
      try {
        const query = paymentListQuerySchema.parse(req.query);
        const rows = await store.listPayments(req.actor!, query);
        res.json(ok(req.requestId, rows));
      } catch (err) {
        next(err);
      }
    },
  );

  router.get(
    '/orders/:orderId/payments',
    requireAuth,
    requireAnyPermission('payments:read'),
    async (req, res, next) => {
      try {
        const orderId = uuidSchema.parse(req.params.orderId);
        const rows = await store.listOrderPayments(req.actor!, orderId);
        res.json(ok(req.requestId, rows));
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/orders/:orderId/payments/reconcile',
    requireAuth,
    requireAnyPermission('payments:read'),
    async (req, res, next) => {
      try {
        const orderId = uuidSchema.parse(req.params.orderId);
        const bodyParsed = verifyPaymentRequestSchema.parse(req.body ?? {});

        const scope = { tenantId: req.actor!.tenantId, orderId };
        const { order, payment, paymentSessionId } = await store.getLatestPaymentForOrderScope(scope);
        if (!payment) {
          res.json(
            ok(req.requestId, {
              order,
              payment: null,
              verifiedStatus: 'NOT_INITIATED',
              changed: false,
              message: 'No payment attempt exists for this order yet.',
            }),
          );
          return;
        }

        const adapter = registry.get(payment.provider);
        if (!adapter) {
          throw new AppError(
            503,
            'PAYMENT_PROVIDER_NOT_CONFIGURED',
            `Payment provider ${payment.provider} is not registered in this environment.`,
          );
        }
        assertAdapterReadyForCurrency(adapter, order.currency);

        const s2s = await adapter.verifyOrderStatusServerSide({
          providerOrderId: payment.providerOrderId,
          expectedAmountMinor: order.totalPaise,
          expectedCurrencyCode: order.currency,
          checkoutSessionId: paymentSessionId ?? null,
          sessionResult: bodyParsed.sessionResult ?? null,
        });

        const result = await store.applyVerifiedPaymentVerification({
          scope,
          paymentId: payment.id,
          verifiedStatus: s2s.status,
          providerPaymentId: s2s.providerPaymentId ?? null,
          paymentMethodSummary: s2s.paymentMethodSummary ?? null,
          failureReason: s2s.failureReason ?? null,
          amountMinorVerified: s2s.amountMinorVerified ?? null,
          currencyCodeVerified: s2s.currencyCodeVerified ?? null,
          verifiedAt: s2s.verifiedAt,
          actorType: 'STAFF',
          actorUserId: req.actor!.userId,
          actorRole: req.actor!.role,
          actorMembershipId: req.actor!.membershipId,
          requestId: req.requestId,
        });

        res.json(ok(req.requestId, result));
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
