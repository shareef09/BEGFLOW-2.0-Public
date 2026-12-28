import type { OrderStatus } from '../../../shared/constants/domain.ts';
import type { OrderPaymentState } from '../../../shared/types/contracts.ts';

export type PersistedPaymentStatus = Exclude<OrderPaymentState, 'NOT_INITIATED'>;

export const PAYMENT_ALLOWED_TRANSITIONS: Record<
  PersistedPaymentStatus,
  readonly PersistedPaymentStatus[]
> = {
  PENDING: ['PAID', 'FAILED', 'EXPIRED'],
  PAID: ['REFUND_PENDING', 'REFUNDED'],
  FAILED: [],
  EXPIRED: [],
  REFUND_PENDING: ['REFUNDED'],
  REFUNDED: [],
};

export function canTransitionPaymentStatus(
  from: PersistedPaymentStatus,
  to: PersistedPaymentStatus,
): boolean {
  return PAYMENT_ALLOWED_TRANSITIONS[from].includes(to);
}

/**
 * Maps Cashfree PG order/payment statuses to BEGFLOW's internal payment state.
 * Unknown, ambiguous, or uncertain statuses ALWAYS map to PENDING — never PAID.
 */
export function mapCashfreeStatusToPaymentState(raw: string | null | undefined): PersistedPaymentStatus {
  const normalized = (raw ?? '').trim().toUpperCase();
  switch (normalized) {
    case 'PAID':
    case 'SUCCESS':
      return 'PAID';
    case 'FAILED':
    case 'USER_DROPPED':
    case 'VOID':
    case 'CANCELLED':
    case 'TERMINATED':
      return 'FAILED';
    case 'EXPIRED':
      return 'EXPIRED';
    case 'REFUND_PENDING':
      return 'REFUND_PENDING';
    case 'REFUNDED':
      return 'REFUNDED';
    case 'ACTIVE':
    case 'PENDING':
    case 'NOT_ATTEMPTED':
    case 'FLAGGED':
    default:
      return 'PENDING';
  }
}

export type WebhookTransitionDecision =
  | { action: 'APPLY'; targetOrderStatus: OrderStatus | null }
  | { action: 'IGNORE_DUPLICATE' }
  | { action: 'IGNORE_OUT_OF_ORDER'; reason: string };

/**
 * Guards against duplicate confirmations and delayed/out-of-order webhooks.
 * Example: a delayed FAILED/EXPIRED/PENDING webhook arriving after PAID is ignored cleanly
 * so a paid order can never regress.
 */
export function evaluatePaymentWebhookTransition(params: {
  currentPaymentStatus: PersistedPaymentStatus;
  currentOrderStatus: OrderStatus;
  incomingPaymentStatus: PersistedPaymentStatus;
  incomingEventKind?: 'PAYMENT' | 'ORDER_EXPIRED' | 'ORDER_CANCELLED';
}): WebhookTransitionDecision {
  const { currentPaymentStatus, currentOrderStatus, incomingPaymentStatus, incomingEventKind } =
    params;

  if (currentPaymentStatus === incomingPaymentStatus) {
    return { action: 'IGNORE_DUPLICATE' };
  }

  // Terminal protection: never regress a PAID or REFUNDED payment back to PENDING/FAILED/EXPIRED.
  if (
    (currentPaymentStatus === 'PAID' ||
      currentPaymentStatus === 'REFUND_PENDING' ||
      currentPaymentStatus === 'REFUNDED') &&
    (incomingPaymentStatus === 'PENDING' ||
      incomingPaymentStatus === 'FAILED' ||
      incomingPaymentStatus === 'EXPIRED')
  ) {
    return {
      action: 'IGNORE_OUT_OF_ORDER',
      reason: `Ignoring ${incomingPaymentStatus} event because payment is already ${currentPaymentStatus}.`,
    };
  }

  // Terminal failure/expiry protection against delayed PENDING updates.
  if (
    (currentPaymentStatus === 'FAILED' || currentPaymentStatus === 'EXPIRED') &&
    incomingPaymentStatus === 'PENDING'
  ) {
    return {
      action: 'IGNORE_OUT_OF_ORDER',
      reason: `Ignoring PENDING event because payment is already ${currentPaymentStatus}.`,
    };
  }

  // Late verified PAID after a prior FAILED/EXPIRED attempt (e.g., bank settled asynchronously)
  // is allowed only if the order itself has not been cancelled/refunded.
  if (incomingPaymentStatus === 'PAID') {
    if (currentOrderStatus === 'CANCELLED' || currentOrderStatus === 'REFUNDED') {
      return {
        action: 'IGNORE_OUT_OF_ORDER',
        reason: `Order is already ${currentOrderStatus}; late PAID requires manual reconciliation.`,
      };
    }
    if (currentOrderStatus === 'PAYMENT_PENDING' || currentOrderStatus === 'PAYMENT_FAILED' || currentOrderStatus === 'PAYMENT_EXPIRED') {
      return { action: 'APPLY', targetOrderStatus: 'PAID' };
    }
    return { action: 'IGNORE_DUPLICATE' };
  }

  if (incomingPaymentStatus === 'FAILED') {
    if (!canTransitionPaymentStatus(currentPaymentStatus, 'FAILED')) {
      return {
        action: 'IGNORE_OUT_OF_ORDER',
        reason: `Cannot move payment from ${currentPaymentStatus} to FAILED.`,
      };
    }
    const targetOrderStatus: OrderStatus | null =
      currentOrderStatus === 'PAYMENT_PENDING'
        ? incomingEventKind === 'ORDER_CANCELLED'
          ? 'CANCELLED'
          : 'PAYMENT_FAILED'
        : null;
    return { action: 'APPLY', targetOrderStatus };
  }

  if (incomingPaymentStatus === 'EXPIRED') {
    if (!canTransitionPaymentStatus(currentPaymentStatus, 'EXPIRED')) {
      return {
        action: 'IGNORE_OUT_OF_ORDER',
        reason: `Cannot move payment from ${currentPaymentStatus} to EXPIRED.`,
      };
    }
    const targetOrderStatus: OrderStatus | null =
      currentOrderStatus === 'PAYMENT_PENDING' ? 'PAYMENT_EXPIRED' : null;
    return { action: 'APPLY', targetOrderStatus };
  }

  if (incomingPaymentStatus === 'REFUNDED') {
    if (!canTransitionPaymentStatus(currentPaymentStatus, 'REFUNDED')) {
      return {
        action: 'IGNORE_OUT_OF_ORDER',
        reason: `Cannot move payment from ${currentPaymentStatus} to REFUNDED.`,
      };
    }
    const targetOrderStatus: OrderStatus | null =
      currentOrderStatus !== 'REFUNDED' ? 'REFUNDED' : null;
    return { action: 'APPLY', targetOrderStatus };
  }

  if (incomingPaymentStatus === 'REFUND_PENDING') {
    if (!canTransitionPaymentStatus(currentPaymentStatus, 'REFUND_PENDING')) {
      return {
        action: 'IGNORE_OUT_OF_ORDER',
        reason: `Cannot move payment from ${currentPaymentStatus} to REFUND_PENDING.`,
      };
    }
    const targetOrderStatus: OrderStatus | null =
      currentOrderStatus === 'PAID' ||
      currentOrderStatus === 'ACCEPTED' ||
      currentOrderStatus === 'PREPARING' ||
      currentOrderStatus === 'COMPLETED'
        ? 'REFUND_PENDING'
        : null;
    return { action: 'APPLY', targetOrderStatus };
  }

  if (canTransitionPaymentStatus(currentPaymentStatus, incomingPaymentStatus)) {
    return { action: 'APPLY', targetOrderStatus: null };
  }

  return {
    action: 'IGNORE_OUT_OF_ORDER',
    reason: `Transition from ${currentPaymentStatus} to ${incomingPaymentStatus} is not permitted.`,
  };
}

/**
 * Normalizes a non-sensitive payment method label (e.g. UPI, CARD, NET_BANKING, WALLET).
 * Explicitly strips any card numbers, CVVs, UPI VPAs, or nested gateway payloads.
 */
export function sanitizePaymentMethodSummary(raw: unknown): string | null {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9_]/g, '').slice(0, 32);
    return cleaned || null;
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const keys = Object.keys(raw as Record<string, unknown>);
    const first = keys[0];
    if (first) {
      const cleaned = first.trim().toUpperCase().replace(/[^A-Z0-9_]/g, '').slice(0, 32);
      return cleaned || null;
    }
  }
  return null;
}

/**
 * Strips potentially sensitive gateway text before storing failure_reason or audit metadata.
 */
export function sanitizeFailureReason(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const scrubbed = raw
    .replace(/\b\d{12,19}\b/g, '[REDACTED]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\b/g, '[REDACTED]')
    .trim()
    .slice(0, 200);
  return scrubbed || null;
}

const SENSITIVE_AUDIT_KEYS = /secret|token|signature|authorization|cookie|password|card|cvv|pan|vpa|upi_id|account_number/i;

export function sanitizePaymentAuditMetadata(
  input: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (SENSITIVE_AUDIT_KEYS.test(k)) continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || v === null) {
      out[k] = typeof v === 'string' ? v.slice(0, 240) : v;
    }
  }
  return out;
}
