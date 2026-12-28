import crypto from 'node:crypto';
import { AppError } from '../../middleware/errorHandler.ts';
import {
  getCurrencyMinorUnits,
  majorUnitsToMinorUnits,
  minorUnitsToMajorString,
} from '../../../shared/money.ts';
import { safeEqualStrings } from '../security/crypto.ts';
import type {
  OrderPaymentState,
  ParsedProviderWebhookEvent,
  PaymentProviderAdapter,
  ProviderWebhookVerifyResult,
} from '../../../shared/types/contracts.ts';
import { sanitizeFailureReason } from './paymentState.ts';

export type PayPalEnv = 'SANDBOX' | 'PRODUCTION';

export interface PayPalAdapterConfig {
  env: PayPalEnv;
  clientId: string;
  clientSecret: string;
  webhookId: string;
  merchantId?: string;
  timeoutMs?: number;
  returnUrlBase?: string | null;
  supportedCountries: readonly string[];
  supportedCurrencies: readonly string[];
  fetchImpl?: typeof fetch;
}

const PAYPAL_SANDBOX_BASE_URL = 'https://api-m.sandbox.paypal.com';
const PAYPAL_PRODUCTION_BASE_URL = 'https://api-m.paypal.com';

// PayPal Orders v2 specifically requires whole-integer strings (no decimals) for JPY, HUF, and TWD.
const PAYPAL_ZERO_DECIMAL_OVERRIDES = new Set(['JPY', 'KRW', 'HUF', 'TWD']);

// Strict HTTPS allowlist for PayPal cert_url header to prevent SSRF / spoofed cert origins.
const PAYPAL_CERT_HOSTS = new Set([
  'api.paypal.com',
  'api.sandbox.paypal.com',
  'api-m.paypal.com',
  'api-m.sandbox.paypal.com',
]);

export function resolvePayPalBaseUrl(env: PayPalEnv): string {
  return env === 'PRODUCTION' ? PAYPAL_PRODUCTION_BASE_URL : PAYPAL_SANDBOX_BASE_URL;
}

/**
 * Formats integer ISO 4217 minor units into the exact string representation
 * required by PayPal Orders v2 API without silent rounding or currency conversion.
 * - 0-decimal currencies (e.g., JPY, KRW): whole integer string (e.g., "1400").
 * - PayPal zero-decimal overrides where BEGFLOW stores 2 decimals (HUF, TWD):
 *   requires minor units divisible by 100, else throws 409 PAYMENT_AMOUNT_PRECISION_UNSUPPORTED.
 * - 2-decimal currencies (e.g., USD, EUR, GBP, INR): "12.50".
 * - 3-decimal currencies (e.g., KWD, BHD, OMR): "2.505".
 */
export function formatPayPalAmountValue(amountMinor: number, currencyCode: string): string {
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
    throw new AppError(
      400,
      'INVALID_PAYMENT_AMOUNT',
      'Payment amount must be a positive integer in ISO 4217 minor units.',
    );
  }
  const normalized = currencyCode.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(normalized)) {
    throw new AppError(
      400,
      'INVALID_CURRENCY_CODE',
      'Payment currency must be a valid 3-letter ISO 4217 code.',
    );
  }

  const begflowMinorUnits = getCurrencyMinorUnits(normalized);
  if (PAYPAL_ZERO_DECIMAL_OVERRIDES.has(normalized)) {
    if (begflowMinorUnits === 0) {
      return String(amountMinor);
    }
    const factor = 10 ** begflowMinorUnits;
    if (amountMinor % factor !== 0) {
      throw new AppError(
        409,
        'PAYMENT_AMOUNT_PRECISION_UNSUPPORTED',
        `PayPal requires ${normalized} amounts to be whole units without decimals.`,
        { provider: 'PAYPAL', currencyCode: normalized, amountMinor },
      );
    }
    return String(amountMinor / factor);
  }

  return minorUnitsToMajorString(amountMinor, normalized);
}

/**
 * Parses a PayPal Orders v2 decimal/integer amount string back to BEGFLOW minor units.
 * Returns -1 sentinel on malformed/precision-mismatched values so callers fail closed.
 */
export function parsePayPalAmountMinor(
  rawValue: unknown,
  currencyCode: string | null | undefined,
): number | null {
  if (!currencyCode || (typeof rawValue !== 'string' && typeof rawValue !== 'number')) {
    return null;
  }
  const normalized = currencyCode.trim().toUpperCase();
  const str = String(rawValue).trim();
  if (!str) return null;

  const begflowMinorUnits = getCurrencyMinorUnits(normalized);
  if (PAYPAL_ZERO_DECIMAL_OVERRIDES.has(normalized) && begflowMinorUnits > 0) {
    if (!/^\d+$/.test(str)) return -1;
    const whole = Number(str);
    if (!Number.isSafeInteger(whole)) return -1;
    const scaled = whole * 10 ** begflowMinorUnits;
    return Number.isSafeInteger(scaled) ? scaled : -1;
  }

  try {
    return majorUnitsToMinorUnits(str, normalized);
  } catch {
    return -1;
  }
}

/**
 * Maps PayPal Orders v2 / Capture / Webhook statuses to BEGFLOW payment states.
 * Unknown, CREATED, APPROVED, or PENDING statuses ALWAYS map to PENDING — never PAID.
 */
export function mapPayPalStatusToPaymentState(
  raw: string | null | undefined,
): Exclude<OrderPaymentState, 'NOT_INITIATED'> {
  const normalized = (raw ?? '').trim().toUpperCase();
  switch (normalized) {
    case 'COMPLETED':
    case 'PAYMENT.CAPTURE.COMPLETED':
      return 'PAID';
    case 'DENIED':
    case 'DECLINED':
    case 'FAILED':
    case 'VOIDED':
    case 'PAYMENT.CAPTURE.DENIED':
    case 'PAYMENT.CAPTURE.DECLINED':
    case 'CHECKOUT.ORDER.VOIDED':
    case 'CHECKOUT.PAYMENT-APPROVAL.REVERSED':
      return 'FAILED';
    case 'EXPIRED':
      return 'EXPIRED';
    case 'REFUNDED':
    case 'PAYMENT.CAPTURE.REFUNDED':
    case 'PAYMENT.CAPTURE.REVERSED':
      return 'REFUNDED';
    case 'PARTIALLY_REFUNDED':
    case 'REFUND_PENDING':
      return 'REFUND_PENDING';
    case 'CREATED':
    case 'SAVED':
    case 'APPROVED':
    case 'CHECKOUT.ORDER.APPROVED':
    case 'PENDING':
    case 'PAYMENT.CAPTURE.PENDING':
    case 'PAYER_ACTION_REQUIRED':
    default:
      return 'PENDING';
  }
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

function isValidPayPalCertUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === 'https:' && PAYPAL_CERT_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function buildPayPalReference(orderNumber: string, attemptNumber: number): string {
  const cleaned = orderNumber.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32);
  const nonce = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `bf_pp_${cleaned}_a${attemptNumber}_${nonce}`;
}

interface PayPalVerificationSnapshot {
  status: OrderPaymentState;
  providerPaymentId?: string;
  paymentMethodSummary?: string | null;
  failureReason?: string | null;
  amountMinorVerified?: number | null;
  currencyCodeVerified?: string | null;
  verifiedAt: string;
}

/**
 * Official server-side PayPal Orders v2 adapter implementing BEGFLOW's
 * PaymentProviderAdapter contract.
 *
 * Uses PayPal's official REST API:
 * - `POST /v1/oauth2/token` (Basic client_id:client_secret, cached in-memory until expiry margin).
 * - `POST /v2/checkout/orders` (`intent: "CAPTURE"`, `PayPal-Request-Id` idempotency header).
 * - `POST /v2/checkout/orders/{id}/capture` for server-side capture of approved orders.
 * - `GET /v2/checkout/orders/{id}` for read-only server-to-server status verification.
 * - `POST /v1/notifications/verify-webhook-signature` (via `verifyWebhookAsync`) using official
 *   PayPal transmission headers and webhook ID — NEVER invents a custom signature algorithm.
 *
 * Capability guard:
 * Never assumes PayPal supports every country or currency. Both `supportedCountries` and
 * `supportedCurrencies` must be explicitly configured for the merchant account.
 */
export class PayPalPaymentAdapter implements PaymentProviderAdapter {
  readonly providerCode = 'PAYPAL' as const;
  readonly displayName = 'PayPal';
  readonly integrationStatus = 'IMPLEMENTED_ADAPTER' as const;
  readonly supportedCountries: readonly string[];
  readonly supportedCurrencies: readonly string[];
  private readonly config: PayPalAdapterConfig;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private cachedToken: { value: string; expiresAtMs: number } | null = null;

  constructor(config: PayPalAdapterConfig) {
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

  get mode(): PayPalEnv {
    return this.config.env;
  }

  isConfigured(): boolean {
    return Boolean(this.config.clientId && this.config.clientSecret);
  }

  isWebhookConfigured(): boolean {
    return Boolean(this.config.webhookId && this.isConfigured());
  }

  supportsCurrency(currencyCode: string): boolean {
    const normalized = currencyCode.trim().toUpperCase();
    return this.supportedCurrencies.includes(normalized);
  }

  private assertReadyForCurrency(currencyCode: string): string {
    if (!this.isConfigured()) {
      throw new AppError(
        503,
        'PAYMENT_PROVIDER_NOT_CONFIGURED',
        'PayPal credentials are not configured in this environment.',
      );
    }
    const normalized = currencyCode.trim().toUpperCase();
    if (!this.supportsCurrency(normalized)) {
      throw new AppError(
        409,
        'PAYMENT_CURRENCY_UNSUPPORTED',
        `PayPal is not configured to accept ${normalized} payments for this merchant account.`,
        {
          provider: this.providerCode,
          currencyCode: normalized,
          supportedCurrencies: this.supportedCurrencies,
        },
      );
    }
    return resolvePayPalBaseUrl(this.config.env);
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
        ? 'PayPal did not respond in time. Please check payment status before retrying.'
        : 'Unable to reach PayPal right now. Payment status remains unconfirmed.',
    );
  }

  private async getAccessToken(): Promise<string> {
    const now = Date.now();
    if (this.cachedToken && this.cachedToken.expiresAtMs > now + 60_000) {
      return this.cachedToken.value;
    }

    const baseUrl = resolvePayPalBaseUrl(this.config.env);
    const basicCreds = Buffer.from(
      `${this.config.clientId}:${this.config.clientSecret}`,
      'utf8',
    ).toString('base64');

    const res = await this.fetchWithTimeoutAndRetry(
      `${baseUrl}/v1/oauth2/token`,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          Authorization: `Basic ${basicCreds}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: 'grant_type=client_credentials',
      },
      1,
    );

    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok || !body || typeof body.access_token !== 'string' || !body.access_token) {
      throw new AppError(
        502,
        'PAYMENT_AUTH_FAILED',
        'PayPal OAuth token exchange failed.',
      );
    }

    const expiresInSec =
      typeof body.expires_in === 'number' && Number.isFinite(body.expires_in)
        ? body.expires_in
        : 300;
    this.cachedToken = {
      value: body.access_token,
      expiresAtMs: now + Math.max(expiresInSec, 60) * 1000,
    };
    return body.access_token;
  }

  /**
   * Synchronous verifier fails closed because PayPal's official webhook verification
   * requires an async HTTPS call to `POST /v1/notifications/verify-webhook-signature`.
   * Callers must use `verifyWebhookAsync`.
   */
  verifyWebhook(input: {
    headers: Record<string, string | undefined>;
    secretOverride?: string;
  }): ProviderWebhookVerifyResult {
    const webhookId = input.secretOverride ?? this.config.webhookId;
    if (!webhookId) {
      return { valid: false, reason: 'not_configured' };
    }
    const transmissionId = input.headers['paypal-transmission-id'];
    const transmissionSig = input.headers['paypal-transmission-sig'];
    const transmissionTime = input.headers['paypal-transmission-time'];
    if (!transmissionId || !transmissionSig || !transmissionTime) {
      return { valid: false, reason: 'missing_headers' };
    }
    return { valid: false, reason: 'not_implemented' };
  }

  /**
   * Official PayPal webhook signature verification via
   * `POST /v1/notifications/verify-webhook-signature`.
   * Enforces required headers, HTTPS PayPal cert URL allowlist, replay window,
   * and exact `verification_status === 'SUCCESS'`. Fails closed on any error.
   */
  async verifyWebhookAsync(input: {
    rawBody: string;
    decodedJson: unknown;
    headers: Record<string, string | undefined>;
    secretOverride?: string;
    maxAgeMs?: number;
    nowMs?: number;
  }): Promise<ProviderWebhookVerifyResult> {
    const webhookId = (input.secretOverride ?? this.config.webhookId).trim();
    if (!webhookId || !this.isConfigured()) {
      return { valid: false, reason: 'not_configured' };
    }

    const authAlgo = input.headers['paypal-auth-algo']?.trim() ?? '';
    const certUrl = input.headers['paypal-cert-url']?.trim() ?? '';
    const transmissionId = input.headers['paypal-transmission-id']?.trim() ?? '';
    const transmissionSig = input.headers['paypal-transmission-sig']?.trim() ?? '';
    const transmissionTime = input.headers['paypal-transmission-time']?.trim() ?? '';

    if (!authAlgo || !certUrl || !transmissionId || !transmissionSig || !transmissionTime) {
      return { valid: false, reason: 'missing_headers' };
    }

    if (!isValidPayPalCertUrl(certUrl)) {
      return { valid: false, reason: 'invalid_signature' };
    }

    const txTimeMs = Date.parse(transmissionTime);
    if (!Number.isFinite(txTimeMs)) {
      return { valid: false, reason: 'invalid_timestamp' };
    }
    const nowMs = input.nowMs ?? Date.now();
    const maxAgeMs = input.maxAgeMs ?? 5 * 60 * 1000;
    if (Math.abs(nowMs - txTimeMs) > maxAgeMs) {
      return { valid: false, reason: 'stale_timestamp' };
    }

    if (!input.decodedJson || typeof input.decodedJson !== 'object') {
      return { valid: false, reason: 'invalid_signature' };
    }

    try {
      const accessToken = await this.getAccessToken();
      const baseUrl = resolvePayPalBaseUrl(this.config.env);
      const res = await this.fetchWithTimeoutAndRetry(
        `${baseUrl}/v1/notifications/verify-webhook-signature`,
        {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            auth_algo: authAlgo,
            cert_url: certUrl,
            transmission_id: transmissionId,
            transmission_sig: transmissionSig,
            transmission_time: transmissionTime,
            webhook_id: webhookId,
            webhook_event: input.decodedJson,
          }),
        },
        1,
      );

      if (!res.ok) {
        return { valid: false, reason: 'invalid_signature' };
      }

      const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (body?.verification_status !== 'SUCCESS') {
        return { valid: false, reason: 'invalid_signature' };
      }

      // Optional merchant payee check on webhook payload when PAYPAL_MERCHANT_ID is configured.
      if (this.config.merchantId) {
        const envelope = input.decodedJson as Record<string, unknown>;
        const resource =
          envelope.resource && typeof envelope.resource === 'object'
            ? (envelope.resource as Record<string, unknown>)
            : null;
        const purchaseUnits =
          resource && Array.isArray(resource.purchase_units)
            ? (resource.purchase_units as Array<Record<string, unknown>>)
            : [];
        const unitPayee = purchaseUnits[0]?.payee as Record<string, unknown> | undefined;
        const resourcePayee = resource?.payee as Record<string, unknown> | undefined;
        const incomingMerchantId =
          typeof resourcePayee?.merchant_id === 'string'
            ? resourcePayee.merchant_id.trim()
            : typeof unitPayee?.merchant_id === 'string'
              ? unitPayee.merchant_id.trim()
              : '';
        if (incomingMerchantId && !safeEqualStrings(incomingMerchantId, this.config.merchantId)) {
          return { valid: false, reason: 'invalid_signature' };
        }
      }

      return { valid: true };
    } catch {
      // Fail closed if PayPal verification API is unreachable or times out.
      return { valid: false, reason: 'invalid_signature' };
    }
  }

  parseWebhookEvent(input: {
    rawBody: string;
    decodedJson: unknown;
    headers: Record<string, string | undefined>;
    payloadSha256: string;
  }): ParsedProviderWebhookEvent | null {
    if (!input.decodedJson || typeof input.decodedJson !== 'object') return null;
    const envelope = input.decodedJson as Record<string, unknown>;
    const eventType =
      typeof envelope.event_type === 'string' ? envelope.event_type.trim().toUpperCase() : '';
    if (!eventType) return null;

    const resource =
      envelope.resource && typeof envelope.resource === 'object'
        ? (envelope.resource as Record<string, unknown>)
        : {};

    const purchaseUnits = Array.isArray(resource.purchase_units)
      ? (resource.purchase_units as Array<Record<string, unknown>>)
      : [];
    const firstUnit = purchaseUnits[0] ?? null;

    const supplementaryData =
      resource.supplementary_data && typeof resource.supplementary_data === 'object'
        ? (resource.supplementary_data as Record<string, unknown>)
        : null;
    const relatedIds =
      supplementaryData?.related_ids && typeof supplementaryData.related_ids === 'object'
        ? (supplementaryData.related_ids as Record<string, unknown>)
        : null;

    // Prefer PayPal Order ID (`related_ids.order_id` for capture/refund events, `resource.id` for
    // CHECKOUT.ORDER.* events) so webhooks map directly to the stored `providerOrderId`.
    const isOrderEvent = eventType.startsWith('CHECKOUT.ORDER.');
    let providerOrderId: string | null = null;
    if (typeof relatedIds?.order_id === 'string' && relatedIds.order_id.trim()) {
      providerOrderId = relatedIds.order_id.trim();
    } else if (isOrderEvent && typeof resource.id === 'string' && resource.id.trim()) {
      providerOrderId = resource.id.trim();
    } else if (typeof resource.custom_id === 'string' && resource.custom_id.trim()) {
      providerOrderId = resource.custom_id.trim();
    } else if (typeof resource.invoice_id === 'string' && resource.invoice_id.trim()) {
      providerOrderId = resource.invoice_id.trim();
    }

    const providerPaymentId =
      typeof relatedIds?.capture_id === 'string' && relatedIds.capture_id.trim()
        ? relatedIds.capture_id.trim()
        : !isOrderEvent && typeof resource.id === 'string' && resource.id.trim()
          ? resource.id.trim()
          : null;

    const amountObj =
      (resource.amount && typeof resource.amount === 'object'
        ? (resource.amount as Record<string, unknown>)
        : null) ??
      (firstUnit?.amount && typeof firstUnit.amount === 'object'
        ? (firstUnit.amount as Record<string, unknown>)
        : null);

    const reportedCurrencyCode =
      amountObj && typeof amountObj.currency_code === 'string' && amountObj.currency_code.trim().length === 3
        ? amountObj.currency_code.trim().toUpperCase()
        : null;
    const reportedAmountMinor = parsePayPalAmountMinor(amountObj?.value, reportedCurrencyCode);

    // CHECKOUT.ORDER.APPROVED must NEVER map to PAID — it still awaits capture.
    let statusRaw: string;
    if (eventType === 'CHECKOUT.ORDER.APPROVED') {
      statusRaw = 'APPROVED';
    } else if (eventType === 'CHECKOUT.ORDER.VOIDED') {
      statusRaw = 'VOIDED';
    } else if (eventType === 'PAYMENT.CAPTURE.REFUNDED' || eventType === 'PAYMENT.CAPTURE.REVERSED') {
      statusRaw = 'REFUNDED';
    } else if (eventType === 'PAYMENT.CAPTURE.DENIED' || eventType === 'PAYMENT.CAPTURE.DECLINED') {
      statusRaw = 'DENIED';
    } else if (eventType === 'PAYMENT.CAPTURE.PENDING') {
      statusRaw = 'PENDING';
    } else if (eventType === 'PAYMENT.CAPTURE.COMPLETED') {
      statusRaw = typeof resource.status === 'string' ? resource.status : 'COMPLETED';
    } else {
      statusRaw = typeof resource.status === 'string' ? resource.status : eventType;
    }

    const statusDetails =
      resource.status_details && typeof resource.status_details === 'object'
        ? (resource.status_details as Record<string, unknown>)
        : null;

    return {
      eventId:
        typeof envelope.id === 'string' && envelope.id.trim()
          ? envelope.id.trim()
          : `${eventType}:${providerOrderId ?? 'none'}:${input.payloadSha256.slice(0, 16)}`,
      eventType,
      providerOrderId,
      providerPaymentId,
      incomingPaymentStatus: mapPayPalStatusToPaymentState(statusRaw),
      incomingEventKind: eventType.includes('EXPIRED')
        ? 'ORDER_EXPIRED'
        : eventType.includes('VOID') || eventType.includes('CANCEL') || eventType.includes('REVERSED')
          ? 'ORDER_CANCELLED'
          : 'PAYMENT',
      reportedAmountMinor,
      reportedCurrencyCode,
      paymentMethodSummary: 'PAYPAL',
      failureReason: sanitizeFailureReason(statusDetails?.reason),
    };
  }

  async createPrepaidCheckout(input: {
    tenantId: string;
    orderId: string;
    orderNumber: string;
    amountMinor: number;
    currencyCode: string;
    countryCode?: string | null;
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
    const baseUrl = this.assertReadyForCurrency(currencyCode);
    const formattedValue = formatPayPalAmountValue(input.amountMinor, currencyCode);

    const requestRef =
      input.providerOrderId ?? buildPayPalReference(input.orderNumber, input.attemptNumber ?? 1);

    const safeInputReturn = validateSafeHttpUrl(input.returnUrl);
    const safeBaseReturn =
      validateSafeHttpUrl(this.config.returnUrlBase)?.replace(/\/+$/, '') ?? null;
    const returnUrl =
      safeInputReturn ??
      (safeBaseReturn
        ? `${safeBaseReturn}/payment-return?provider=paypal&reference=${encodeURIComponent(requestRef)}`
        : null);
    const cancelUrl =
      safeInputReturn ??
      (safeBaseReturn ? `${safeBaseReturn}/payment-return?provider=paypal&cancelled=1` : null);

    if (!returnUrl || !cancelUrl) {
      throw new AppError(
        503,
        'PAYMENT_PROVIDER_NOT_CONFIGURED',
        'PayPal return URL base is not configured in this environment.',
      );
    }

    const accessToken = await this.getAccessToken();

    const purchaseUnit: Record<string, unknown> = {
      reference_id: requestRef.slice(0, 256),
      custom_id: requestRef.slice(0, 127),
      invoice_id: input.orderNumber.slice(0, 127),
      description: `BEGFLOW Order ${input.orderNumber}`.slice(0, 127),
      amount: {
        currency_code: currencyCode,
        value: formattedValue,
      },
    };
    if (this.config.merchantId) {
      purchaseUnit.payee = { merchant_id: this.config.merchantId };
    }

    const payload = {
      intent: 'CAPTURE',
      purchase_units: [purchaseUnit],
      payment_source: {
        paypal: {
          experience_context: {
            payment_method_preference: 'IMMEDIATE_PAYMENT_REQUIRED',
            shipping_preference: 'NO_SHIPPING',
            user_action: 'PAY_NOW',
            return_url: returnUrl,
            cancel_url: cancelUrl,
          },
        },
      },
    };

    const res = await this.fetchWithTimeoutAndRetry(
      `${baseUrl}/v2/checkout/orders`,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          'PayPal-Request-Id': requestRef,
        },
        body: JSON.stringify(payload),
      },
      1,
    );

    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok || !body) {
      const safeMsg =
        sanitizeFailureReason(body?.message) ?? 'PayPal rejected order creation.';
      throw new AppError(502, 'PAYMENT_SESSION_CREATE_FAILED', safeMsg);
    }

    const paypalOrderId =
      typeof body.id === 'string' && body.id.trim().length > 0 ? body.id.trim() : null;
    if (!paypalOrderId) {
      throw new AppError(
        502,
        'PAYMENT_SESSION_MISSING',
        'PayPal response did not include a valid order identifier.',
      );
    }

    const links = Array.isArray(body.links) ? (body.links as Array<Record<string, unknown>>) : [];
    const approveLink =
      links.find((l) => l.rel === 'payer-action') ?? links.find((l) => l.rel === 'approve');
    const redirectUrl = validateSafeHttpUrl(
      typeof approveLink?.href === 'string' ? approveLink.href : null,
    );

    const expiresAtIso = input.expiresAt
      ? input.expiresAt.toISOString()
      : new Date(Date.now() + 30 * 60 * 1000).toISOString();

    return {
      providerOrderId: paypalOrderId,
      checkoutSessionId: paypalOrderId,
      ...(redirectUrl ? { redirectUrl } : {}),
      expiresAt: expiresAtIso,
    };
  }

  private evaluateOrderResponse(
    body: Record<string, unknown>,
    expectedAmountMinor: number,
    expectedCurrency: string,
  ): PayPalVerificationSnapshot {
    const verifiedAt = new Date().toISOString();
    const orderStatus = typeof body.status === 'string' ? body.status.trim().toUpperCase() : '';

    const purchaseUnits = Array.isArray(body.purchase_units)
      ? (body.purchase_units as Array<Record<string, unknown>>)
      : [];
    const firstUnit = purchaseUnits[0] ?? null;

    // Optional strict payee merchant check when PAYPAL_MERCHANT_ID is configured.
    if (this.config.merchantId) {
      const payee =
        firstUnit?.payee && typeof firstUnit.payee === 'object'
          ? (firstUnit.payee as Record<string, unknown>)
          : null;
      const incomingMerchantId =
        typeof payee?.merchant_id === 'string' ? payee.merchant_id.trim() : '';
      if (incomingMerchantId && !safeEqualStrings(incomingMerchantId, this.config.merchantId)) {
        return {
          status: 'PENDING',
          failureReason: 'MERCHANT_ID_MISMATCH',
          verifiedAt,
        };
      }
    }

    const payments =
      firstUnit?.payments && typeof firstUnit.payments === 'object'
        ? (firstUnit.payments as Record<string, unknown>)
        : null;
    const captures = Array.isArray(payments?.captures)
      ? (payments.captures as Array<Record<string, unknown>>)
      : [];
    const firstCapture = captures[0] ?? null;

    const captureStatus =
      firstCapture && typeof firstCapture.status === 'string'
        ? firstCapture.status.trim().toUpperCase()
        : '';
    const providerPaymentId =
      firstCapture && typeof firstCapture.id === 'string' && firstCapture.id.trim()
        ? firstCapture.id.trim()
        : undefined;

    const amountObj =
      (firstCapture?.amount && typeof firstCapture.amount === 'object'
        ? (firstCapture.amount as Record<string, unknown>)
        : null) ??
      (firstUnit?.amount && typeof firstUnit.amount === 'object'
        ? (firstUnit.amount as Record<string, unknown>)
        : null);

    const rawCurrency =
      amountObj && typeof amountObj.currency_code === 'string' && amountObj.currency_code.trim().length === 3
        ? amountObj.currency_code.trim().toUpperCase()
        : null;
    const amountMinorVerified = parsePayPalAmountMinor(amountObj?.value, rawCurrency);

    // Prefer capture status when captures exist; otherwise order status (with APPROVED staying PENDING).
    const effectiveStatusRaw = captureStatus || orderStatus;
    const mappedStatus = mapPayPalStatusToPaymentState(effectiveStatusRaw);

    if (mappedStatus === 'PAID') {
      if (rawCurrency !== expectedCurrency || amountMinorVerified !== expectedAmountMinor) {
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

    const statusDetails =
      firstCapture?.status_details && typeof firstCapture.status_details === 'object'
        ? (firstCapture.status_details as Record<string, unknown>)
        : null;

    return {
      status: mappedStatus,
      providerPaymentId,
      paymentMethodSummary: 'PAYPAL',
      failureReason:
        mappedStatus === 'FAILED'
          ? sanitizeFailureReason(statusDetails?.reason ?? effectiveStatusRaw)
          : mappedStatus === 'PENDING' && orderStatus === 'APPROVED'
            ? 'PAYPAL_CAPTURE_REQUIRED'
            : null,
      amountMinorVerified,
      currencyCodeVerified: rawCurrency,
      verifiedAt,
    };
  }

  /**
   * Captures an approved PayPal Orders v2 order server-side (`POST /v2/checkout/orders/{id}/capture`).
   * Strictly checks merchant ID (when configured), currency, and exact minor-unit amount
   * before ever returning PAID.
   */
  async captureOrder(input: {
    providerOrderId: string;
    expectedAmountMinor: number;
    expectedCurrencyCode: string;
    idempotencyKey?: string;
  }): Promise<PayPalVerificationSnapshot> {
    const expectedCurrency = input.expectedCurrencyCode.trim().toUpperCase();
    const baseUrl = this.assertReadyForCurrency(expectedCurrency);
    const accessToken = await this.getAccessToken();

    const encodedId = encodeURIComponent(input.providerOrderId.trim());
    const res = await this.fetchWithTimeoutAndRetry(
      `${baseUrl}/v2/checkout/orders/${encodedId}/capture`,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          'PayPal-Request-Id':
            input.idempotencyKey?.trim() || `cap_${input.providerOrderId.trim()}`.slice(0, 108),
        },
        body: '{}',
      },
      1,
    );

    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok || !body) {
      const safeMsg =
        sanitizeFailureReason(body?.message) ??
        'Unable to capture PayPal order. Payment status remains unconfirmed.';
      throw new AppError(502, 'PAYMENT_CAPTURE_FAILED', safeMsg);
    }

    return this.evaluateOrderResponse(body, input.expectedAmountMinor, expectedCurrency);
  }

  /**
   * Read-only server-to-server order verification (`GET /v2/checkout/orders/{id}`).
   * Strictly keeps APPROVED as PENDING until captured and verified COMPLETED with exact
   * currency, amount, and (optional) merchant ID parity.
   */
  async verifyOrderStatusServerSide(input: {
    providerOrderId: string;
    expectedAmountMinor: number;
    expectedCurrencyCode: string;
  }): Promise<PayPalVerificationSnapshot> {
    const expectedCurrency = input.expectedCurrencyCode.trim().toUpperCase();
    const baseUrl = this.assertReadyForCurrency(expectedCurrency);
    const accessToken = await this.getAccessToken();

    const encodedId = encodeURIComponent(input.providerOrderId.trim());
    const res = await this.fetchWithTimeoutAndRetry(
      `${baseUrl}/v2/checkout/orders/${encodedId}`,
      {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
      },
      1,
    );

    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok || !body) {
      throw new AppError(
        502,
        'PAYMENT_VERIFY_FAILED',
        'Unable to verify payment status with PayPal. Order status remains unchanged.',
      );
    }

    return this.evaluateOrderResponse(body, input.expectedAmountMinor, expectedCurrency);
  }
}
