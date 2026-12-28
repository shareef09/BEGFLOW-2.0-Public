import crypto from 'node:crypto';
import { AppError } from '../../middleware/errorHandler.ts';
import { getCurrencyMinorUnits } from '../../../shared/money.ts';
import { safeEqualStrings } from '../security/crypto.ts';
import type {
  OrderPaymentState,
  ParsedProviderWebhookEvent,
  PaymentProviderAdapter,
  ProviderWebhookVerifyResult,
} from '../../../shared/types/contracts.ts';
import { sanitizeFailureReason, sanitizePaymentMethodSummary } from './paymentState.ts';

export type StripeEnv = 'SANDBOX' | 'PRODUCTION';

export interface StripeAdapterConfig {
  env: StripeEnv;
  secretKey: string;
  webhookSecret: string;
  apiVersion?: string;
  timeoutMs?: number;
  returnUrlBase?: string | null;
  supportedCountries: readonly string[];
  supportedCurrencies: readonly string[];
  fetchImpl?: typeof fetch;
}

const STRIPE_API_BASE_URL = 'https://api.stripe.com/v1';

/**
 * Maps Stripe PaymentIntent / Checkout Session statuses to BEGFLOW payment states.
 * Unknown, processing, or unpaid statuses ALWAYS map to PENDING — never PAID.
 */
export function mapStripeStatusToPaymentState(
  raw: string | null | undefined,
): Exclude<OrderPaymentState, 'NOT_INITIATED'> {
  const normalized = (raw ?? '').trim().toLowerCase();
  switch (normalized) {
    case 'succeeded':
    case 'paid':
      return 'PAID';
    case 'canceled':
    case 'cancelled':
    case 'payment_failed':
    case 'requires_payment_method':
    case 'failed':
      return 'FAILED';
    case 'expired':
      return 'EXPIRED';
    case 'refunded':
      return 'REFUNDED';
    case 'processing':
    case 'requires_action':
    case 'requires_confirmation':
    case 'requires_capture':
    case 'unpaid':
    case 'open':
    case 'no_payment_required':
    default:
      return 'PENDING';
  }
}

/**
 * Verifies Stripe's official `Stripe-Signature` header (`t=<unixSeconds>,v1=<hexHmac>`)
 * using HMAC-SHA256 over `${timestamp}.${rawBody}` with constant-time comparison,
 * replay-window protection (default 5 minutes), and multiple `v1` signature support
 * for zero-downtime secret rotation.
 * NEVER call with re-serialized JSON — always pass the exact raw HTTP body.
 */
export function verifyStripeWebhookSignature(params: {
  rawBody: string;
  signatureHeader: string | undefined;
  webhookSecret: string;
  nowMs?: number;
  maxAgeMs?: number;
}): ProviderWebhookVerifyResult {
  const {
    rawBody,
    signatureHeader,
    webhookSecret,
    nowMs = Date.now(),
    maxAgeMs = 5 * 60 * 1000,
  } = params;

  if (!webhookSecret) {
    return { valid: false, reason: 'not_configured' };
  }
  if (!signatureHeader) {
    return { valid: false, reason: 'missing_headers' };
  }

  let timestampStr: string | null = null;
  const candidateSignatures: string[] = [];
  for (const part of signatureHeader.split(',')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key === 't') timestampStr = val;
    if (key === 'v1' && val) candidateSignatures.push(val);
  }

  if (!timestampStr || candidateSignatures.length === 0) {
    return { valid: false, reason: 'missing_headers' };
  }

  const timestampSec = Number(timestampStr);
  if (!Number.isFinite(timestampSec) || timestampSec <= 0) {
    return { valid: false, reason: 'invalid_timestamp' };
  }

  if (Math.abs(nowMs - timestampSec * 1000) > maxAgeMs) {
    return { valid: false, reason: 'stale_timestamp' };
  }

  const signedPayload = `${timestampStr}.${rawBody}`;
  const expectedHex = crypto
    .createHmac('sha256', webhookSecret)
    .update(signedPayload, 'utf8')
    .digest('hex');

  const matched = candidateSignatures.some((sig) =>
    safeEqualStrings(sig.toLowerCase(), expectedHex.toLowerCase()),
  );
  return matched ? { valid: true } : { valid: false, reason: 'invalid_signature' };
}

function validateSafeHttpUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Validates ISO 4217 minor-unit precision against Stripe's official API contract:
 * - 0-decimal currencies (e.g., JPY, KRW): integer minor units sent as-is.
 * - 2-decimal currencies (e.g., USD, EUR, GBP, INR): integer minor units sent as-is.
 * - 3-decimal currencies (e.g., KWD, BHD, OMR): Stripe requires amounts divisible by 10
 *   (last decimal digit must be 0). Throws explicitly instead of silently rounding.
 */
export function assertStripeAmountPrecision(amountMinor: number, currencyCode: string): number {
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
    throw new AppError(
      400,
      'INVALID_PAYMENT_AMOUNT',
      'Payment amount must be a positive integer in minor units.',
    );
  }
  const normalized = currencyCode.trim().toUpperCase();
  const minorUnits = getCurrencyMinorUnits(normalized);
  if (minorUnits === 3 && amountMinor % 10 !== 0) {
    throw new AppError(
      409,
      'PAYMENT_AMOUNT_PRECISION_UNSUPPORTED',
      `Stripe requires 3-decimal ${normalized} amounts to be divisible by 10 minor units (last digit 0).`,
      { provider: 'STRIPE', currencyCode: normalized, amountMinor },
    );
  }
  return amountMinor;
}

function buildStripeClientRef(orderNumber: string, attemptNumber: number): string {
  const cleaned = orderNumber.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 28);
  const nonce = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `bf_st_${cleaned}_a${attemptNumber}_${nonce}`;
}

/**
 * Official server-side Stripe Checkout Sessions adapter implementing BEGFLOW's
 * PaymentProviderAdapter contract.
 *
 * Uses Stripe's official REST API (`https://api.stripe.com/v1/checkout/sessions`):
 * - `POST /checkout/sessions` with `application/x-www-form-urlencoded`, Bearer secret key,
 *   and `Idempotency-Key`.
 * - `GET /checkout/sessions/:id?expand[]=payment_intent` for server-to-server verification.
 * - Official `Stripe-Signature` HMAC-SHA256 raw-body webhook verification.
 *
 * Capability guard:
 * Never assumes Stripe supports every country or currency. Both `supportedCountries` and
 * `supportedCurrencies` must be explicitly configured for the merchant account. Unsupported
 * regions/currencies fail cleanly without silently converting currency.
 */
export class StripePaymentAdapter implements PaymentProviderAdapter {
  readonly providerCode = 'STRIPE' as const;
  readonly displayName = 'Stripe';
  readonly integrationStatus = 'IMPLEMENTED_ADAPTER' as const;
  readonly supportedCountries: readonly string[];
  readonly supportedCurrencies: readonly string[];
  private readonly config: StripeAdapterConfig;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(config: StripeAdapterConfig) {
    this.config = config;
    this.supportedCountries = Object.freeze(
      config.supportedCountries.map((c) => c.trim().toUpperCase()).filter((c) => /^[A-Z]{2}$/.test(c)),
    );
    this.supportedCurrencies = Object.freeze(
      config.supportedCurrencies.map((c) => c.trim().toUpperCase()).filter((c) => /^[A-Z]{3}$/.test(c)),
    );
    this.timeoutMs = config.timeoutMs ?? 8000;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  get mode(): StripeEnv {
    return this.config.env;
  }

  isConfigured(): boolean {
    return Boolean(this.config.secretKey);
  }

  isWebhookConfigured(): boolean {
    return Boolean(this.config.webhookSecret);
  }

  supportsCurrency(currencyCode: string): boolean {
    const normalized = currencyCode.trim().toUpperCase();
    return this.supportedCurrencies.includes(normalized);
  }

  private assertReadyForCurrency(currencyCode: string): void {
    if (!this.isConfigured()) {
      throw new AppError(
        503,
        'PAYMENT_PROVIDER_NOT_CONFIGURED',
        'Stripe credentials are not configured in this environment.',
      );
    }
    if (this.config.env === 'SANDBOX' && this.config.secretKey.startsWith('sk_live_')) {
      throw new AppError(
        503,
        'PAYMENT_PROVIDER_ENV_MISMATCH',
        'Live Stripe key cannot be used while STRIPE_ENV is set to SANDBOX.',
      );
    }
    if (this.config.env === 'PRODUCTION' && this.config.secretKey.startsWith('sk_test_')) {
      throw new AppError(
        503,
        'PAYMENT_PROVIDER_ENV_MISMATCH',
        'Test Stripe key cannot be used while STRIPE_ENV is set to PRODUCTION.',
      );
    }
    const normalized = currencyCode.trim().toUpperCase();
    if (!this.supportsCurrency(normalized)) {
      throw new AppError(
        409,
        'PAYMENT_CURRENCY_UNSUPPORTED',
        `Stripe is not configured to accept ${normalized} payments for this merchant account.`,
        {
          provider: this.providerCode,
          currencyCode: normalized,
          supportedCurrencies: this.supportedCurrencies,
        },
      );
    }
  }

  private authHeaders(opts?: {
    idempotencyKey?: string;
    contentType?: string;
  }): Record<string, string> {
    return {
      Accept: 'application/json',
      Authorization: `Bearer ${this.config.secretKey}`,
      ...(opts?.contentType ? { 'Content-Type': opts.contentType } : {}),
      ...(this.config.apiVersion ? { 'Stripe-Version': this.config.apiVersion } : {}),
      ...(opts?.idempotencyKey ? { 'Idempotency-Key': opts.idempotencyKey } : {}),
    };
  }

  private async fetchWithTimeoutAndRetry(
    url: string,
    init: RequestInit,
    retries = 1,
  ): Promise<Response> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const res = await this.fetchImpl(url, {
          ...init,
          signal: controller.signal,
        });
        if (res.status >= 500 && attempt < retries) {
          continue;
        }
        return res;
      } catch (err) {
        lastError = err;
        if (attempt >= retries) break;
      } finally {
        clearTimeout(timer);
      }
    }

    const isAbort =
      typeof lastError === 'object' &&
      lastError !== null &&
      'name' in lastError &&
      (lastError as { name?: string }).name === 'AbortError';

    throw new AppError(
      504,
      isAbort ? 'PAYMENT_PROVIDER_TIMEOUT' : 'PAYMENT_PROVIDER_UNREACHABLE',
      isAbort
        ? 'Stripe did not respond in time. Please check payment status before retrying.'
        : 'Unable to reach Stripe right now. Payment status remains unconfirmed.',
    );
  }

  verifyWebhook(input: {
    rawBody: string;
    headers: Record<string, string | undefined>;
    secretOverride?: string;
    maxAgeMs?: number;
    nowMs?: number;
  }): ProviderWebhookVerifyResult {
    return verifyStripeWebhookSignature({
      rawBody: input.rawBody,
      signatureHeader: input.headers['stripe-signature'],
      webhookSecret: input.secretOverride ?? this.config.webhookSecret,
      maxAgeMs: input.maxAgeMs,
      nowMs: input.nowMs,
    });
  }

  parseWebhookEvent(input: {
    rawBody: string;
    decodedJson: unknown;
    headers: Record<string, string | undefined>;
    payloadSha256: string;
  }): ParsedProviderWebhookEvent | null {
    if (!input.decodedJson || typeof input.decodedJson !== 'object') return null;
    const envelope = input.decodedJson as Record<string, unknown>;
    const eventType = typeof envelope.type === 'string' ? envelope.type.trim() : '';
    if (!eventType) return null;

    const dataObj = (envelope.data as Record<string, unknown> | undefined)?.object;
    const obj = dataObj && typeof dataObj === 'object' ? (dataObj as Record<string, unknown>) : {};
    const metadata =
      obj.metadata && typeof obj.metadata === 'object'
        ? (obj.metadata as Record<string, unknown>)
        : {};
    const objectType = typeof obj.object === 'string' ? obj.object : '';

    // Checkout Session events use the session ID (`cs_...`) as providerOrderId so S2S
    // retrieval (`GET /checkout/sessions/:id`) maps directly to the stored payment record.
    let providerOrderId: string | null = null;
    if (objectType === 'checkout.session' && typeof obj.id === 'string' && obj.id.startsWith('cs_')) {
      providerOrderId = obj.id.trim();
    } else if (
      typeof metadata.begflow_checkout_session_id === 'string' &&
      metadata.begflow_checkout_session_id.trim()
    ) {
      providerOrderId = metadata.begflow_checkout_session_id.trim();
    } else if (
      typeof metadata.begflow_provider_order_id === 'string' &&
      metadata.begflow_provider_order_id.trim()
    ) {
      providerOrderId = metadata.begflow_provider_order_id.trim();
    } else if (typeof obj.client_reference_id === 'string' && obj.client_reference_id.trim()) {
      providerOrderId = obj.client_reference_id.trim();
    }

    const providerPaymentId =
      typeof obj.payment_intent === 'string'
        ? obj.payment_intent
        : objectType === 'payment_intent' && typeof obj.id === 'string'
          ? obj.id
          : typeof obj.id === 'string' && !obj.id.startsWith('cs_')
            ? obj.id
            : null;

    const eventId =
      typeof envelope.id === 'string' && envelope.id.trim()
        ? envelope.id.trim()
        : `${eventType}:${providerOrderId ?? 'none'}:${input.payloadSha256.slice(0, 16)}`;

    const rawAmount =
      typeof obj.amount_received === 'number' && obj.amount_received > 0
        ? obj.amount_received
        : typeof obj.amount_total === 'number'
          ? obj.amount_total
          : typeof obj.amount === 'number'
            ? obj.amount
            : null;
    const reportedCurrencyCode =
      typeof obj.currency === 'string' && obj.currency.trim().length === 3
        ? obj.currency.trim().toUpperCase()
        : null;

    let incomingEventKind: 'PAYMENT' | 'ORDER_EXPIRED' | 'ORDER_CANCELLED' = 'PAYMENT';
    const paymentStatusField =
      typeof obj.payment_status === 'string' ? obj.payment_status.trim().toLowerCase() : undefined;
    const statusField = typeof obj.status === 'string' ? obj.status.trim().toLowerCase() : undefined;
    let statusRaw: string | undefined = paymentStatusField ?? statusField;

    const normalizedEventType = eventType.toLowerCase();
    if (normalizedEventType === 'checkout.session.expired' || normalizedEventType.includes('expired')) {
      incomingEventKind = 'ORDER_EXPIRED';
      statusRaw = 'expired';
    } else if (
      normalizedEventType === 'payment_intent.canceled' ||
      normalizedEventType.includes('canceled') ||
      normalizedEventType.includes('cancelled')
    ) {
      incomingEventKind = 'ORDER_CANCELLED';
      statusRaw = 'canceled';
    } else if (
      normalizedEventType === 'checkout.session.async_payment_failed' ||
      normalizedEventType === 'payment_intent.payment_failed'
    ) {
      statusRaw = 'payment_failed';
    } else if (
      normalizedEventType === 'checkout.session.async_payment_succeeded' ||
      normalizedEventType === 'payment_intent.succeeded'
    ) {
      statusRaw = 'succeeded';
    } else if (normalizedEventType === 'checkout.session.completed') {
      // Critical: for async payment methods (e.g. SEPA/ACH), Stripe emits checkout.session.completed
      // with payment_status: "unpaid". NEVER treat completed+unpaid as PAID.
      statusRaw = paymentStatusField === 'paid' ? 'paid' : 'unpaid';
    }

    const lastPaymentError =
      obj.last_payment_error && typeof obj.last_payment_error === 'object'
        ? (obj.last_payment_error as Record<string, unknown>)
        : null;

    return {
      eventId,
      eventType: eventType.toUpperCase(),
      providerOrderId,
      providerPaymentId,
      incomingPaymentStatus: mapStripeStatusToPaymentState(statusRaw),
      incomingEventKind,
      reportedAmountMinor: rawAmount !== null && Number.isInteger(rawAmount) ? rawAmount : null,
      reportedCurrencyCode,
      paymentMethodSummary: sanitizePaymentMethodSummary(
        Array.isArray(obj.payment_method_types) ? obj.payment_method_types[0] : null,
      ),
      failureReason: sanitizeFailureReason(lastPaymentError?.message),
    };
  }

  async createPrepaidCheckout(input: {
    tenantId: string;
    orderId: string;
    orderNumber: string;
    amountMinor: number;
    currencyCode: string;
    providerOrderId?: string;
    attemptNumber?: number;
    customerName?: string | null;
    customerPhone?: string | null;
    returnUrl?: string | null;
    expiresAt?: Date;
  }): Promise<{
    providerOrderId: string;
    checkoutSessionId?: string;
    redirectUrl?: string;
    expiresAt?: string;
  }> {
    const currencyCode = input.currencyCode.trim().toUpperCase();
    this.assertReadyForCurrency(currencyCode);
    const verifiedUnitAmount = assertStripeAmountPrecision(input.amountMinor, currencyCode);

    const safeInputReturn = validateSafeHttpUrl(input.returnUrl);
    const safeBaseReturn = validateSafeHttpUrl(this.config.returnUrlBase)?.replace(/\/+$/, '') ?? null;
    const successUrl =
      safeInputReturn ??
      (safeBaseReturn
        ? `${safeBaseReturn}/payment-return?provider=stripe&session_id={CHECKOUT_SESSION_ID}`
        : null);
    const cancelUrl =
      safeInputReturn ??
      (safeBaseReturn ? `${safeBaseReturn}/payment-return?provider=stripe&cancelled=1` : null);

    if (!successUrl || !cancelUrl) {
      throw new AppError(
        503,
        'PAYMENT_PROVIDER_NOT_CONFIGURED',
        'Stripe return URL base is not configured in this environment.',
      );
    }

    const clientRef =
      input.providerOrderId ?? buildStripeClientRef(input.orderNumber, input.attemptNumber ?? 1);

    // Stripe requires expires_at between 30 minutes and 24 hours from now.
    const nowSec = Math.floor(Date.now() / 1000);
    const requestedSec = input.expiresAt
      ? Math.floor(input.expiresAt.getTime() / 1000)
      : nowSec + 30 * 60;
    const clampedExpiresAtSec = Math.min(Math.max(requestedSec, nowSec + 30 * 60 + 5), nowSec + 23 * 3600);

    const form = new URLSearchParams({
      mode: 'payment',
      client_reference_id: clientRef,
      success_url: successUrl,
      cancel_url: cancelUrl,
      expires_at: String(clampedExpiresAtSec),
      'line_items[0][quantity]': '1',
      'line_items[0][price_data][currency]': currencyCode.toLowerCase(),
      'line_items[0][price_data][unit_amount]': String(verifiedUnitAmount),
      'line_items[0][price_data][product_data][name]': `BEGFLOW Order ${input.orderNumber}`.slice(0, 120),
      'metadata[begflow_tenant_id]': input.tenantId,
      'metadata[begflow_order_id]': input.orderId,
      'metadata[begflow_order_number]': input.orderNumber,
      'metadata[begflow_provider_order_id]': clientRef,
      'payment_intent_data[metadata][begflow_tenant_id]': input.tenantId,
      'payment_intent_data[metadata][begflow_order_id]': input.orderId,
      'payment_intent_data[metadata][begflow_provider_order_id]': clientRef,
    });

    const res = await this.fetchWithTimeoutAndRetry(
      `${STRIPE_API_BASE_URL}/checkout/sessions`,
      {
        method: 'POST',
        headers: this.authHeaders({
          idempotencyKey: clientRef,
          contentType: 'application/x-www-form-urlencoded',
        }),
        body: form.toString(),
      },
      1,
    );

    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok || !body) {
      const stripeErr =
        body?.error && typeof body.error === 'object'
          ? (body.error as Record<string, unknown>)
          : null;
      const safeMsg =
        sanitizeFailureReason(stripeErr?.message) ??
        'Stripe rejected checkout session creation.';
      throw new AppError(502, 'PAYMENT_SESSION_CREATE_FAILED', safeMsg);
    }

    const sessionId =
      typeof body.id === 'string' && body.id.trim().length > 0 ? body.id.trim() : null;
    if (!sessionId) {
      throw new AppError(
        502,
        'PAYMENT_SESSION_MISSING',
        'Stripe response did not include a valid Checkout Session identifier.',
      );
    }

    const redirectUrl = validateSafeHttpUrl(typeof body.url === 'string' ? body.url : null);
    const expiresAtIso =
      typeof body.expires_at === 'number' && Number.isFinite(body.expires_at)
        ? new Date(body.expires_at * 1000).toISOString()
        : new Date(clampedExpiresAtSec * 1000).toISOString();

    return {
      providerOrderId: sessionId,
      checkoutSessionId: sessionId,
      ...(redirectUrl ? { redirectUrl } : {}),
      expiresAt: expiresAtIso,
    };
  }

  async verifyOrderStatusServerSide(input: {
    providerOrderId: string;
    expectedAmountMinor: number;
    expectedCurrencyCode: string;
  }): Promise<{
    status: OrderPaymentState;
    providerPaymentId?: string;
    paymentMethodSummary?: string | null;
    failureReason?: string | null;
    amountMinorVerified?: number | null;
    currencyCodeVerified?: string | null;
    verifiedAt: string;
  }> {
    const expectedCurrency = input.expectedCurrencyCode.trim().toUpperCase();
    this.assertReadyForCurrency(expectedCurrency);

    const encodedId = encodeURIComponent(input.providerOrderId.trim());
    const res = await this.fetchWithTimeoutAndRetry(
      `${STRIPE_API_BASE_URL}/checkout/sessions/${encodedId}?expand[]=payment_intent`,
      {
        method: 'GET',
        headers: this.authHeaders(),
      },
      1,
    );

    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok || !body) {
      throw new AppError(
        502,
        'PAYMENT_VERIFY_FAILED',
        'Unable to verify payment status with Stripe. Order status remains unchanged.',
      );
    }

    const verifiedAt = new Date().toISOString();
    const sessionStatus = typeof body.status === 'string' ? body.status.trim().toLowerCase() : '';
    const paymentStatus =
      typeof body.payment_status === 'string' ? body.payment_status.trim().toLowerCase() : '';

    const piObj =
      body.payment_intent && typeof body.payment_intent === 'object'
        ? (body.payment_intent as Record<string, unknown>)
        : null;
    const providerPaymentId =
      typeof body.payment_intent === 'string'
        ? body.payment_intent
        : piObj && typeof piObj.id === 'string'
          ? piObj.id
          : undefined;
    const piStatus =
      piObj && typeof piObj.status === 'string' ? piObj.status.trim().toLowerCase() : '';
    const lastPaymentError =
      piObj && piObj.last_payment_error && typeof piObj.last_payment_error === 'object'
        ? (piObj.last_payment_error as Record<string, unknown>)
        : null;

    const rawCurrency =
      typeof body.currency === 'string' && body.currency.trim().length === 3
        ? body.currency.trim().toUpperCase()
        : null;
    const amountMinorVerified =
      typeof body.amount_total === 'number' && Number.isInteger(body.amount_total)
        ? body.amount_total
        : piObj && typeof piObj.amount_received === 'number' && Number.isInteger(piObj.amount_received)
          ? piObj.amount_received
          : null;

    let mappedStatus: OrderPaymentState = 'PENDING';
    if (sessionStatus === 'expired') {
      mappedStatus = 'EXPIRED';
    } else if (paymentStatus === 'paid' || piStatus === 'succeeded') {
      mappedStatus = 'PAID';
    } else if (
      piStatus === 'canceled' ||
      piStatus === 'payment_failed' ||
      (piStatus === 'requires_payment_method' && Boolean(lastPaymentError))
    ) {
      mappedStatus = 'FAILED';
    } else {
      mappedStatus = 'PENDING';
    }

    // Never confirm PAID if Stripe's verified amount or currency does not strictly match.
    if (mappedStatus === 'PAID') {
      if (rawCurrency !== expectedCurrency || amountMinorVerified !== input.expectedAmountMinor) {
        return {
          status: 'PENDING',
          providerPaymentId,
          amountMinorVerified,
          currencyCodeVerified: rawCurrency,
          failureReason: 'AMOUNT_OR_CURRENCY_MISMATCH',
          verifiedAt,
        };
      }
    }

    const methodRaw =
      (Array.isArray(body.payment_method_types) ? body.payment_method_types[0] : null) ??
      (piObj && Array.isArray(piObj.payment_method_types) ? piObj.payment_method_types[0] : null);

    return {
      status: mappedStatus,
      providerPaymentId,
      paymentMethodSummary: sanitizePaymentMethodSummary(methodRaw),
      failureReason: sanitizeFailureReason(lastPaymentError?.message),
      amountMinorVerified,
      currencyCodeVerified: rawCurrency,
      verifiedAt,
    };
  }
}
