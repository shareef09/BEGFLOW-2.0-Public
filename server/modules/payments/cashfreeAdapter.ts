import crypto from 'node:crypto';
import { AppError } from '../../middleware/errorHandler.ts';
import { majorUnitsToMinorUnits, minorUnitsToMajorString } from '../../../shared/money.ts';
import type { OrderPaymentState, PaymentProviderAdapter } from '../../../shared/types/contracts.ts';
import {
  mapCashfreeStatusToPaymentState,
  sanitizeFailureReason,
  sanitizePaymentMethodSummary,
} from './paymentState.ts';

export type CashfreeEnv = 'SANDBOX' | 'PRODUCTION';

export interface CashfreeAdapterConfig {
  env: CashfreeEnv;
  clientId: string;
  clientSecret: string;
  apiVersion: string;
  supportedCountries?: readonly string[];
  supportedCurrencies: readonly string[];
  timeoutMs: number;
  returnUrlBase: string | null;
  fetchImpl?: typeof fetch;
}

export interface CashfreeVerifiedOrderResult {
  status: OrderPaymentState;
  providerPaymentId?: string;
  paymentMethodSummary?: string | null;
  failureReason?: string | null;
  amountMinorVerified?: number | null;
  currencyCodeVerified?: string | null;
  verifiedAt: string;
}

const SANDBOX_BASE_URL = 'https://sandbox.cashfree.com/pg';
const PRODUCTION_BASE_URL = 'https://api.cashfree.com/pg';

/**
 * Normalizes a customer phone to Cashfree's expected digit format ONLY when present.
 * Falls back cleanly to a non-PII placeholder only when customer phone is absent and Cashfree
 * requires `customer_details.customer_phone` (without inventing a real person's number).
 */
function formatCashfreeCustomerPhone(e164Phone: string | null | undefined): string {
  if (e164Phone) {
    const digits = e164Phone.replace(/\D/g, '');
    if (digits.length >= 8 && digits.length <= 15) {
      return e164Phone.trim();
    }
  }
  return '0000000000';
}

function buildSafeCustomerId(tenantId: string, orderId: string): string {
  const hash = crypto
    .createHash('sha256')
    .update(`${tenantId}:${orderId}`, 'utf8')
    .digest('hex')
    .slice(0, 24);
  return `bf_${hash}`;
}

export function buildProviderOrderId(orderNumber: string, attemptNumber: number): string {
  const cleaned = orderNumber.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 28);
  const nonce = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `bf_${cleaned}_a${attemptNumber}_${nonce}`;
}

/**
 * Official Cashfree PG server-side adapter implementing the provider-independent
 * PaymentProviderAdapter contract.
 *
 * Regional note (honest capability guard):
 * Cashfree PG primarily supports merchants operating in India (INR). International
 * currencies are only enabled when explicitly listed in CASHFREE_SUPPORTED_CURRENCIES
 * and enabled on the merchant's Cashfree account. Unsupported currencies fail cleanly
 * with 409 PAYMENT_CURRENCY_UNSUPPORTED instead of silently converting to INR.
 */
export class CashfreePaymentAdapter implements PaymentProviderAdapter {
  readonly providerCode = 'CASHFREE' as const;
  readonly displayName = 'Cashfree PG';
  readonly integrationStatus = 'IMPLEMENTED_ADAPTER' as const;
  readonly supportedCountries: readonly string[];
  readonly supportedCurrencies: readonly string[];
  private readonly baseUrl: string;
  private readonly config: CashfreeAdapterConfig;
  private readonly fetchImpl: typeof fetch;

  constructor(config: CashfreeAdapterConfig) {
    this.config = config;
    const rawCountries = config.supportedCountries ?? ['IN'];
    this.supportedCountries = Object.freeze(
      rawCountries.map((c) => c.trim().toUpperCase()).filter((c) => /^[A-Z]{2}$/.test(c)),
    );
    this.supportedCurrencies = Object.freeze(
      config.supportedCurrencies.map((c) => c.trim().toUpperCase()).filter((c) => /^[A-Z]{3}$/.test(c)),
    );
    this.baseUrl = config.env === 'PRODUCTION' ? PRODUCTION_BASE_URL : SANDBOX_BASE_URL;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  get mode(): CashfreeEnv {
    return this.config.env;
  }

  isConfigured(): boolean {
    return Boolean(this.config.clientId && this.config.clientSecret);
  }

  supportsCurrency(currencyCode: string): boolean {
    const normalized = currencyCode.trim().toUpperCase();
    return this.supportedCurrencies.includes(normalized);
  }

  private assertReadyForCurrency(currencyCode: string): void {
    if (!this.isConfigured()) {
      throw new AppError(
        503,
        'CASHFREE_NOT_CONFIGURED',
        'Online payment gateway credentials are not configured in this environment.',
      );
    }
    const normalized = currencyCode.trim().toUpperCase();
    if (!this.supportsCurrency(normalized)) {
      throw new AppError(
        409,
        'PAYMENT_CURRENCY_UNSUPPORTED',
        `Cashfree is not configured to accept ${normalized} payments for this merchant account.`,
        {
          provider: this.providerCode,
          currencyCode: normalized,
          supportedCurrencies: this.supportedCurrencies,
        },
      );
    }
  }

  private authHeaders(idempotencyKey?: string): Record<string, string> {
    return {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'x-api-version': this.config.apiVersion,
      'x-client-id': this.config.clientId,
      'x-client-secret': this.config.clientSecret,
      ...(idempotencyKey ? { 'x-idempotency-key': idempotencyKey } : {}),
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
      const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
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
        ? 'Payment provider did not respond in time. Please check status before retrying.'
        : 'Unable to reach payment provider right now. Payment status remains unconfirmed.',
    );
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

    const providerOrderId =
      input.providerOrderId ?? buildProviderOrderId(input.orderNumber, input.attemptNumber ?? 1);
    const amountDecimal = Number(minorUnitsToMajorString(input.amountMinor, currencyCode));
    const expiresAt =
      input.expiresAt ?? new Date(Date.now() + 30 * 60 * 1000);

    const payload: Record<string, unknown> = {
      order_id: providerOrderId,
      order_amount: amountDecimal,
      order_currency: currencyCode,
      order_expiry_time: expiresAt.toISOString(),
      customer_details: {
        customer_id: buildSafeCustomerId(input.tenantId, input.orderId),
        customer_name: input.customerName?.trim().slice(0, 100) || 'Guest',
        customer_phone: formatCashfreeCustomerPhone(input.customerPhone),
      },
      order_note: `BEGFLOW prepaid order ${input.orderNumber}`.slice(0, 200),
      order_tags: {
        begflow_order_id: input.orderId,
      },
    };

    const rawReturnUrl =
      input.returnUrl ??
      (this.config.returnUrlBase
        ? `${this.config.returnUrlBase}/payment-return?provider=cashfree&order_id={order_id}`
        : null);
    if (rawReturnUrl) {
      try {
        const parsedReturn = new URL(rawReturnUrl.replace('{order_id}', 'placeholder'));
        if (parsedReturn.protocol === 'https:' || parsedReturn.protocol === 'http:') {
          payload.order_meta = { return_url: rawReturnUrl };
        }
      } catch {
        // Ignore invalid return URL rather than forwarding an unsafe scheme
      }
    }

    const res = await this.fetchWithTimeoutAndRetry(
      `${this.baseUrl}/orders`,
      {
        method: 'POST',
        headers: this.authHeaders(providerOrderId),
        body: JSON.stringify(payload),
      },
      1,
    );

    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok || !body) {
      const safeMsg =
        sanitizeFailureReason(body?.message) ?? 'Payment provider rejected order session creation.';
      throw new AppError(502, 'PAYMENT_SESSION_CREATE_FAILED', safeMsg);
    }

    const paymentSessionId =
      typeof body.payment_session_id === 'string' && body.payment_session_id.trim().length > 0
        ? body.payment_session_id.trim()
        : undefined;

    if (!paymentSessionId) {
      throw new AppError(
        502,
        'PAYMENT_SESSION_MISSING',
        'Payment provider response did not include a valid checkout session.',
      );
    }

    return {
      providerOrderId:
        typeof body.order_id === 'string' && body.order_id.trim()
          ? body.order_id.trim()
          : providerOrderId,
      checkoutSessionId: paymentSessionId,
      expiresAt:
        typeof body.order_expiry_time === 'string'
          ? new Date(body.order_expiry_time).toISOString()
          : expiresAt.toISOString(),
    };
  }

  async verifyOrderStatusServerSide(input: {
    providerOrderId: string;
    expectedAmountMinor: number;
    expectedCurrencyCode: string;
  }): Promise<CashfreeVerifiedOrderResult> {
    const expectedCurrency = input.expectedCurrencyCode.trim().toUpperCase();
    this.assertReadyForCurrency(expectedCurrency);

    const encodedId = encodeURIComponent(input.providerOrderId);
    const orderRes = await this.fetchWithTimeoutAndRetry(
      `${this.baseUrl}/orders/${encodedId}`,
      {
        method: 'GET',
        headers: this.authHeaders(),
      },
      1,
    );

    const orderBody = (await orderRes.json().catch(() => null)) as Record<string, unknown> | null;
    if (!orderRes.ok || !orderBody) {
      throw new AppError(
        502,
        'PAYMENT_VERIFY_FAILED',
        'Unable to verify payment status with Cashfree. Order status remains unchanged.',
      );
    }

    const verifiedAt = new Date().toISOString();
    const orderStatus = mapCashfreeStatusToPaymentState(
      typeof orderBody.order_status === 'string' ? orderBody.order_status : undefined,
    );

    const rawCurrency =
      typeof orderBody.order_currency === 'string'
        ? orderBody.order_currency.trim().toUpperCase()
        : null;
    let amountMinorVerified: number | null = null;
    if (rawCurrency && (typeof orderBody.order_amount === 'number' || typeof orderBody.order_amount === 'string')) {
      try {
        amountMinorVerified = majorUnitsToMinorUnits(orderBody.order_amount, rawCurrency);
      } catch {
        amountMinorVerified = null;
      }
    }

    // Never confirm PAID if amount or currency returned by Cashfree does not strictly match.
    if (orderStatus === 'PAID') {
      if (rawCurrency !== expectedCurrency || amountMinorVerified !== input.expectedAmountMinor) {
        return {
          status: 'PENDING',
          amountMinorVerified,
          currencyCodeVerified: rawCurrency,
          failureReason: 'AMOUNT_OR_CURRENCY_MISMATCH',
          verifiedAt,
        };
      }
    }

    // Fetch payment attempt details to capture provider payment ID and non-sensitive method summary.
    let providerPaymentId: string | undefined;
    let paymentMethodSummary: string | null = null;
    let failureReason: string | null = null;
    try {
      const paymentsRes = await this.fetchWithTimeoutAndRetry(
        `${this.baseUrl}/orders/${encodedId}/payments`,
        {
          method: 'GET',
          headers: this.authHeaders(),
        },
        0,
      );
      if (paymentsRes.ok) {
        const list = (await paymentsRes.json().catch(() => null)) as unknown;
        if (Array.isArray(list) && list.length > 0) {
          const preferred =
            list.find(
              (p): p is Record<string, unknown> =>
                typeof p === 'object' &&
                p !== null &&
                String((p as Record<string, unknown>).payment_status ?? '').toUpperCase() === 'SUCCESS',
            ) ?? (list[0] as Record<string, unknown>);
          if (preferred && typeof preferred === 'object') {
            if (preferred.cf_payment_id !== undefined && preferred.cf_payment_id !== null) {
              providerPaymentId = String(preferred.cf_payment_id);
            }
            paymentMethodSummary = sanitizePaymentMethodSummary(
              preferred.payment_group ?? preferred.payment_method,
            );
            failureReason = sanitizeFailureReason(
              preferred.payment_message ?? preferred.error_details,
            );
          }
        }
      }
    } catch {
      // Secondary metadata fetch is best-effort; do NOT convert an already-verified order status.
    }

    return {
      status: orderStatus,
      providerPaymentId,
      paymentMethodSummary,
      failureReason,
      amountMinorVerified,
      currencyCodeVerified: rawCurrency,
      verifiedAt,
    };
  }
}
