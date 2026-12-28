import { useCallback, useEffect, useState } from 'react';
import { RefreshCw, Search, X } from 'lucide-react';
import { apiRequest, ApiRequestError } from '../../lib/apiClient.ts';
import {
  getAllowedAdminOrderTransitions,
  hasPermission,
  ORDER_STATUSES,
  type OrderStatus,
  type RoleKey,
} from '../../../shared/constants/domain.ts';
import {
  formatDateTimeInTimeZone,
  getEffectiveTimeZone,
} from '../../../shared/datetime.ts';
import { formatMoney, formatTaxRateBps } from '../../../shared/money.ts';
import type {
  DiningTableDto,
  OrderDetailDto,
  OrderSummaryDto,
  PaymentReconcileResultDto,
  PaymentRecordDto,
  RestaurantProfileDto,
} from '../../../shared/types/contracts.ts';

interface OrdersDashboardPanelProps {
  restaurant: RestaurantProfileDto;
  tables: DiningTableDto[];
  role: RoleKey;
}

function statusTone(status: OrderStatus): string {
  switch (status) {
    case 'PAYMENT_PENDING':
      return 'border-amber-300 bg-amber-50 text-amber-900';
    case 'PAID':
    case 'ACCEPTED':
    case 'PREPARING':
      return 'border-teal-300 bg-teal-50 text-teal-900';
    case 'READY':
    case 'SERVED':
    case 'COMPLETED':
      return 'border-emerald-300 bg-emerald-50 text-emerald-900';
    case 'CANCELLED':
    case 'PAYMENT_FAILED':
    case 'PAYMENT_EXPIRED':
      return 'border-red-200 bg-red-50 text-red-800';
    default:
      return 'border-slate-300 bg-slate-100 text-slate-800';
  }
}

export function OrdersDashboardPanel({
  restaurant,
  tables,
  role,
}: OrdersDashboardPanelProps) {
  const [orders, setOrders] = useState<OrderSummaryDto[]>([]);
  const [selectedOrder, setSelectedOrder] = useState<OrderDetailDto | null>(null);
  const [orderPayments, setOrderPayments] = useState<PaymentRecordDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [busyTransition, setBusyTransition] = useState(false);
  const [busyReconcile, setBusyReconcile] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [tableFilter, setTableFilter] = useState<string>('all');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [transitionReason, setTransitionReason] = useState('');

  const canReadPayments = hasPermission(role, 'payments:read');
  const effectiveTz = getEffectiveTimeZone(restaurant.timeZone);

  const loadOrders = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams();
      qs.set('limit', '100');
      if (statusFilter !== 'all') qs.set('status', statusFilter);
      if (tableFilter !== 'all') qs.set('tableId', tableFilter);
      if (search.trim()) qs.set('search', search.trim());
      if (fromDate) qs.set('fromDate', `${fromDate}T00:00:00.000Z`);
      if (toDate) qs.set('toDate', `${toDate}T23:59:59.999Z`);

      const data = await apiRequest<OrderSummaryDto[]>(`/orders?${qs.toString()}`);
      setOrders(data);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Unable to load orders.');
    } finally {
      setLoading(false);
    }
  }, [statusFilter, tableFilter, search, fromDate, toDate]);

  useEffect(() => {
    void loadOrders();
  }, [loadOrders]);

  const openOrderDetail = async (orderId: string) => {
    setDetailLoading(true);
    setError(null);
    setNotice(null);
    setTransitionReason('');
    setOrderPayments([]);
    try {
      const [detail, payments] = await Promise.all([
        apiRequest<OrderDetailDto>(`/orders/${orderId}`),
        canReadPayments
          ? apiRequest<PaymentRecordDto[]>(`/orders/${orderId}/payments`).catch(() => [])
          : Promise.resolve([]),
      ]);
      setSelectedOrder(detail);
      setOrderPayments(payments);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Unable to load order details.');
    } finally {
      setDetailLoading(false);
    }
  };

  const handleReconcilePayment = async () => {
    if (!selectedOrder || busyReconcile || !canReadPayments) return;
    setBusyReconcile(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<PaymentReconcileResultDto>(
        `/orders/${selectedOrder.id}/payments/reconcile`,
        {
          method: 'POST',
          body: {},
        },
      );
      setSelectedOrder(res.order);
      const updatedPayments = await apiRequest<PaymentRecordDto[]>(
        `/orders/${selectedOrder.id}/payments`,
      ).catch(() => orderPayments);
      setOrderPayments(updatedPayments);
      setNotice(res.message);
      await loadOrders();
    } catch (err) {
      setError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to reconcile payment status with the gateway.',
      );
    } finally {
      setBusyReconcile(false);
    }
  };

  const handleTransition = async (nextStatus: OrderStatus) => {
    if (!selectedOrder || busyTransition) return;
    setBusyTransition(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await apiRequest<OrderDetailDto>(
        `/orders/${selectedOrder.id}/status`,
        {
          method: 'PATCH',
          body: {
            nextStatus,
            ...(transitionReason.trim() ? { reason: transitionReason.trim() } : {}),
          },
        },
      );
      setSelectedOrder(updated);
      setTransitionReason('');
      setNotice(`Order ${updated.orderNumber} updated to ${updated.status}.`);
      await loadOrders();
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Unable to update order status.');
    } finally {
      setBusyTransition(false);
    }
  };

  const allowedTransitions = selectedOrder
    ? getAllowedAdminOrderTransitions(selectedOrder.status, role)
    : [];

  return (
    <div className="space-y-6">
      <section className="space-y-4 border border-slate-200 bg-white p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-slate-900">Orders</h2>
            <p className="text-xs text-slate-500">
              All timestamps shown in <span className="font-mono">{effectiveTz}</span> · Amounts in{' '}
              <span className="font-mono">{restaurant.currencyCode ?? 'Unset'}</span> · Prepaid
              orders are never marked paid manually.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void loadOrders()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-60"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>

        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <label className="relative flex items-center text-xs">
            <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-slate-400" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search order number"
              className="w-full rounded border border-slate-300 py-2 pl-8 pr-3 text-xs focus:border-teal-700 focus:outline-none"
            />
          </label>
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            aria-label="Filter by order status"
            className="rounded border border-slate-300 bg-white px-3 py-2 text-xs text-slate-700 focus:border-teal-700 focus:outline-none"
          >
            <option value="all">All statuses</option>
            {ORDER_STATUSES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
          <select
            value={tableFilter}
            onChange={(e) => setTableFilter(e.target.value)}
            aria-label="Filter by dining table"
            className="rounded border border-slate-300 bg-white px-3 py-2 text-xs text-slate-700 focus:border-teal-700 focus:outline-none"
          >
            <option value="all">All tables</option>
            {tables.map((t) => (
              <option key={t.id} value={t.id}>
                {t.tableCode} — {t.displayName}
              </option>
            ))}
          </select>
          <input
            type="date"
            value={fromDate}
            onChange={(e) => setFromDate(e.target.value)}
            aria-label="From date"
            className="rounded border border-slate-300 px-3 py-2 text-xs text-slate-700 focus:border-teal-700 focus:outline-none"
          />
          <input
            type="date"
            value={toDate}
            onChange={(e) => setToDate(e.target.value)}
            aria-label="To date"
            className="rounded border border-slate-300 px-3 py-2 text-xs text-slate-700 focus:border-teal-700 focus:outline-none"
          />
        </div>

        {error && <p className="text-xs font-medium text-red-700">{error}</p>}
        {notice && <p className="text-xs font-medium text-teal-800">{notice}</p>}
      </section>

      <div className="grid gap-6 lg:grid-cols-12">
        <section className="overflow-x-auto border border-slate-200 bg-white lg:col-span-7">
          {loading ? (
            <div className="p-6 text-xs text-slate-500">Loading orders...</div>
          ) : orders.length === 0 ? (
            <div className="p-6 text-sm text-slate-500">
              No orders match the current filters yet. Orders placed via verified table QR links
              will appear here.
            </div>
          ) : (
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-slate-500">
                  <th className="px-4 py-3 font-medium">Order</th>
                  <th className="px-4 py-3 font-medium">Table</th>
                  <th className="px-4 py-3 font-medium">Status</th>
                  <th className="px-4 py-3 font-medium">Payment</th>
                  <th className="px-4 py-3 text-right font-medium">Total</th>
                  <th className="px-4 py-3 text-right font-medium">Placed</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {orders.map((ord) => {
                  const isSelected = selectedOrder?.id === ord.id;
                  return (
                    <tr
                      key={ord.id}
                      onClick={() => void openOrderDetail(ord.id)}
                      className={`cursor-pointer transition-colors ${
                        isSelected ? 'bg-teal-50/70' : 'hover:bg-slate-50'
                      }`}
                    >
                      <td className="px-4 py-3">
                        <p className="font-mono font-semibold text-slate-900">{ord.orderNumber}</p>
                        <p className="text-[11px] text-slate-500">
                          {ord.itemCount} item{ord.itemCount === 1 ? '' : 's'}
                        </p>
                      </td>
                      <td className="px-4 py-3 text-slate-700">
                        <span className="font-mono font-medium">{ord.tableCode}</span>
                        <p className="max-w-[120px] truncate text-[11px] text-slate-500">
                          {ord.tableDisplayName}
                        </p>
                      </td>
                      <td className="px-4 py-3">
                        <span
                          className={`inline-block rounded border px-2 py-0.5 font-mono text-[10px] font-semibold whitespace-nowrap ${statusTone(ord.status)}`}
                        >
                          {ord.status}
                        </span>
                      </td>
                      <td className="px-4 py-3 font-mono text-[11px] text-slate-600 whitespace-nowrap">
                        {ord.paymentStatus}
                      </td>
                      <td className="px-4 py-3 text-right font-mono font-semibold tabular-nums text-slate-900 whitespace-nowrap">
                        {formatMoney(ord.totalPaise, ord.currency)}
                      </td>
                      <td className="px-4 py-3 text-right text-[11px] text-slate-500 whitespace-nowrap">
                        {formatDateTimeInTimeZone(ord.createdAt, effectiveTz)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </section>

        <section className="border border-slate-200 bg-white lg:col-span-5">
          {detailLoading ? (
            <div className="p-6 text-xs text-slate-500">Loading order details...</div>
          ) : !selectedOrder ? (
            <div className="p-6 text-xs text-slate-500">
              Select an order from the list to inspect items, tax breakdown, payment status, and
              history.
            </div>
          ) : (
            <div className="divide-y divide-slate-200">
              <div className="flex items-start justify-between gap-3 p-5">
                <div className="space-y-1">
                  <p className="font-mono text-sm font-bold text-slate-900">
                    {selectedOrder.orderNumber}
                  </p>
                  <p className="text-xs text-slate-600">
                    Table {selectedOrder.tableCode} · {selectedOrder.tableDisplayName}
                  </p>
                  <p className="text-[11px] text-slate-500">
                    Placed{' '}
                    {formatDateTimeInTimeZone(
                      selectedOrder.createdAt,
                      selectedOrder.timeZone ?? restaurant.timeZone,
                    )}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setSelectedOrder(null)}
                  aria-label="Close order details"
                  className="rounded p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-900"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div className="space-y-2 p-5 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={`rounded border px-2 py-0.5 font-mono text-[11px] font-semibold ${statusTone(selectedOrder.status)}`}
                  >
                    {selectedOrder.status}
                  </span>
                  <span className="rounded border border-slate-300 bg-slate-50 px-2 py-0.5 font-mono text-[11px] text-slate-700">
                    Payment: {selectedOrder.paymentStatus}
                  </span>
                </div>
                {selectedOrder.status === 'PAYMENT_PENDING' && (
                  <p className="border border-amber-200 bg-amber-50 p-2.5 text-[11px] text-amber-900">
                    Awaiting verified online payment. Staff cannot mark pending orders as PAID
                    manually; status updates strictly through verified webhooks or server-to-server
                    reconciliation.
                  </p>
                )}
                {(selectedOrder.customerName || selectedOrder.customerPhone) && (
                  <p className="text-slate-700">
                    Guest:{' '}
                    <span className="font-medium">
                      {selectedOrder.customerName || 'Guest'}
                    </span>
                    {selectedOrder.customerPhone && (
                      <span className="ml-1.5 font-mono text-slate-600">
                        {selectedOrder.customerPhone}
                      </span>
                    )}
                  </p>
                )}
              </div>

              <div className="space-y-3 p-5">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-700">
                  Items
                </h3>
                <ul className="divide-y divide-slate-100 border border-slate-200 text-xs">
                  {selectedOrder.items.map((item) => (
                    <li key={item.id} className="space-y-1 p-3">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="font-medium text-slate-900">
                            {item.quantity} × {item.itemName}
                            {item.variantLabel ? ` (${item.variantLabel})` : ''}
                          </p>
                          {item.addons.length > 0 && (
                            <p className="text-[11px] text-slate-600">
                              Extras:{' '}
                              {item.addons
                                .map(
                                  (a) =>
                                    `${a.name} (+${formatMoney(a.priceMinor, selectedOrder.currency)})`,
                                )
                                .join(', ')}
                            </p>
                          )}
                          {item.notes && (
                            <p className="italic text-[11px] text-amber-800">
                              Note: {item.notes}
                            </p>
                          )}
                        </div>
                        <p className="shrink-0 font-mono font-semibold tabular-nums text-slate-900">
                          {formatMoney(item.lineTotalMinor, selectedOrder.currency)}
                        </p>
                      </div>
                      <p className="font-mono text-[10px] text-slate-500 tabular-nums">
                        Unit {formatMoney(item.unitPriceMinor, selectedOrder.currency)} · Net{' '}
                        {formatMoney(item.lineNetMinor, selectedOrder.currency)} · Tax{' '}
                        {formatMoney(item.lineTaxMinor, selectedOrder.currency)} (
                        {formatTaxRateBps(item.taxRateBps)})
                      </p>
                    </li>
                  ))}
                </ul>

                <div className="space-y-1 border border-slate-200 bg-slate-50 p-3 text-xs">
                  <div className="flex justify-between text-slate-600">
                    <span>Subtotal (excl. tax)</span>
                    <span className="font-mono tabular-nums">
                      {formatMoney(selectedOrder.subtotalPaise, selectedOrder.currency)}
                    </span>
                  </div>
                  <div className="flex justify-between text-slate-600">
                    <span>
                      {selectedOrder.taxName?.trim() || 'Tax'}
                      {selectedOrder.taxInclusive ? ' (included)' : ''}
                    </span>
                    <span className="font-mono tabular-nums">
                      {formatMoney(
                        selectedOrder.cgstPaise + selectedOrder.sgstPaise,
                        selectedOrder.currency,
                      )}
                    </span>
                  </div>
                  <div className="flex justify-between border-t border-slate-200 pt-1.5 text-sm font-semibold text-slate-900">
                    <span>Total ({selectedOrder.currency})</span>
                    <span className="font-mono tabular-nums">
                      {formatMoney(selectedOrder.totalPaise, selectedOrder.currency)}
                    </span>
                  </div>
                </div>
              </div>

              {allowedTransitions.length > 0 && (
                <div className="space-y-2.5 p-5">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-700">
                    Authorized actions
                  </h3>
                  <input
                    value={transitionReason}
                    onChange={(e) => setTransitionReason(e.target.value)}
                    placeholder="Optional reason for audit log"
                    maxLength={240}
                    className="w-full rounded border border-slate-300 px-3 py-1.5 text-xs focus:border-teal-700 focus:outline-none"
                  />
                  <div className="flex flex-wrap gap-2">
                    {allowedTransitions.map((next) => (
                      <button
                        key={next}
                        type="button"
                        disabled={busyTransition}
                        onClick={() => void handleTransition(next)}
                        className={`rounded-md px-3 py-1.5 text-xs font-semibold disabled:opacity-60 ${
                          next === 'CANCELLED'
                            ? 'border border-red-300 bg-red-50 text-red-800 hover:bg-red-100'
                            : 'bg-teal-700 text-white hover:bg-teal-800'
                        }`}
                      >
                        {next === 'CANCELLED' ? 'Cancel unpaid order' : `Mark ${next}`}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {canReadPayments && (
                <div className="space-y-2.5 p-5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-700">
                      Payment attempts
                    </h3>
                    <button
                      type="button"
                      disabled={busyReconcile}
                      onClick={() => void handleReconcilePayment()}
                      className="rounded border border-teal-700 bg-white px-2.5 py-1 text-[11px] font-semibold text-teal-800 hover:bg-teal-50 disabled:opacity-60"
                    >
                      {busyReconcile ? 'Checking...' : 'Reconcile payment status'}
                    </button>
                  </div>
                  {orderPayments.length === 0 ? (
                    <p className="text-xs text-slate-500">
                      No payment session initiated yet.
                    </p>
                  ) : (
                    <ul className="space-y-2 text-xs">
                      {orderPayments.map((p) => (
                        <li
                          key={p.id}
                          className="space-y-1 border border-slate-200 bg-slate-50 p-3"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono font-semibold text-slate-900">
                              {p.provider} · #{p.attemptNumber} · {p.status}
                            </span>
                            <span className="font-mono tabular-nums text-slate-700">
                              {formatMoney(p.amountMinor, p.currencyCode)}
                            </span>
                          </div>
                          <p className="font-mono text-[10px] break-all text-slate-500">
                            Ref: {p.providerOrderId}
                            {p.providerPaymentId ? ` · Pay ID: ${p.providerPaymentId}` : ''}
                          </p>
                          {(p.paymentMethodSummary || p.failureReason) && (
                            <p className="text-[11px] text-slate-600">
                              {p.paymentMethodSummary ? `Method: ${p.paymentMethodSummary}` : ''}
                              {p.paymentMethodSummary && p.failureReason ? ' · ' : ''}
                              {p.failureReason ? p.failureReason : ''}
                            </p>
                          )}
                          {p.lastVerifiedAt && (
                            <p className="text-[10px] text-slate-400">
                              Last verified:{' '}
                              {formatDateTimeInTimeZone(
                                p.lastVerifiedAt,
                                selectedOrder.timeZone ?? restaurant.timeZone,
                              )}
                            </p>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              <div className="space-y-2 p-5">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-700">
                  Status history
                </h3>
                {selectedOrder.statusHistory.length === 0 ? (
                  <p className="text-xs text-slate-500">No transitions recorded yet.</p>
                ) : (
                  <ol className="space-y-2 text-xs">
                    {selectedOrder.statusHistory.map((h) => (
                      <li key={h.id} className="border-l-2 border-slate-200 pl-3">
                        <p className="font-mono font-medium text-slate-900">
                          {h.fromStatus ? `${h.fromStatus} → ${h.toStatus}` : h.toStatus}
                          <span className="ml-2 font-sans text-[10px] font-normal text-slate-500">
                            {h.actorType}
                          </span>
                        </p>
                        {h.reason && <p className="text-[11px] text-slate-600">{h.reason}</p>}
                        <p className="text-[10px] text-slate-400">
                          {formatDateTimeInTimeZone(
                            h.createdAt,
                            selectedOrder.timeZone ?? restaurant.timeZone,
                          )}
                        </p>
                      </li>
                    ))}
                  </ol>
                )}
              </div>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
