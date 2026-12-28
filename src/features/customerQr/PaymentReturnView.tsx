import { useCallback, useEffect, useState } from 'react';
import { AlertCircle, ArrowLeft, CheckCircle2, RefreshCw } from 'lucide-react';
import { apiRequest, ApiRequestError } from '../../lib/apiClient.ts';
import { formatDateTimeInTimeZone } from '../../../shared/datetime.ts';
import { formatMoney } from '../../../shared/money.ts';
import type { PaymentReconcileResultDto } from '../../../shared/types/contracts.ts';

export const PENDING_PAYMENT_RETURN_STORAGE_KEY = 'begflow_pending_payment_return';

export interface PendingPaymentReturnMeta {
  slug: string;
  token: string;
  orderId: string;
  provider: string;
  providerOrderId: string;
}

function readPendingPaymentMeta(): PendingPaymentReturnMeta | null {
  try {
    const raw = window.sessionStorage.getItem(PENDING_PAYMENT_RETURN_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingPaymentReturnMeta>;
    if (
      typeof parsed.slug === 'string' &&
      typeof parsed.token === 'string' &&
      typeof parsed.orderId === 'string' &&
      typeof parsed.provider === 'string' &&
      parsed.slug.length > 0 &&
      parsed.token.length > 0 &&
      parsed.orderId.length > 0
    ) {
      return {
        slug: parsed.slug,
        token: parsed.token,
        orderId: parsed.orderId,
        provider: parsed.provider.toUpperCase(),
        providerOrderId: typeof parsed.providerOrderId === 'string' ? parsed.providerOrderId : '',
      };
    }
    return null;
  } catch {
    return null;
  }
}

function clearPendingPaymentMeta(): void {
  try {
    window.sessionStorage.removeItem(PENDING_PAYMENT_RETURN_STORAGE_KEY);
  } catch {
    // Ignore storage access errors in restricted browsers
  }
}

interface PaymentReturnViewProps {
  onReturnToOrder: (slug: string, token: string) => void;
  onExitToConsole: () => void;
}

/**
 * Neutral payment redirect return screen.
 * Security rule: NEVER trusts `?status=PAID`, `?success=true`, or any query parameter as proof of payment.
 * Confirmation always happens server-side via verify-payment or capture-payment against the provider API.
 */
export function PaymentReturnView({
  onReturnToOrder,
  onExitToConsole,
}: PaymentReturnViewProps) {
  const [meta] = useState<PendingPaymentReturnMeta | null>(() => readPendingPaymentMeta());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<PaymentReconcileResultDto | null>(null);

  const searchParams = new URLSearchParams(window.location.search);
  const wasCancelled = searchParams.get('cancelled') === '1';
  const sessionResultParam = searchParams.get('sessionResult')?.trim() || '';
  const queryProvider = searchParams.get('provider')?.trim().toUpperCase() || '';
  const effectiveProvider = meta?.provider || queryProvider || 'ONLINE';

  const verifyWithServer = useCallback(async () => {
    if (!meta || busy) return;
    setBusy(true);
    setError(null);
    try {
      const bodyPayload =
        sessionResultParam.length > 0 && sessionResultParam.length <= 4096
          ? { sessionResult: sessionResultParam }
          : {};
      const res = await apiRequest<PaymentReconcileResultDto>(
        `/public/qr/${encodeURIComponent(meta.token)}/orders/${encodeURIComponent(meta.orderId)}/verify-payment`,
        {
          method: 'POST',
          body: bodyPayload,
          skipAutoRefresh: true,
        },
      );
      setResult(res);
      if (res.order.status === 'PAID' || res.verifiedStatus === 'PAID') {
        clearPendingPaymentMeta();
      }
    } catch (err) {
      setError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to verify payment status with the server right now.',
      );
    } finally {
      setBusy(false);
    }
  }, [meta, busy, sessionResultParam]);

  const capturePayPalOrder = useCallback(async () => {
    if (!meta || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await apiRequest<PaymentReconcileResultDto>(
        `/public/qr/${encodeURIComponent(meta.token)}/orders/${encodeURIComponent(meta.orderId)}/capture-payment`,
        {
          method: 'POST',
          body: {},
          skipAutoRefresh: true,
        },
      );
      setResult(res);
      if (res.order.status === 'PAID' || res.verifiedStatus === 'PAID') {
        clearPendingPaymentMeta();
      }
    } catch (err) {
      setError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to finalize PayPal capture right now. Your order remains unpaid until confirmed.',
      );
    } finally {
      setBusy(false);
    }
  }, [meta, busy]);

  useEffect(() => {
    if (meta && !wasCancelled && !result && effectiveProvider !== 'PAYPAL') {
      void verifyWithServer();
    }
  }, [meta, wasCancelled, result, effectiveProvider, verifyWithServer]);

  const isPaid = result?.order.status === 'PAID' || result?.verifiedStatus === 'PAID';

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex h-14 max-w-2xl items-center justify-between gap-4 px-4 sm:px-6">
          <p className="font-display text-sm font-bold tracking-tight text-slate-900">
            BEGFLOW 2.0 · Payment Status
          </p>
          <button
            type="button"
            onClick={onExitToConsole}
            className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Console
          </button>
        </div>
      </header>

      <main className="mx-auto max-w-2xl px-4 py-10 sm:px-6">
        <section className="space-y-4 border border-slate-200 bg-white p-6">
          <div className="flex items-start gap-3">
            {isPaid ? (
              <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-teal-700" />
            ) : (
              <AlertCircle
                className={`mt-0.5 h-5 w-5 shrink-0 ${wasCancelled || error ? 'text-amber-700' : 'text-teal-700'}`}
              />
            )}
            <div className="min-w-0 flex-1 space-y-2">
              <h1 className="font-display text-lg font-semibold text-slate-900">
                {isPaid
                  ? 'Payment confirmed on server'
                  : wasCancelled
                    ? 'Checkout was cancelled or paused'
                    : 'Verifying payment with server'}
              </h1>
              <p className="text-sm text-slate-600">
                {isPaid
                  ? 'Your prepaid order is confirmed PAID by the server.'
                  : wasCancelled
                    ? 'No order is marked PAID from a return link. You can check the latest status with the server or return to your table menu.'
                    : 'BEGFLOW never trusts return URL parameters as proof of payment. Confirmation is checked directly with the restaurant payment provider on the server.'}
              </p>
              <p className="font-mono text-xs text-slate-500">
                Provider: {effectiveProvider}
                {meta?.providerOrderId ? ` · Ref: ${meta.providerOrderId}` : ''}
              </p>
            </div>
          </div>

          {!meta && (
            <p className="border-t border-slate-100 pt-4 text-xs text-slate-600">
              No active table order reference was found in this browser tab. Please scan your table
              QR code again to view or verify your order.
            </p>
          )}

          {result && (
            <div className="space-y-1 border border-slate-200 bg-slate-50 p-4 text-xs text-slate-700">
              <p className="font-mono font-semibold text-slate-900">
                Order {result.order.orderNumber} · {result.order.status} (Payment:{' '}
                {result.verifiedStatus})
              </p>
              <p>
                {formatMoney(result.order.totalPaise, result.order.currency)} ·{' '}
                {formatDateTimeInTimeZone(result.order.createdAt, result.order.timeZone)}
              </p>
              <p className="text-slate-600">{result.message}</p>
            </div>
          )}

          {error && <p className="text-xs font-medium text-red-700">{error}</p>}

          <div className="flex flex-wrap gap-2 pt-2">
            {meta && effectiveProvider === 'PAYPAL' && !isPaid && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void capturePayPalOrder()}
                className="rounded-md bg-teal-700 px-3.5 py-2 text-xs font-semibold text-white hover:bg-teal-800 disabled:opacity-60"
              >
                {busy ? 'Confirming...' : 'Complete PayPal payment'}
              </button>
            )}
            {meta && !isPaid && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void verifyWithServer()}
                className="inline-flex items-center gap-1.5 rounded-md border border-teal-700 bg-white px-3.5 py-2 text-xs font-semibold text-teal-900 hover:bg-teal-50 disabled:opacity-60"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`} />
                {busy ? 'Checking...' : 'Check payment status'}
              </button>
            )}
            {meta && (
              <button
                type="button"
                onClick={() => onReturnToOrder(meta.slug, meta.token)}
                className="rounded-md border border-slate-300 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                Back to table menu
              </button>
            )}
          </div>
        </section>
      </main>
    </div>
  );
}
