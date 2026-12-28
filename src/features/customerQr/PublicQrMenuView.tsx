import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  CheckCircle2,
  Clock,
  MapPin,
  Minus,
  Phone,
  Plus,
  ShoppingBag,
  Trash2,
  X,
} from 'lucide-react';
import { apiRequest, ApiRequestError } from '../../lib/apiClient.ts';
import { MenuItemImage } from '../../components/MenuItemImage.tsx';
import { PENDING_PAYMENT_RETURN_STORAGE_KEY } from './PaymentReturnView.tsx';
import {
  formatDateTimeInTimeZone,
  formatLocationSummary,
  getEffectiveTimeZone,
} from '../../../shared/datetime.ts';
import { formatMoney, formatTaxRateBps } from '../../../shared/money.ts';
import type {
  CustomerCartQuoteDto,
  PaymentReconcileResultDto,
  PaymentSessionCreatedDto,
  PublicCustomerMenuDto,
  PublicOrderCreatedDto,
} from '../../../shared/types/contracts.ts';

interface PublicQrMenuViewProps {
  slug: string;
  token: string;
  onBackToAdmin: () => void;
}

interface CartEntry {
  key: string;
  menuItemId: string;
  variantId: string | null;
  addonIds: string[];
  quantity: number;
  notes: string;
}

function makeCartKey(menuItemId: string, variantId: string | null, addonIds: string[] = []): string {
  const sorted = [...new Set(addonIds)].sort();
  return `${menuItemId}:${variantId ?? 'base'}:${sorted.join(',')}`;
}

function generateIdempotencyKey(): string {
  const bytes = new Uint8Array(8);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `qr-${Date.now().toString(36)}-${hex}`;
}

function getSafeCheckoutRedirectUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

export function PublicQrMenuView({ slug, token, onBackToAdmin }: PublicQrMenuViewProps) {
  const [menu, setMenu] = useState<PublicCustomerMenuDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [selectedCategoryId, setSelectedCategoryId] = useState<string>('all');
  const [dietFilter, setDietFilter] = useState<'all' | 'veg' | 'nonveg'>('all');

  // Variant & add-on selection per menu item before adding
  const [selectedVariants, setSelectedVariants] = useState<Record<string, string>>({});
  const [selectedAddons, setSelectedAddons] = useState<Record<string, string[]>>({});

  // Cart & server quote state (strictly scoped per restaurant:table:qrVersion)
  const [cart, setCart] = useState<CartEntry[]>([]);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [quote, setQuote] = useState<CustomerCartQuoteDto | null>(null);
  const [quoteLoading, setQuoteLoading] = useState(false);
  const [quoteError, setQuoteError] = useState<string | null>(null);

  // Order submission state
  const [customerName, setCustomerName] = useState('');
  const [customerPhone, setCustomerPhone] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [createdOrder, setCreatedOrder] = useState<PublicOrderCreatedDto | null>(null);
  const [paymentBusy, setPaymentBusy] = useState(false);
  const [paymentSession, setPaymentSession] = useState<PaymentSessionCreatedDto | null>(null);
  const [paymentMessage, setPaymentMessage] = useState<string | null>(null);
  const [paymentError, setPaymentError] = useState<string | null>(null);
  const idempotencyKeyRef = useRef<string>(generateIdempotencyKey());

  const decodedSlug = useMemo(() => {
    try {
      return decodeURIComponent(slug);
    } catch {
      return slug;
    }
  }, [slug]);

  const decodedToken = useMemo(() => {
    try {
      return decodeURIComponent(token);
    } catch {
      return token;
    }
  }, [token]);

  const storageKey = useMemo(() => {
    if (!menu) return null;
    return `begflow_cart:${menu.restaurant.id}:${menu.table.id}:v${menu.table.qrVersion}`;
  }, [menu]);

  const loadMenu = useCallback(async () => {
    setLoading(true);
    setErrorCode(null);
    setErrorMessage(null);
    try {
      const data = await apiRequest<PublicCustomerMenuDto>(
        `/public/qr/${encodeURIComponent(decodedToken)}/menu`,
      );
      if (data.restaurant.slug !== decodedSlug) {
        setMenu(null);
        setCart([]);
        setErrorCode('QR_RESTAURANT_MISMATCH');
        setErrorMessage(
          'This QR link does not match the restaurant in the address bar. Please scan the table QR code again.',
        );
        return;
      }
      setMenu(data);
    } catch (err) {
      setMenu(null);
      setCart([]);
      if (err instanceof ApiRequestError) {
        setErrorCode(err.code);
        setErrorMessage(err.message);
      } else {
        setErrorCode('MENU_UNAVAILABLE');
        setErrorMessage('Unable to load the table menu right now. Please try scanning again.');
      }
    } finally {
      setLoading(false);
    }
  }, [decodedSlug, decodedToken]);

  useEffect(() => {
    void loadMenu();
  }, [loadMenu]);

  // Restore tenant+table scoped cart from sessionStorage (never bleeds across restaurants/tables)
  useEffect(() => {
    if (!storageKey) {
      setCart([]);
      return;
    }
    try {
      const raw = window.sessionStorage.getItem(storageKey);
      if (!raw) {
        setCart([]);
        return;
      }
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        const sanitized = parsed
          .filter(
            (e): e is CartEntry =>
              typeof e === 'object' &&
              e !== null &&
              typeof (e as CartEntry).menuItemId === 'string' &&
              typeof (e as CartEntry).quantity === 'number' &&
              (e as CartEntry).quantity >= 1,
          )
          .map((e) => {
            const addonIds = Array.isArray(e.addonIds)
              ? [...new Set(e.addonIds.filter((id): id is string => typeof id === 'string'))].sort()
              : [];
            return {
              key: makeCartKey(e.menuItemId, e.variantId ?? null, addonIds),
              menuItemId: e.menuItemId,
              variantId: e.variantId ?? null,
              addonIds,
              quantity: Math.min(Math.floor(e.quantity), 100),
              notes: typeof e.notes === 'string' ? e.notes.slice(0, 240) : '',
            };
          });
        setCart(sanitized);
      }
    } catch {
      setCart([]);
    }
  }, [storageKey]);

  // Persist cart strictly under tenant+table+qrVersion key
  useEffect(() => {
    if (!storageKey) return;
    try {
      if (cart.length === 0) {
        window.sessionStorage.removeItem(storageKey);
      } else {
        window.sessionStorage.setItem(storageKey, JSON.stringify(cart));
      }
    } catch {
      // Ignore storage errors in restricted contexts
    }
  }, [storageKey, cart]);

  // Fetch authoritative server-side quote whenever cart changes
  useEffect(() => {
    if (!menu || cart.length === 0) {
      setQuote(null);
      setQuoteError(null);
      return;
    }

    let cancelled = false;
    const timer = window.setTimeout(async () => {
      setQuoteLoading(true);
      setQuoteError(null);
      try {
        const res = await apiRequest<CustomerCartQuoteDto>(
          `/public/qr/${encodeURIComponent(decodedToken)}/cart/quote`,
          {
            method: 'POST',
            body: {
              items: cart.map((entry) => ({
                menuItemId: entry.menuItemId,
                ...(entry.variantId ? { variantId: entry.variantId } : {}),
                ...(entry.addonIds.length > 0 ? { addonIds: entry.addonIds } : {}),
                quantity: entry.quantity,
                ...(menu.restaurant.allowOrderNotes && entry.notes.trim()
                  ? { notes: entry.notes.trim() }
                  : {}),
              })),
            },
            skipAutoRefresh: true,
          },
        );
        if (!cancelled) setQuote(res);
      } catch (err) {
        if (!cancelled) {
          setQuote(null);
          setQuoteError(
            err instanceof ApiRequestError
              ? err.message
              : 'Unable to calculate order total right now.',
          );
        }
      } finally {
        if (!cancelled) setQuoteLoading(false);
      }
    }, 150);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [menu, cart, decodedToken]);

  const itemIndex = useMemo(() => {
    const map = new Map<string, PublicCustomerMenuDto['categories'][number]['items'][number]>();
    if (!menu) return map;
    for (const cat of menu.categories) {
      for (const item of cat.items) {
        map.set(item.id, item);
      }
    }
    return map;
  }, [menu]);

  const visibleCategories = useMemo(() => {
    if (!menu) return [];
    return menu.categories
      .filter((cat) => selectedCategoryId === 'all' || cat.id === selectedCategoryId)
      .map((cat) => ({
        ...cat,
        items: cat.items.filter((item) => {
          if (dietFilter === 'veg') return item.isVeg;
          if (dietFilter === 'nonveg') return !item.isVeg;
          return true;
        }),
      }))
      .filter((cat) => cat.items.length > 0 || (selectedCategoryId === cat.id && dietFilter === 'all'));
  }, [menu, selectedCategoryId, dietFilter]);

  const totalItemCount = useMemo(
    () => cart.reduce((sum, entry) => sum + entry.quantity, 0),
    [cart],
  );

  const canOrder = Boolean(menu?.restaurant.currencyCode);

  const addToCart = (itemId: string, variantId: string | null, addonIds: string[] = []) => {
    if (!canOrder) return;
    setCreatedOrder(null);
    setPaymentSession(null);
    setPaymentMessage(null);
    setPaymentError(null);
    setSubmitError(null);
    idempotencyKeyRef.current = generateIdempotencyKey();
    const sortedAddons = [...new Set(addonIds)].sort();
    const key = makeCartKey(itemId, variantId, sortedAddons);
    setCart((prev) => {
      const existing = prev.find((e) => e.key === key);
      if (existing) {
        return prev.map((e) =>
          e.key === key ? { ...e, quantity: Math.min(e.quantity + 1, 100) } : e,
        );
      }
      return [...prev, { key, menuItemId: itemId, variantId, addonIds: sortedAddons, quantity: 1, notes: '' }];
    });
  };

  const toggleItemAddon = (itemId: string, addonId: string) => {
    setSelectedAddons((prev) => {
      const current = prev[itemId] ?? [];
      const next = current.includes(addonId)
        ? current.filter((id) => id !== addonId)
        : [...current, addonId];
      return { ...prev, [itemId]: next };
    });
  };

  const updateCartQuantity = (key: string, delta: number) => {
    setSubmitError(null);
    idempotencyKeyRef.current = generateIdempotencyKey();
    setCart((prev) =>
      prev
        .map((e) => (e.key === key ? { ...e, quantity: Math.min(e.quantity + delta, 100) } : e))
        .filter((e) => e.quantity > 0),
    );
  };

  const updateCartNotes = (key: string, notes: string) => {
    idempotencyKeyRef.current = generateIdempotencyKey();
    setCart((prev) =>
      prev.map((e) => (e.key === key ? { ...e, notes: notes.slice(0, 240) } : e)),
    );
  };

  const clearCart = () => {
    setCart([]);
    setQuote(null);
    setQuoteError(null);
    setSubmitError(null);
    idempotencyKeyRef.current = generateIdempotencyKey();
  };

  const handlePlaceOrder = async () => {
    if (!menu || cart.length === 0 || submitting) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const created = await apiRequest<PublicOrderCreatedDto>(
        `/public/qr/${encodeURIComponent(decodedToken)}/orders`,
        {
          method: 'POST',
          body: {
            idempotencyKey: idempotencyKeyRef.current,
            ...(customerName.trim() ? { customerName: customerName.trim() } : {}),
            ...(customerPhone.trim() ? { customerPhone: customerPhone.trim() } : {}),
            items: cart.map((entry) => ({
              menuItemId: entry.menuItemId,
              ...(entry.variantId ? { variantId: entry.variantId } : {}),
              ...(entry.addonIds.length > 0 ? { addonIds: entry.addonIds } : {}),
              quantity: entry.quantity,
              ...(menu.restaurant.allowOrderNotes && entry.notes.trim()
                ? { notes: entry.notes.trim() }
                : {}),
            })),
          },
          skipAutoRefresh: true,
        },
      );
      setCreatedOrder(created);
      setPaymentSession(null);
      setPaymentMessage(null);
      setPaymentError(null);
      setCart([]);
      setQuote(null);
      setReviewOpen(false);
      idempotencyKeyRef.current = generateIdempotencyKey();
    } catch (err) {
      setSubmitError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to submit your order. Please check your items and try again.',
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleStartPrepaidPayment = async () => {
    if (!createdOrder || paymentBusy) return;
    setPaymentBusy(true);
    setPaymentError(null);
    setPaymentMessage(null);
    try {
      const session = await apiRequest<PaymentSessionCreatedDto>(
        `/public/qr/${encodeURIComponent(decodedToken)}/orders/${createdOrder.order.id}/payment-session`,
        {
          method: 'POST',
          body: {},
          skipAutoRefresh: true,
        },
      );
      setPaymentSession(session);
      try {
        window.sessionStorage.setItem(
          PENDING_PAYMENT_RETURN_STORAGE_KEY,
          JSON.stringify({
            slug,
            token: decodedToken,
            orderId: createdOrder.order.id,
            provider: session.provider,
            providerOrderId: session.providerOrderId,
          }),
        );
      } catch {
        // Ignore storage access errors in restricted browsers
      }
      setCreatedOrder((prev) =>
        prev
          ? { ...prev, order: { ...prev.order, paymentStatus: session.status } }
          : prev,
      );
      setPaymentMessage(
        session.redirectUrl
          ? `${session.mode} checkout session ready (${session.providerOrderId}). Open secure checkout to approve payment; orders are only marked PAID after verified server-side confirmation.`
          : `${session.mode} checkout session ready (${session.providerOrderId}). Orders are only marked PAID after verified server-side confirmation.`,
      );
    } catch (err) {
      setPaymentError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to start online payment right now. Your order remains unpaid.',
      );
    } finally {
      setPaymentBusy(false);
    }
  };

  const handleCapturePayPalPayment = async () => {
    if (!createdOrder || paymentBusy) return;
    setPaymentBusy(true);
    setPaymentError(null);
    setPaymentMessage(null);
    try {
      const result = await apiRequest<PaymentReconcileResultDto>(
        `/public/qr/${encodeURIComponent(decodedToken)}/orders/${createdOrder.order.id}/capture-payment`,
        {
          method: 'POST',
          body: {},
          skipAutoRefresh: true,
        },
      );
      setCreatedOrder((prev) => (prev ? { ...prev, order: result.order } : prev));
      setPaymentMessage(result.message);
    } catch (err) {
      setPaymentError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to complete PayPal capture right now. Your order remains unpaid.',
      );
    } finally {
      setPaymentBusy(false);
    }
  };

  const handleVerifyPaymentStatus = async () => {
    if (!createdOrder || paymentBusy) return;
    setPaymentBusy(true);
    setPaymentError(null);
    setPaymentMessage(null);
    try {
      const result = await apiRequest<PaymentReconcileResultDto>(
        `/public/qr/${encodeURIComponent(decodedToken)}/orders/${createdOrder.order.id}/verify-payment`,
        {
          method: 'POST',
          body: {},
          skipAutoRefresh: true,
        },
      );
      setCreatedOrder((prev) => (prev ? { ...prev, order: result.order } : prev));
      setPaymentMessage(result.message);
    } catch (err) {
      setPaymentError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to verify payment status with the server right now.',
      );
    } finally {
      setPaymentBusy(false);
    }
  };

  return (
    <div className={`min-h-screen bg-slate-50 text-slate-900 ${cart.length > 0 ? 'pb-24' : ''}`}>
      <header className="sticky top-0 z-10 border-b border-slate-200 bg-white/95 backdrop-blur-sm">
        <div className="mx-auto flex h-14 max-w-3xl items-center justify-between gap-4 px-4 sm:px-6">
          <div className="min-w-0">
            <p className="truncate font-display text-sm font-bold tracking-tight text-slate-900">
              {menu ? menu.restaurant.displayName : 'BEGFLOW 2.0'}
            </p>
            {menu && (
              <p className="truncate font-mono text-[11px] text-teal-800">
                Table {menu.table.tableCode} · {menu.table.displayName}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={onBackToAdmin}
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Console
          </button>
        </div>
      </header>

      <main className="mx-auto max-w-3xl space-y-5 px-4 py-6 sm:px-6">
        {loading ? (
          <div className="space-y-4">
            <div className="h-24 rounded border border-slate-200 bg-white p-5">
              <div className="h-5 w-48 rounded bg-slate-200" />
              <div className="mt-2 h-3.5 w-72 rounded bg-slate-100" />
            </div>
            <div className="h-28 rounded border border-slate-200 bg-white" />
            <div className="h-28 rounded border border-slate-200 bg-white" />
          </div>
        ) : errorMessage || !menu ? (
          <section className="border border-red-200 bg-white p-6">
            <div className="flex items-start gap-3">
              <AlertCircle className="mt-0.5 h-5 w-5 shrink-0 text-red-700" />
              <div className="space-y-2">
                <h1 className="font-display text-lg font-semibold text-slate-900">
                  QR code could not be verified
                </h1>
                <p className="text-sm text-slate-600">{errorMessage}</p>
                {errorCode && (
                  <p className="font-mono text-xs text-slate-500">Reference code: {errorCode}</p>
                )}
                <div className="flex flex-wrap gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => void loadMenu()}
                    className="rounded-md bg-teal-700 px-3.5 py-2 text-xs font-semibold text-white hover:bg-teal-800"
                  >
                    Try again
                  </button>
                  <button
                    type="button"
                    onClick={onBackToAdmin}
                    className="rounded-md border border-slate-300 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
                  >
                    Back to console
                  </button>
                </div>
              </div>
            </div>
          </section>
        ) : (
          <>
            <section className="border border-slate-200 bg-white p-5">
              <p className="font-mono text-xs font-medium text-teal-800">
                Table {menu.table.tableCode} · {menu.table.displayName} · Verified QR v
                {menu.table.qrVersion}
              </p>
              <h1 className="mt-1 font-display text-2xl font-bold tracking-tight text-slate-900">
                {menu.restaurant.displayName}
              </h1>
              {menu.restaurant.dineInTagline && (
                <p className="mt-1 text-sm text-slate-600">{menu.restaurant.dineInTagline}</p>
              )}
              <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-500">
                {formatLocationSummary(menu.restaurant.city, menu.restaurant.countryCode) && (
                  <span className="inline-flex items-center gap-1">
                    <MapPin className="h-3.5 w-3.5" />
                    {formatLocationSummary(menu.restaurant.city, menu.restaurant.countryCode)}
                  </span>
                )}
                {menu.restaurant.contactPhone && (
                  <a
                    href={`tel:${menu.restaurant.contactPhone}`}
                    className="inline-flex items-center gap-1 font-mono hover:text-teal-800"
                  >
                    <Phone className="h-3.5 w-3.5" />
                    {menu.restaurant.contactPhone}
                  </a>
                )}
                {menu.restaurant.showEstimatedPrepTime && (
                  <span className="inline-flex items-center gap-1 tabular-nums">
                    <Clock className="h-3.5 w-3.5" />
                    Avg. prep {menu.restaurant.defaultPrepMinutes} min
                  </span>
                )}
                {menu.restaurant.currencyCode && (
                  <span className="font-mono">{menu.restaurant.currencyCode}</span>
                )}
                <span className="font-mono">{getEffectiveTimeZone(menu.restaurant.timeZone)}</span>
                <span>
                  {menu.restaurant.taxInclusive
                    ? `Prices include ${menu.restaurant.taxName?.trim() || 'tax'}`
                    : `${menu.restaurant.taxName?.trim() || 'Taxes'} calculated at checkout`}
                </span>
                <span>Prepaid only · No COD</span>
              </div>
              {!canOrder && (
                <p className="mt-3 border-t border-amber-200 pt-3 text-xs font-medium text-amber-800">
                  Ordering is temporarily unavailable until this restaurant configures a base currency.
                </p>
              )}
            </section>

            {createdOrder && (
              <section className="border border-teal-300 bg-teal-50 p-5">
                <div className="flex items-start gap-3">
                  <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-teal-700" />
                  <div className="min-w-0 flex-1 space-y-2.5 text-sm">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h2 className="font-display text-base font-semibold text-teal-950">
                        Order created · {createdOrder.order.orderNumber}
                      </h2>
                      <span className="rounded bg-amber-100 px-2 py-0.5 font-mono text-[11px] font-semibold text-amber-900">
                        {createdOrder.order.status}
                      </span>
                    </div>
                    <p className="text-xs text-teal-900">
                      Table {createdOrder.order.tableCode} ·{' '}
                      {formatMoney(createdOrder.order.totalPaise, createdOrder.order.currency)} ·{' '}
                      {formatDateTimeInTimeZone(
                        createdOrder.order.createdAt,
                        createdOrder.order.timeZone,
                      )}
                    </p>
                    <p className="text-xs text-amber-900">
                      Prepaid only (no cash on delivery). Payment status:{' '}
                      <strong className="font-mono">{createdOrder.order.paymentStatus}</strong>. This
                      order is only marked <strong>PAID</strong> after verified server-side gateway
                      confirmation.
                    </p>
                    {paymentSession && (
                      <div className="border border-teal-200 bg-white/80 p-3 text-xs text-slate-700">
                        <p className="font-mono text-[11px] font-semibold text-teal-900">
                          {paymentSession.provider} · {paymentSession.mode} · Attempt #
                          {paymentSession.attemptNumber}
                        </p>
                        <p className="mt-1 font-mono text-[11px] break-all text-slate-600">
                          Ref: {paymentSession.providerOrderId}
                        </p>
                      </div>
                    )}
                    {paymentMessage && (
                      <p className="text-xs font-medium text-teal-900">{paymentMessage}</p>
                    )}
                    {paymentError && (
                      <p className="text-xs font-medium text-red-700">{paymentError}</p>
                    )}
                    <div className="flex flex-wrap gap-2 pt-1">
                      {createdOrder.order.status === 'PAYMENT_PENDING' && (
                        <button
                          type="button"
                          disabled={paymentBusy}
                          onClick={() => void handleStartPrepaidPayment()}
                          className="rounded-md bg-teal-700 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-teal-800 disabled:opacity-60"
                        >
                          {paymentBusy
                            ? 'Processing...'
                            : paymentSession
                              ? 'Resume prepaid payment'
                              : 'Proceed to prepaid payment'}
                        </button>
                      )}
                      {createdOrder.order.status === 'PAYMENT_PENDING' &&
                        getSafeCheckoutRedirectUrl(paymentSession?.redirectUrl) && (
                          <a
                            href={getSafeCheckoutRedirectUrl(paymentSession?.redirectUrl)!}
                            rel="noopener noreferrer"
                            className="inline-flex items-center rounded-md bg-slate-900 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-slate-800"
                          >
                            Open secure checkout
                          </a>
                        )}
                      {createdOrder.order.status === 'PAYMENT_PENDING' &&
                        paymentSession?.provider.toUpperCase() === 'PAYPAL' && (
                          <button
                            type="button"
                            disabled={paymentBusy}
                            onClick={() => void handleCapturePayPalPayment()}
                            className="rounded-md border border-teal-800 bg-teal-100 px-3.5 py-1.5 text-xs font-semibold text-teal-950 hover:bg-teal-200 disabled:opacity-60"
                          >
                            Complete PayPal payment
                          </button>
                        )}
                      <button
                        type="button"
                        disabled={paymentBusy}
                        onClick={() => void handleVerifyPaymentStatus()}
                        className="rounded-md border border-teal-700 bg-white px-3.5 py-1.5 text-xs font-semibold text-teal-900 hover:bg-teal-100/60 disabled:opacity-60"
                      >
                        Check payment status
                      </button>
                    </div>
                  </div>
                </div>
              </section>
            )}

            {menu.categories.length > 0 && (
              <section className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-1 gap-1.5 overflow-x-auto pb-1">
                    <button
                      type="button"
                      onClick={() => setSelectedCategoryId('all')}
                      className={`shrink-0 rounded-md border px-3 py-1.5 text-xs font-medium whitespace-nowrap transition-colors ${
                        selectedCategoryId === 'all'
                          ? 'border-teal-700 bg-teal-700 text-white'
                          : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      All
                    </button>
                    {menu.categories.map((cat) => (
                      <button
                        key={cat.id}
                        type="button"
                        onClick={() => setSelectedCategoryId(cat.id)}
                        className={`shrink-0 rounded-md border px-3 py-1.5 text-xs font-medium whitespace-nowrap transition-colors ${
                          selectedCategoryId === cat.id
                            ? 'border-teal-700 bg-teal-700 text-white'
                            : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
                        }`}
                      >
                        {cat.name}
                      </button>
                    ))}
                  </div>

                  <div className="flex shrink-0 gap-1 rounded-md bg-slate-200/70 p-0.5">
                    {(['all', 'veg', 'nonveg'] as const).map((diet) => (
                      <button
                        key={diet}
                        type="button"
                        onClick={() => setDietFilter(diet)}
                        className={`rounded px-2.5 py-1 text-xs font-medium whitespace-nowrap ${
                          dietFilter === diet
                            ? 'bg-white text-slate-900 shadow-sm'
                            : 'text-slate-600 hover:text-slate-900'
                        }`}
                      >
                        {diet === 'all' ? 'All' : diet === 'veg' ? 'Veg' : 'Non-veg'}
                      </button>
                    ))}
                  </div>
                </div>
              </section>
            )}

            {visibleCategories.length === 0 ? (
              <section className="border border-slate-200 bg-white p-6 text-sm text-slate-600">
                {menu.categories.length === 0
                  ? 'This restaurant has not published any active menu categories yet.'
                  : 'No items match the selected filter.'}
              </section>
            ) : (
              <div className="space-y-5">
                {visibleCategories.map((cat) => (
                  <section key={cat.id} className="border border-slate-200 bg-white">
                    <div className="border-b border-slate-200 px-5 py-3.5">
                      <h2 className="font-display text-base font-semibold text-slate-900">
                        {cat.name}
                      </h2>
                      {cat.description && (
                        <p className="mt-0.5 text-xs text-slate-500">{cat.description}</p>
                      )}
                    </div>
                    {cat.items.length === 0 ? (
                      <p className="px-5 py-4 text-xs text-slate-500">
                        No items listed in this category yet.
                      </p>
                    ) : (
                      <ul className="divide-y divide-slate-100">
                        {cat.items.map((item) => {
                          const availableVariants = item.variants.filter((v) => v.isAvailable);
                          const chosenVariantId =
                            item.variants.length > 0
                              ? selectedVariants[item.id] ?? availableVariants[0]?.id ?? null
                              : null;
                          const chosenVariant = chosenVariantId
                            ? item.variants.find((v) => v.id === chosenVariantId) ?? null
                            : null;
                          const itemAddonIds = (selectedAddons[item.id] ?? []).filter((aid) =>
                            item.addons.some((a) => a.id === aid && a.isAvailable),
                          );
                          const addonsTotalMinor = itemAddonIds.reduce((sum, aid) => {
                            const found = item.addons.find((a) => a.id === aid);
                            return sum + (found ? found.priceMinor : 0);
                          }, 0);
                          const displayUnitMinor =
                            item.pricePaise +
                            (chosenVariant ? chosenVariant.priceDeltaMinor : 0) +
                            addonsTotalMinor;
                          const cartKey = makeCartKey(item.id, chosenVariantId, itemAddonIds);
                          const inCart = cart.find((e) => e.key === cartKey);

                          return (
                            <li key={item.id} className="flex items-start gap-4 px-5 py-4">
                              <MenuItemImage
                                src={item.imageUrl}
                                alt={item.name}
                                className="h-16 w-16"
                                iconClassName="h-5 w-5"
                              />
                              <div className="min-w-0 flex-1">
                                <div className="flex items-start justify-between gap-3">
                                  <p className="font-medium text-slate-900">{item.name}</p>
                                  <p className="shrink-0 font-mono text-sm font-semibold tabular-nums text-slate-900">
                                    {formatMoney(displayUnitMinor, menu.restaurant.currencyCode)}
                                  </p>
                                </div>
                                {item.description && (
                                  <p className="mt-1 text-xs leading-relaxed text-slate-500">
                                    {item.description}
                                  </p>
                                )}

                                {item.variants.length > 0 && (
                                  <div className="mt-2 flex flex-wrap gap-1.5">
                                    {item.variants.map((variant) => {
                                      const isSelected = chosenVariantId === variant.id;
                                      return (
                                        <button
                                          key={variant.id}
                                          type="button"
                                          disabled={!variant.isAvailable}
                                          onClick={() =>
                                            setSelectedVariants((prev) => ({
                                              ...prev,
                                              [item.id]: variant.id,
                                            }))
                                          }
                                          className={`rounded border px-2 py-0.5 text-[11px] font-medium transition-colors disabled:opacity-40 ${
                                            isSelected
                                              ? 'border-teal-700 bg-teal-50 text-teal-900'
                                              : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
                                          }`}
                                        >
                                          {variant.optionGroup ? `${variant.optionGroup}: ` : ''}
                                          {variant.label}
                                          {variant.priceDeltaMinor !== 0
                                            ? ` (${variant.priceDeltaMinor > 0 ? '+' : '-'}${formatMoney(
                                                Math.abs(variant.priceDeltaMinor),
                                                menu.restaurant.currencyCode,
                                              )})`
                                            : ''}
                                        </button>
                                      );
                                    })}
                                  </div>
                                )}

                                {item.addons.length > 0 && (
                                  <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1">
                                    {item.addons.map((addon) => {
                                      const checked = itemAddonIds.includes(addon.id);
                                      return (
                                        <label
                                          key={addon.id}
                                          className={`inline-flex items-center gap-1.5 text-[11px] ${
                                            addon.isAvailable
                                              ? 'cursor-pointer text-slate-700'
                                              : 'cursor-not-allowed text-slate-400 line-through'
                                          }`}
                                        >
                                          <input
                                            type="checkbox"
                                            checked={checked}
                                            disabled={!addon.isAvailable}
                                            onChange={() => toggleItemAddon(item.id, addon.id)}
                                            className="h-3.5 w-3.5 rounded border-slate-300 text-teal-700"
                                          />
                                          <span>{addon.name}</span>
                                          {addon.priceMinor > 0 && (
                                            <span className="font-mono text-slate-500">
                                              +{formatMoney(addon.priceMinor, menu.restaurant.currencyCode)}
                                            </span>
                                          )}
                                        </label>
                                      );
                                    })}
                                  </div>
                                )}

                                <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
                                  <p className="text-xs text-slate-600">
                                    <span
                                      className={
                                        item.isVeg
                                          ? 'font-medium text-emerald-700'
                                          : 'font-medium text-rose-700'
                                      }
                                    >
                                      {item.isVeg ? 'Veg' : 'Non-veg'}
                                    </span>
                                    {item.taxRateBps > 0 && (
                                      <>
                                        {' · '}
                                        <span className="tabular-nums">
                                          {formatTaxRateBps(item.taxRateBps)}{' '}
                                          {menu.restaurant.taxName?.trim() || 'Tax'}
                                          {menu.restaurant.taxInclusive ? ' incl.' : ''}
                                        </span>
                                      </>
                                    )}
                                    {' · '}
                                    <span
                                      className={
                                        item.isAvailable
                                          ? 'font-medium text-teal-800'
                                          : 'font-medium text-amber-800'
                                      }
                                    >
                                      {item.isAvailable ? 'Available' : 'Sold out'}
                                    </span>
                                  </p>

                                  {canOrder &&
                                    item.isAvailable &&
                                    (item.variants.length === 0 || chosenVariantId !== null) && (
                                      inCart ? (
                                        <div className="inline-flex items-center gap-1 rounded-md border border-teal-700 bg-teal-50 p-0.5">
                                          <button
                                            type="button"
                                            aria-label={`Decrease quantity of ${item.name}`}
                                            onClick={() => updateCartQuantity(cartKey, -1)}
                                            className="inline-flex h-6 w-6 items-center justify-center rounded text-teal-800 hover:bg-teal-100"
                                          >
                                            <Minus className="h-3.5 w-3.5" />
                                          </button>
                                          <span className="min-w-[1.5rem] text-center font-mono text-xs font-semibold tabular-nums text-teal-950">
                                            {inCart.quantity}
                                          </span>
                                          <button
                                            type="button"
                                            aria-label={`Increase quantity of ${item.name}`}
                                            onClick={() => updateCartQuantity(cartKey, 1)}
                                            className="inline-flex h-6 w-6 items-center justify-center rounded text-teal-800 hover:bg-teal-100"
                                          >
                                            <Plus className="h-3.5 w-3.5" />
                                          </button>
                                        </div>
                                      ) : (
                                        <button
                                          type="button"
                                          onClick={() =>
                                            addToCart(item.id, chosenVariantId, itemAddonIds)
                                          }
                                          className="inline-flex items-center gap-1 rounded-md border border-teal-700 bg-white px-2.5 py-1 text-xs font-semibold text-teal-800 hover:bg-teal-50"
                                        >
                                          <Plus className="h-3.5 w-3.5" />
                                          Add
                                        </button>
                                      )
                                    )}
                                </div>
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </section>
                ))}
              </div>
            )}
          </>
        )}
      </main>

      {menu && cart.length > 0 && !reviewOpen && (
        <div className="fixed inset-x-0 bottom-0 z-20 border-t border-slate-200 bg-white/95 p-3 backdrop-blur-sm">
          <div className="mx-auto flex max-w-3xl items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="font-mono text-xs font-semibold tabular-nums text-slate-900">
                {totalItemCount} item{totalItemCount === 1 ? '' : 's'}
                {quote ? ` · ${formatMoney(quote.totalMinor, quote.currencyCode)}` : ''}
              </p>
              <p className="truncate text-[11px] text-slate-500">
                {quoteLoading
                  ? 'Verifying prices with server...'
                  : quoteError
                    ? quoteError
                    : `Locked to Table ${menu.table.tableCode} · Prepaid only`}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setReviewOpen(true)}
              className="inline-flex shrink-0 items-center gap-2 rounded-md bg-teal-700 px-4 py-2 text-xs font-semibold text-white hover:bg-teal-800"
            >
              <ShoppingBag className="h-4 w-4" />
              Review order
            </button>
          </div>
        </div>
      )}

      {menu && reviewOpen && (
        <div className="fixed inset-0 z-30 flex items-end justify-center bg-slate-900/40 p-0 sm:items-center sm:p-4">
          <div className="flex max-h-[90vh] w-full max-w-xl flex-col border border-slate-200 bg-white shadow-xl">
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
              <div>
                <h2 className="font-display text-base font-semibold text-slate-900">
                  Review your order
                </h2>
                <p className="font-mono text-[11px] text-teal-800">
                  {menu.restaurant.displayName} · Table {menu.table.tableCode} (locked from QR)
                </p>
              </div>
              <button
                type="button"
                aria-label="Close order review"
                onClick={() => setReviewOpen(false)}
                className="rounded p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-900"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
              <div className="divide-y divide-slate-100 border border-slate-200">
                {cart.map((entry) => {
                  const menuItem = itemIndex.get(entry.menuItemId);
                  const quoteLine = quote?.lines.find((l) => {
                    const lineAddons = l.addons.map((a) => a.addonId).sort().join(',');
                    const entryAddons = [...entry.addonIds].sort().join(',');
                    return (
                      l.menuItemId === entry.menuItemId &&
                      (l.variantId ?? null) === entry.variantId &&
                      lineAddons === entryAddons
                    );
                  });
                  const variant = entry.variantId
                    ? menuItem?.variants.find((v) => v.id === entry.variantId)
                    : null;
                  const entryAddons = entry.addonIds
                    .map((aid) => menuItem?.addons.find((a) => a.id === aid))
                    .filter((a): a is NonNullable<typeof a> => Boolean(a));

                  return (
                    <div key={entry.key} className="space-y-2 p-3.5 text-xs">
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <p className="font-medium text-slate-900">
                            {menuItem?.name ?? 'Menu item'}
                            {variant ? ` · ${variant.label}` : ''}
                          </p>
                          {entryAddons.length > 0 && (
                            <p className="text-[11px] text-slate-600">
                              Extras: {entryAddons.map((a) => a.name).join(', ')}
                            </p>
                          )}
                          {quoteLine && (
                            <p className="font-mono text-[11px] text-slate-500 tabular-nums">
                              {formatMoney(quoteLine.unitPriceMinor, quote?.currencyCode)} ×{' '}
                              {entry.quantity} ={' '}
                              {formatMoney(quoteLine.lineTotalMinor, quote?.currencyCode)}
                            </p>
                          )}
                        </div>
                        <div className="inline-flex shrink-0 items-center gap-1 rounded border border-slate-300 p-0.5">
                          <button
                            type="button"
                            aria-label="Decrease quantity"
                            onClick={() => updateCartQuantity(entry.key, -1)}
                            className="inline-flex h-6 w-6 items-center justify-center rounded hover:bg-slate-100"
                          >
                            <Minus className="h-3 w-3" />
                          </button>
                          <span className="min-w-[1.5rem] text-center font-mono font-semibold tabular-nums">
                            {entry.quantity}
                          </span>
                          <button
                            type="button"
                            aria-label="Increase quantity"
                            onClick={() => updateCartQuantity(entry.key, 1)}
                            className="inline-flex h-6 w-6 items-center justify-center rounded hover:bg-slate-100"
                          >
                            <Plus className="h-3 w-3" />
                          </button>
                        </div>
                      </div>
                      {menu.restaurant.allowOrderNotes && (
                        <input
                          value={entry.notes}
                          maxLength={240}
                          onChange={(e) => updateCartNotes(entry.key, e.target.value)}
                          placeholder="Optional kitchen note (e.g. allergy, spice level)"
                          className="w-full rounded border border-slate-200 px-2.5 py-1.5 text-xs text-slate-800 focus:border-teal-700 focus:outline-none"
                        />
                      )}
                    </div>
                  );
                })}
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <label className="space-y-1 text-xs font-medium text-slate-700">
                  <span>Guest name (optional)</span>
                  <input
                    value={customerName}
                    maxLength={120}
                    onChange={(e) => setCustomerName(e.target.value)}
                    placeholder="Your name"
                    className="w-full rounded border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-teal-700 focus:outline-none"
                  />
                </label>
                <label className="space-y-1 text-xs font-medium text-slate-700">
                  <span>Phone in E.164 (optional)</span>
                  <input
                    type="tel"
                    value={customerPhone}
                    onChange={(e) => setCustomerPhone(e.target.value)}
                    placeholder="+1 415 555 0199"
                    className="w-full rounded border border-slate-300 px-3 py-2 font-mono text-sm text-slate-900 focus:border-teal-700 focus:outline-none"
                  />
                </label>
              </div>

              <div className="space-y-1.5 border border-slate-200 bg-slate-50 p-4 text-xs">
                {quoteLoading ? (
                  <p className="text-slate-500">Verifying server-side totals...</p>
                ) : quoteError ? (
                  <p className="font-medium text-red-700">{quoteError}</p>
                ) : quote ? (
                  <>
                    <div className="flex justify-between text-slate-600">
                      <span>Subtotal (excl. tax)</span>
                      <span className="font-mono tabular-nums">
                        {formatMoney(quote.netSubtotalMinor, quote.currencyCode)}
                      </span>
                    </div>
                    <div className="flex justify-between text-slate-600">
                      <span>
                        {quote.taxName?.trim() || 'Tax'}
                        {quote.taxInclusive ? ' (included)' : ''}
                      </span>
                      <span className="font-mono tabular-nums">
                        {formatMoney(quote.totalTaxMinor, quote.currencyCode)}
                      </span>
                    </div>
                    <div className="flex justify-between border-t border-slate-200 pt-2 text-sm font-semibold text-slate-900">
                      <span>Total ({quote.currencyCode})</span>
                      <span className="font-mono tabular-nums">
                        {formatMoney(quote.totalMinor, quote.currencyCode)}
                      </span>
                    </div>
                    {quote.showEstimatedPrepTime && quote.estimatedReadyTime && (
                      <p className="pt-1 text-[11px] text-slate-500">
                        Est. ready around{' '}
                        <span className="font-mono">{quote.estimatedReadyTime}</span> (~
                        {quote.defaultPrepMinutes} min)
                      </p>
                    )}
                  </>
                ) : null}
              </div>

              <p className="text-[11px] text-slate-500">
                All prices and taxes are verified on the server. Prepaid orders only (no COD). Final
                payment status is confirmed server-side via the restaurant&apos;s configured payment
                provider.
              </p>

              {submitError && <p className="text-xs font-medium text-red-700">{submitError}</p>}
            </div>

            <div className="flex items-center justify-between gap-3 border-t border-slate-200 px-5 py-3.5">
              <button
                type="button"
                onClick={clearCart}
                disabled={submitting}
                className="inline-flex items-center gap-1 rounded-md border border-slate-300 px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
              >
                <Trash2 className="h-3.5 w-3.5" />
                Clear
              </button>
              <button
                type="button"
                disabled={submitting || quoteLoading || Boolean(quoteError) || !quote}
                onClick={() => void handlePlaceOrder()}
                className="rounded-md bg-teal-700 px-4 py-2 text-xs font-semibold text-white hover:bg-teal-800 disabled:opacity-50"
              >
                {submitting
                  ? 'Creating order...'
                  : quote
                    ? `Place prepaid order · ${formatMoney(quote.totalMinor, quote.currencyCode)}`
                    : 'Place prepaid order'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
