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

export type AdyenEnv = 'SANDBOX' | 'PRODUCTION';

export interface AdyenAdapterConfig {
  env: AdyenEnv;
  apiKey: string;
  merchantAccount: string;
  hmacKey: string;
  liveEndpointUrlPrefix?: string;
  apiVersion?: string;
  timeoutMs?: number;
  returnUrlBase?: string | null;
  supportedCountries: readonly string[];
  supportedCurrencies: readonly string[];
  fetchImpl?: typeof fetch;
}

const ADYEN_TEST_BASE_HOST = 'https://checkout-test.adyen.com';
const LIVE_PREFIX_REGEX = /^[A-Za-z0-9-]{3,64}$/;
const API_VERSION_REGEX = /^v\d{1,3}$/;
const HEX_KEY_REGEX = /^[0-9a-fA-F]+$/;

const MODIFICATION_EVENT_CODES = new Set([
  'AUTHORISATION_ADJUSTMENT',
  'CAPTURE',
  'CAPTURE_FAILED',
  'CANCELLATION',
  'CANCEL_OR_REFUND',
  'REFUND',
  'REFUND_FAILED',
  'REFUNDED_REVERSED',
  'CHARGEBACK',
  'SECOND_CHARGEBACK',
]);

/**
 * Resolves the official Adyen Checkout API base URL.
 * - TEST/SANDBOX: `https://checkout-test.adyen.com/{apiVersion}`
 * - LIVE/PRODUCTION: `https://{liveEndpointUrlPrefix}-checkout-live.adyenpayments.com/checkout/{apiVersion}`
 * Fails closed with 503 if PRODUCTION lacks a valid live endpoint prefix (never falls back to sandbox).
 */
export function resolveAdyenBaseUrl(config: {
  env: AdyenEnv;
  liveEndpointUrlPrefix?: string;
  apiVersion?: string;
}): string {
  const versionRaw = (config.apiVersion ?? 'v71').trim();
  const apiVersion = API_VERSION_REGEX.test(versionRaw) ? versionRaw : 'v71';

  if (config.env === 'PRODUCTION') {
    const prefix = (config.liveEndpointUrlPrefix ?? '').trim();
    if (!LIVE_PREFIX_REGEX.test(prefix)) {
      throw new AppError(
        503,
        'PAYMENT_PROVIDER_NOT_CONFIGURED',
        'ADYEN_LIVE_ENDPOINT_URL_PREFIX must be configured with a valid Adyen live prefix in PRODUCTION mode.',
      );
    }
    return `https://${prefix}-checkout-live.adyenpayments.com/checkout/${apiVersion}`;
  }

  return `${ADYEN_TEST_BASE_HOST}/${apiVersion}`;
}

/**
 * Maps Adyen Standard Webhook notification event codes + success flag to BEGFLOW payment states.
 * Unknown, adjustment, or ambiguous events ALWAYS map to PENDING — never PAID.
 */
export function mapAdyenEventToPaymentState(
  eventCode: string | null | undefined,
  success: boolean | string | null | undefined,
  modificationAction?: string | null,
): Exclude<OrderPaymentState, 'NOT_INITIATED'> {
  const code = (eventCode ?? '').trim().toUpperCase();
  const isSuccess = success === true || String(success ?? '').toLowerCase() === 'true';
  const action = (modificationAction ?? '').trim().toLowerCase();

  switch (code) {
    case 'AUTHORISATION':
    case 'CAPTURE':
      return isSuccess ? 'PAID' : 'FAILED';
    case 'AUTHORISATION_ADJUSTMENT':
      // An adjustment modifies an existing pre-authorisation (e.g., final bill/tip).
      // It must never mark an unpaid order PAID or regress an already paid order.
      return 'PENDING';
    case 'CANCELLATION':
      return isSuccess ? 'FAILED' : 'PENDING';
    case 'CANCEL_OR_REFUND':
      if (action === 'refund') {
        return isSuccess ? 'REFUNDED' : 'REFUND_PENDING';
      }
      return isSuccess ? 'FAILED' : 'PENDING';
    case 'REFUND':
      return isSuccess ? 'REFUNDED' : 'REFUND_PENDING';
    case 'REFUND_FAILED':
      return 'REFUND_PENDING';
    case 'OFFER_CLOSED':
    case 'EXPIRE':
      return 'EXPIRED';
    case 'CHARGEBACK':
    case 'SECOND_CHARGEBACK':
    case 'CAPTURE_FAILED':
    case 'REFUNDED_REVERSED':
    default:
      return 'PENDING';
  }
}

/**
 * Maps official Adyen Checkout API v71 `GET /sessions/{sessionId}` statuses
 * to BEGFLOW payment states. Unknown/ambiguous values ALWAYS map to PENDING — never PAID.
 */
export function mapAdyenSessionStatusToPaymentState(
  rawStatus: string | null | undefined,
): Exclude<OrderPaymentState, 'NOT_INITIATED'> {
  const normalized = (rawStatus ?? '').trim().toLowerCase();
  switch (normalized) {
    case 'completed':
      return 'PAID';
    case 'refused':
    case 'canceled':
    case 'cancelled':
      return 'FAILED';
    case 'expired':
      return 'EXPIRED';
    case 'paymentpending':
    case 'active':
    default:
      return 'PENDING';
  }
}

function escapeAdyenHmacField(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/:/g, '\\:');
}

/**
 * Verifies an Adyen Standard Webhook `NotificationRequestItem` HMAC-SHA256 signature.
 * Follows Adyen's official specification:
 * - Hex-decoded binary HMAC key (even-length hex string)
 * - Exact 8 canonical colon-delimited fields (with `\` and `:` escaped):
 *   pspReference:originalReference:merchantAccountCode:merchantReference:value:currency:eventCode:success
 * - Base64-encoded HMAC-SHA256 digest compared in constant time
 * - Optional expectedMerchantAccount check and eventDate replay-window check
 */
export function verifyAdyenNotificationHmac(params: {
  item: Record<string, unknown>;
  hmacKeyHex: string;
  expectedMerchantAccount?: string;
  nowMs?: number;
  maxAgeMs?: number;
}): ProviderWebhookVerifyResult {
  const { item, hmacKeyHex, expectedMerchantAccount, nowMs, maxAgeMs } = params;
  const trimmedKey = hmacKeyHex.trim();
  if (!trimmedKey || trimmedKey.length % 2 !== 0 || !HEX_KEY_REGEX.test(trimmedKey)) {
    return { valid: false, reason: 'not_configured' };
  }

  const additionalData =
    item.additionalData && typeof item.additionalData === 'object'
      ? (item.additionalData as Record<string, unknown>)
      : null;
  const providedSig =
    additionalData && typeof additionalData.hmacSignature === 'string'
      ? additionalData.hmacSignature.trim()
      : '';
  if (!providedSig) {
    return { valid: false, reason: 'missing_headers' };
  }

  const keyBytes = Buffer.from(trimmedKey, 'hex');
  if (keyBytes.length === 0) {
    return { valid: false, reason: 'not_configured' };
  }

  const amount =
    item.amount && typeof item.amount === 'object'
      ? (item.amount as Record<string, unknown>)
      : {};

  const fields = [
    item.pspReference ?? '',
    item.originalReference ?? '',
    item.merchantAccountCode ?? '',
    item.merchantReference ?? '',
    amount.value ?? '',
    amount.currency ?? '',
    item.eventCode ?? '',
    item.success ?? '',
  ].map((v) => escapeAdyenHmacField(String(v)));

  const signingString = fields.join(':');
  const computedBase64 = crypto
    .createHmac('sha256', keyBytes)
    .update(signingString, 'utf8')
    .digest('base64');

  if (!safeEqualStrings(providedSig, computedBase64)) {
    return { valid: false, reason: 'invalid_signature' };
  }

  if (expectedMerchantAccount && typeof item.merchantAccountCode === 'string') {
    const incomingAccount = item.merchantAccountCode.trim();
    if (incomingAccount && !safeEqualStrings(incomingAccount, expectedMerchantAccount.trim())) {
      return { valid: false, reason: 'invalid_signature' };
    }
  }

  if (typeof item.eventDate === 'string' && item.eventDate.trim().length > 0) {
    const eventTimeMs = Date.parse(item.eventDate.trim());
    if (!Number.isFinite(eventTimeMs)) {
      return { valid: false, reason: 'invalid_timestamp' };
    }
    const effectiveNow = nowMs ?? Date.now();
    const effectiveMaxAge = maxAgeMs ?? 5 * 60 * 1000;
    if (Math.abs(effectiveNow - eventTimeMs) > effectiveMaxAge) {
      return { valid: false, reason: 'stale_timestamp' };
    }
  }

  return { valid: true };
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
 * Validates ISO 4217 minor-unit integer precision for Adyen Checkout API v71.
 * Adyen natively accepts integer minor units for 0-, 2-, and 3-decimal currencies
 * (e.g., JPY=1200, EUR=1250, KWD=2505). Never rounds or converts currencies silently.
 */
export function assertAdyenAmountMinorUnits(amountMinor: number, currencyCode: string): number {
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
  // Confirm currency minor unit precision resolves cleanly (0, 2, or 3 decimals).
  const minorUnits = getCurrencyMinorUnits(normalized);
  if (minorUnits < 0 || minorUnits > 3) {
    throw new AppError(
      409,
      'PAYMENT_CURRENCY_UNSUPPORTED',
      `Currency ${normalized} minor-unit precision is not supported by this adapter.`,
    );
  }
  return amountMinor;
}

function buildAdyenMerchantReference(orderNumber: string, attemptNumber: number): string {
  const cleaned = orderNumber.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32);
  const nonce = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `bf_ad_${cleaned}_a${attemptNumber}_${nonce}`;
}

/**
 * Official server-side Adyen Checkout API v71 adapter implementing BEGFLOW's
 * PaymentProviderAdapter contract.
 *
 * Uses Adyen's official REST API:
 * - `POST /sessions` (`X-API-Key`, `Idempotency-Key`, `mode: "hosted"`) for session creation.
 * - `GET /sessions/{sessionId}?sessionResult={sessionResult}` for redirect-time S2S verification
 *   when `sessionResult` is provided. Fails closed when `sessionResult` is absent (Adyen does not
 *   expose a sessionResult-free session lookup endpoint).
 * - Official Standard Webhook HMAC-SHA256 verification (8 canonical fields, hex key, Base64 sig),
 *   with `merchantAccountCode`, `live` environment parity, and `eventDate` replay checks.
 *
 * Capability guard:
 * Never assumes Adyen supports every country or currency. Both `supportedCountries` and
 * `supportedCurrencies` must be explicitly configured for the merchant account.
 */
export class AdyenPaymentAdapter implements PaymentProviderAdapter {
  readonly providerCode = 'ADYEN' as const;
  readonly displayName = 'Adyen';
  readonly integrationStatus = 'IMPLEMENTED_ADAPTER' as const;
  // Official Adyen Checkout v71 contract: HMAC-verified Standard Webhooks are the authoritative
  // payment confirmation source because GET /sessions/{id} requires a redirect sessionResult.
  readonly webhookIsAuthoritative = true;
  readonly supportedCountries: readonly string[];
  readonly supportedCurrencies: readonly string[];
  private readonly config: AdyenAdapterConfig;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(config: AdyenAdapterConfig) {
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

  get mode(): AdyenEnv {
    return this.config.env;
  }

  isConfigured(): boolean {
    if (!this.config.apiKey || !this.config.merchantAccount) {
      return false;
    }
    if (this.config.env === 'PRODUCTION') {
      return LIVE_PREFIX_REGEX.test((this.config.liveEndpointUrlPrefix ?? '').trim());
    }
    return true;
  }

  isWebhookConfigured(): boolean {
    const trimmed = this.config.hmacKey.trim();
    return Boolean(trimmed && trimmed.length % 2 === 0 && HEX_KEY_REGEX.test(trimmed));
  }

  supportsCurrency(currencyCode: string): boolean {
    const normalized = currencyCode.trim().toUpperCase();
    return this.supportedCurrencies.includes(normalized);
  }

  private assertReadyForCurrency(currencyCode: string): string {
    if (!this.config.apiKey || !this.config.merchantAccount) {
      throw new AppError(
        503,
        'PAYMENT_PROVIDER_NOT_CONFIGURED',
        'Adyen credentials are not configured in this environment.',
      );
    }
    const baseUrl = resolveAdyenBaseUrl({
      env: this.config.env,
      liveEndpointUrlPrefix: this.config.liveEndpointUrlPrefix,
      apiVersion: this.config.apiVersion,
    });
    const normalized = currencyCode.trim().toUpperCase();
    if (!this.supportsCurrency(normalized)) {
      throw new AppError(
        409,
        'PAYMENT_CURRENCY_UNSUPPORTED',
        `Adyen is not configured to accept ${normalized} payments for this merchant account.`,
        {
          provider: this.providerCode,
          currencyCode: normalized,
          supportedCurrencies: this.supportedCurrencies,
        },
      );
    }
    return baseUrl;
  }

  private authHeaders(opts?: { idempotencyKey?: string; contentType?: string }): Record<string, string> {
    return {
      Accept: 'application/json',
      'X-API-Key': this.config.apiKey,
      ...(opts?.contentType ? { 'Content-Type': opts.contentType } : {}),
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
        ? 'Adyen did not respond in time. Please check payment status before retrying.'
        : 'Unable to reach Adyen right now. Payment status remains unconfirmed.',
    );
  }

  verifyWebhook(input: {
    rawBody: string;
    headers: Record<string, string | undefined>;
    secretOverride?: string;
    maxAgeMs?: number;
    nowMs?: number;
  }): ProviderWebhookVerifyResult {
    const hmacKey = input.secretOverride ?? this.config.hmacKey;
    if (!hmacKey || !hmacKey.trim()) {
      return { valid: false, reason: 'not_configured' };
    }

    let parsed: {
      live?: string | boolean;
      notificationItems?: Array<{ NotificationRequestItem?: Record<string, unknown> }>;
    };
    try {
      parsed = JSON.parse(input.rawBody) as typeof parsed;
    } catch {
      return { valid: false, reason: 'invalid_signature' };
    }

    if (!parsed || typeof parsed !== 'object') {
      return { valid: false, reason: 'missing_headers' };
    }

    // Fail closed if Adyen envelope live/test indicator disagrees with configured adapter env.
    if (parsed.live !== undefined && parsed.live !== null) {
      const isLivePayload = parsed.live === true || String(parsed.live).toLowerCase() === 'true';
      const isLiveEnv = this.config.env === 'PRODUCTION';
      if (isLivePayload !== isLiveEnv) {
        return { valid: false, reason: 'invalid_signature' };
      }
    }

    const item = parsed.notificationItems?.[0]?.NotificationRequestItem;
    if (!item || typeof item !== 'object') {
      return { valid: false, reason: 'missing_headers' };
    }

    return verifyAdyenNotificationHmac({
      item,
      hmacKeyHex: hmacKey,
      expectedMerchantAccount: this.config.merchantAccount || undefined,
      nowMs: input.nowMs,
      maxAgeMs: input.maxAgeMs,
    });
  }

  parseWebhookEvent(input: {
    rawBody: string;
    decodedJson: unknown;
    headers: Record<string, string | undefined>;
    payloadSha256: string;
  }): ParsedProviderWebhookEvent | null {
    if (!input.decodedJson || typeof input.decodedJson !== 'object') return null;
    const envelope = input.decodedJson as {
      notificationItems?: Array<{ NotificationRequestItem?: Record<string, unknown> }>;
    };
    const item = envelope.notificationItems?.[0]?.NotificationRequestItem;
    if (!item || typeof item !== 'object') return null;

    const eventCode = typeof item.eventCode === 'string' ? item.eventCode.trim().toUpperCase() : '';
    if (!eventCode) return null;

    const providerOrderId =
      typeof item.merchantReference === 'string' && item.merchantReference.trim()
        ? item.merchantReference.trim()
        : null;
    const pspReference =
      typeof item.pspReference === 'string' && item.pspReference.trim()
        ? item.pspReference.trim()
        : null;
    const originalReference =
      typeof item.originalReference === 'string' && item.originalReference.trim()
        ? item.originalReference.trim()
        : null;

    // Preserve the original authorisation PSP reference on modification events while still
    // keying webhook idempotency (eventId) uniquely by the modification's own pspReference.
    const providerPaymentId =
      MODIFICATION_EVENT_CODES.has(eventCode) && originalReference
        ? originalReference
        : pspReference;

    const amount =
      item.amount && typeof item.amount === 'object'
        ? (item.amount as Record<string, unknown>)
        : {};
    const reportedAmountMinor =
      typeof amount.value === 'number' && Number.isSafeInteger(amount.value) ? amount.value : null;
    const reportedCurrencyCode =
      typeof amount.currency === 'string' && amount.currency.trim().length === 3
        ? amount.currency.trim().toUpperCase()
        : null;

    const additionalData =
      item.additionalData && typeof item.additionalData === 'object'
        ? (item.additionalData as Record<string, unknown>)
        : null;
    const modificationAction =
      additionalData && typeof additionalData['modification.action'] === 'string'
        ? additionalData['modification.action'].trim().toLowerCase()
        : null;

    const incomingEventKind: 'PAYMENT' | 'ORDER_EXPIRED' | 'ORDER_CANCELLED' =
      eventCode === 'OFFER_CLOSED' || eventCode === 'EXPIRE'
        ? 'ORDER_EXPIRED'
        : eventCode === 'CANCELLATION' ||
            (eventCode === 'CANCEL_OR_REFUND' && modificationAction === 'cancel')
          ? 'ORDER_CANCELLED'
          : 'PAYMENT';

    return {
      eventId: `${eventCode}:${pspReference ?? 'none'}:${input.payloadSha256.slice(0, 16)}`,
      eventType: eventCode,
      providerOrderId,
      providerPaymentId,
      incomingPaymentStatus: mapAdyenEventToPaymentState(
        eventCode,
        item.success as boolean | string | undefined,
        modificationAction,
      ),
      incomingEventKind,
      reportedAmountMinor,
      reportedCurrencyCode,
      paymentMethodSummary: sanitizePaymentMethodSummary(item.paymentMethod),
      failureReason: sanitizeFailureReason(item.reason),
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
    const verifiedAmountMinor = assertAdyenAmountMinorUnits(input.amountMinor, currencyCode);

    const merchantReference =
      input.providerOrderId ??
      buildAdyenMerchantReference(input.orderNumber, input.attemptNumber ?? 1);

    const safeInputReturn = validateSafeHttpUrl(input.returnUrl);
    const safeBaseReturn =
      validateSafeHttpUrl(this.config.returnUrlBase)?.replace(/\/+$/, '') ?? null;
    const returnUrl =
      safeInputReturn ??
      (safeBaseReturn
        ? `${safeBaseReturn}/payment-return?provider=adyen&reference=${encodeURIComponent(merchantReference)}`
        : null);

    if (!returnUrl) {
      throw new AppError(
        503,
        'PAYMENT_PROVIDER_NOT_CONFIGURED',
        'Adyen return URL base is not configured in this environment.',
      );
    }

    // Adyen Checkout Sessions require expiresAt between 1 minute and 24 hours from now.
    const nowMs = Date.now();
    const requestedMs = input.expiresAt ? input.expiresAt.getTime() : nowMs + 30 * 60 * 1000;
    const clampedExpiresAtMs = Math.min(
      Math.max(requestedMs, nowMs + 2 * 60 * 1000),
      nowMs + 23 * 60 * 60 * 1000,
    );
    const expiresAtIso = new Date(clampedExpiresAtMs).toISOString();

    const normalizedCountry = input.countryCode?.trim().toUpperCase() ?? '';
    const payload: Record<string, unknown> = {
      merchantAccount: this.config.merchantAccount,
      reference: merchantReference,
      amount: {
        currency: currencyCode,
        value: verifiedAmountMinor,
      },
      returnUrl,
      mode: 'hosted',
      expiresAt: expiresAtIso,
      shopperReference: input.orderId,
      metadata: {
        begflow_tenant_id: input.tenantId,
        begflow_order_id: input.orderId,
        begflow_order_number: input.orderNumber,
        begflow_provider_order_id: merchantReference,
      },
    };

    if (/^[A-Z]{2}$/.test(normalizedCountry)) {
      payload.countryCode = normalizedCountry;
    }

    const res = await this.fetchWithTimeoutAndRetry(
      `${baseUrl}/sessions`,
      {
        method: 'POST',
        headers: this.authHeaders({
          idempotencyKey: merchantReference,
          contentType: 'application/json',
        }),
        body: JSON.stringify(payload),
      },
      1,
    );

    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok || !body) {
      const safeMsg =
        sanitizeFailureReason(body?.message) ?? 'Adyen rejected checkout session creation.';
      throw new AppError(502, 'PAYMENT_SESSION_CREATE_FAILED', safeMsg);
    }

    const sessionId =
      typeof body.id === 'string' && body.id.trim().length > 0 ? body.id.trim() : null;
    if (!sessionId) {
      throw new AppError(
        502,
        'PAYMENT_SESSION_MISSING',
        'Adyen response did not include a valid session identifier.',
      );
    }

    const redirectUrl = validateSafeHttpUrl(typeof body.url === 'string' ? body.url : null);
    const responseExpiresAt =
      typeof body.expiresAt === 'string' && Number.isFinite(Date.parse(body.expiresAt))
        ? new Date(body.expiresAt).toISOString()
        : expiresAtIso;

    return {
      providerOrderId: merchantReference,
      checkoutSessionId: sessionId,
      ...(redirectUrl ? { redirectUrl } : {}),
      expiresAt: responseExpiresAt,
    };
  }

  /**
   * Server-to-server session verification using Adyen's official
   * `GET /sessions/{sessionId}?sessionResult={sessionResult}` contract.
   *
   * Adyen requires the redirect `sessionResult` token; without it, this method
   * fails closed and returns PENDING (`ADYEN_WEBHOOK_CONFIRMATION_REQUIRED`) rather
   * than inventing an unsupported lookup endpoint or falsely confirming PAID.
   */
  async verifyOrderStatusServerSide(input: {
    providerOrderId: string;
    expectedAmountMinor: number;
    expectedCurrencyCode: string;
    checkoutSessionId?: string | null;
    sessionResult?: string | null;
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
    const baseUrl = this.assertReadyForCurrency(expectedCurrency);
    const verifiedAt = new Date().toISOString();

    const sessionId = input.checkoutSessionId?.trim() ?? '';
    const sessionResult = input.sessionResult?.trim() ?? '';

    if (!sessionId || !sessionResult) {
      return {
        status: 'PENDING',
        failureReason: 'ADYEN_WEBHOOK_CONFIRMATION_REQUIRED',
        verifiedAt,
      };
    }

    const url = `${baseUrl}/sessions/${encodeURIComponent(sessionId)}?sessionResult=${encodeURIComponent(sessionResult)}`;
    const res = await this.fetchWithTimeoutAndRetry(
      url,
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
        'Unable to verify payment status with Adyen. Order status remains unchanged.',
      );
    }

    const mappedStatus = mapAdyenSessionStatusToPaymentState(
      typeof body.status === 'string' ? body.status : null,
    );

    const paymentsArr = Array.isArray(body.payments)
      ? (body.payments as Array<Record<string, unknown>>)
      : [];
    const firstPayment = paymentsArr[0] ?? null;

    const amountObj =
      (firstPayment?.amount && typeof firstPayment.amount === 'object'
        ? (firstPayment.amount as Record<string, unknown>)
        : null) ??
      (body.amount && typeof body.amount === 'object'
        ? (body.amount as Record<string, unknown>)
        : null);

    const amountMinorVerified =
      amountObj && typeof amountObj.value === 'number' && Number.isSafeInteger(amountObj.value)
        ? amountObj.value
        : null;
    const rawCurrency =
      amountObj && typeof amountObj.currency === 'string' && amountObj.currency.trim().length === 3
        ? amountObj.currency.trim().toUpperCase()
        : null;

    const responseRef =
      typeof body.reference === 'string' && body.reference.trim()
        ? body.reference.trim()
        : typeof body.merchantReference === 'string' && body.merchantReference.trim()
          ? body.merchantReference.trim()
          : null;

    const providerPaymentId =
      firstPayment && typeof firstPayment.pspReference === 'string' && firstPayment.pspReference.trim()
        ? firstPayment.pspReference.trim()
        : undefined;

    const methodRaw =
      firstPayment && firstPayment.paymentMethod && typeof firstPayment.paymentMethod === 'object'
        ? (firstPayment.paymentMethod as Record<string, unknown>).type
        : firstPayment?.paymentMethod;

    // Never confirm PAID if Adyen's verified reference, amount, or currency does not strictly match.
    if (mappedStatus === 'PAID') {
      if (responseRef && !safeEqualStrings(responseRef, input.providerOrderId.trim())) {
        return {
          status: 'PENDING',
          providerPaymentId,
          amountMinorVerified,
          currencyCodeVerified: rawCurrency,
          failureReason: 'MERCHANT_REFERENCE_MISMATCH',
          verifiedAt,
        };
      }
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

    return {
      status: mappedStatus,
      providerPaymentId,
      paymentMethodSummary: sanitizePaymentMethodSummary(methodRaw),
      failureReason:
        mappedStatus === 'FAILED'
          ? sanitizeFailureReason(firstPayment?.resultCode ?? body.status)
          : null,
      amountMinorVerified,
      currencyCodeVerified: rawCurrency,
      verifiedAt,
    };
  }
}
