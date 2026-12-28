import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Clock, RefreshCw, X } from 'lucide-react';
import { apiRequest, ApiRequestError } from '../../lib/apiClient.ts';
import { hasPermission, type RoleKey } from '../../../shared/constants/domain.ts';
import {
  formatDateTimeInTimeZone,
  getEffectiveTimeZone,
} from '../../../shared/datetime.ts';
import type {
  KdsBoardResponseDto,
  KdsTicketAction,
  KdsTicketDto,
  KdsTicketStage,
  RestaurantProfileDto,
} from '../../../shared/types/contracts.ts';

interface KitchenDisplayPanelProps {
  restaurant: RestaurantProfileDto;
  role: RoleKey;
}

const AUTO_REFRESH_MS = 8_000;

function formatElapsed(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

function stageBadgeClasses(stage: KdsTicketStage, isDelayed: boolean): string {
  if (isDelayed && stage !== 'READY') {
    return 'bg-red-700 text-white';
  }
  switch (stage) {
    case 'NEW':
      return 'bg-amber-600 text-white';
    case 'ACCEPTED':
      return 'bg-slate-800 text-white';
    case 'PREPARING':
      return 'bg-teal-700 text-white';
    case 'READY':
      return 'bg-emerald-700 text-white';
  }
}

function stageLabel(stage: KdsTicketStage): string {
  switch (stage) {
    case 'NEW':
      return 'NEW';
    case 'ACCEPTED':
      return 'ACCEPTED';
    case 'PREPARING':
      return 'PREPARING';
    case 'READY':
      return 'READY';
  }
}

function cardBorderClasses(stage: KdsTicketStage, isDelayed: boolean): string {
  if (isDelayed && stage !== 'READY') {
    return 'border-2 border-red-600 bg-white';
  }
  switch (stage) {
    case 'NEW':
      return 'border-2 border-amber-500 bg-white';
    case 'ACCEPTED':
      return 'border-2 border-slate-400 bg-white';
    case 'PREPARING':
      return 'border-2 border-teal-600 bg-white';
    case 'READY':
      return 'border-2 border-emerald-600 bg-emerald-50/40';
  }
}

function primaryActionForStage(
  stage: KdsTicketStage,
): { action: KdsTicketAction; label: string; buttonClass: string } | null {
  switch (stage) {
    case 'NEW':
      return {
        action: 'ACCEPT',
        label: 'Accept order',
        buttonClass: 'bg-amber-600 hover:bg-amber-700 text-white',
      };
    case 'ACCEPTED':
      return {
        action: 'START_PREPARING',
        label: 'Start preparing',
        buttonClass: 'bg-teal-700 hover:bg-teal-800 text-white',
      };
    case 'PREPARING':
      return {
        action: 'MARK_READY',
        label: 'Mark READY',
        buttonClass: 'bg-emerald-700 hover:bg-emerald-800 text-white',
      };
    case 'READY':
      return null;
  }
}

type StageFilter = 'ALL' | KdsTicketStage;

export function KitchenDisplayPanel({ restaurant, role }: KitchenDisplayPanelProps) {
  const [board, setBoard] = useState<KdsBoardResponseDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [busyOrderId, setBusyOrderId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [stageFilter, setStageFilter] = useState<StageFilter>('ALL');
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [selectedTicket, setSelectedTicket] = useState<KdsTicketDto | null>(null);
  const [clientOffsetSeconds, setClientOffsetSeconds] = useState(0);
  const fetchedAtMsRef = useRef<number>(Date.now());

  const canUpdateKitchen = hasPermission(role, 'kitchen:update');
  const effectiveTimeZone = getEffectiveTimeZone(
    board?.restaurant.timeZone ?? restaurant.timeZone,
  );

  const loadBoard = useCallback(async (background = false) => {
    if (background) {
      setRefreshing(true);
    } else {
      setLoading(true);
    }
    try {
      const data = await apiRequest<KdsBoardResponseDto>('/kds/tickets?stage=ALL&includeReady=true&limit=100');
      setBoard(data);
      fetchedAtMsRef.current = Date.now();
      setClientOffsetSeconds(0);
      setError(null);
      setSelectedTicket((prev) =>
        prev ? data.tickets.find((t) => t.orderId === prev.orderId) ?? null : null,
      );
    } catch (err) {
      setError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to load kitchen tickets right now.',
      );
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadBoard(false);
  }, [loadBoard]);

  // Lightweight 1-second local elapsed timer (zero extra network calls).
  useEffect(() => {
    const timer = window.setInterval(() => {
      setClientOffsetSeconds(Math.max(0, Math.floor((Date.now() - fetchedAtMsRef.current) / 1000)));
    }, 1000);
    return () => window.clearInterval(timer);
  }, []);

  // Visibility-aware automatic polling so kitchen screens stay current safely behind proxies.
  useEffect(() => {
    if (!autoRefresh) return;
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void loadBoard(true);
      }
    }, AUTO_REFRESH_MS);
    return () => window.clearInterval(interval);
  }, [autoRefresh, loadBoard]);

  const handleAction = async (ticket: KdsTicketDto, action: KdsTicketAction) => {
    if (!canUpdateKitchen || busyOrderId) return;
    setBusyOrderId(ticket.orderId);
    setError(null);
    setNotice(null);
    try {
      const updated = await apiRequest<KdsTicketDto>(
        `/kds/tickets/${ticket.orderId}/action`,
        {
          method: 'POST',
          body: {
            action,
            expectedVersion: ticket.version,
          },
        },
      );
      setNotice(`Order ${updated.orderNumber} updated to ${stageLabel(updated.stage)}.`);
      await loadBoard(true);
    } catch (err) {
      setError(
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to update kitchen ticket status.',
      );
      // Reload board so stale/concurrent conflicts immediately show latest authoritative state.
      await loadBoard(true);
    } finally {
      setBusyOrderId(null);
    }
  };

  const decoratedTickets = useMemo(() => {
    if (!board) return [];
    return board.tickets.map((t) => {
      const liveElapsed =
        t.stage === 'READY' ? t.elapsedSeconds : t.elapsedSeconds + clientOffsetSeconds;
      const liveDelayed =
        t.stage !== 'READY' && liveElapsed >= t.defaultPrepMinutes * 60;
      return { ...t, liveElapsed, liveDelayed };
    });
  }, [board, clientOffsetSeconds]);

  const visibleTickets = useMemo(() => {
    if (stageFilter === 'ALL') return decoratedTickets;
    return decoratedTickets.filter((t) => t.stage === stageFilter);
  }, [decoratedTickets, stageFilter]);

  const delayedLiveCount = useMemo(
    () => decoratedTickets.filter((t) => t.liveDelayed).length,
    [decoratedTickets],
  );

  return (
    <section className="space-y-5">
      {/* Header & Controls */}
      <div className="flex flex-wrap items-center justify-between gap-4 border border-slate-300 bg-white px-5 py-4">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900">
            Kitchen Display System
          </h1>
          <p className="mt-0.5 text-sm text-slate-600">
            {restaurant.displayName} · Paid orders only · Time zone:{' '}
            <span className="font-mono font-semibold text-slate-900">{effectiveTimeZone}</span>
            {board ? ` · Target prep ${board.restaurant.defaultPrepMinutes} min` : ''}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {!canUpdateKitchen && (
            <span className="rounded border border-slate-300 bg-slate-100 px-2.5 py-1.5 text-xs font-semibold text-slate-700">
              View-only ({role})
            </span>
          )}
          <label className="inline-flex cursor-pointer items-center gap-2 rounded-md border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-800">
            <input
              type="checkbox"
              checked={autoRefresh}
              onChange={(e) => setAutoRefresh(e.target.checked)}
              className="h-4 w-4 accent-teal-700"
            />
            Auto-refresh (8s)
          </label>
          <button
            type="button"
            onClick={() => void loadBoard(true)}
            disabled={refreshing}
            className="inline-flex items-center gap-1.5 rounded-md bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
      </div>

      {/* High-contrast summary strip */}
      {board && (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
          <div className="border-2 border-amber-400 bg-amber-50 p-3.5">
            <p className="text-xs font-semibold uppercase tracking-wide text-amber-900">New (Paid)</p>
            <p className="mt-1 font-mono text-3xl font-bold tabular-nums text-amber-950">
              {board.summary.newCount}
            </p>
          </div>
          <div className="border-2 border-slate-400 bg-white p-3.5">
            <p className="text-xs font-semibold uppercase tracking-wide text-slate-700">Accepted</p>
            <p className="mt-1 font-mono text-3xl font-bold tabular-nums text-slate-900">
              {board.summary.acceptedCount}
            </p>
          </div>
          <div className="border-2 border-teal-600 bg-teal-50 p-3.5">
            <p className="text-xs font-semibold uppercase tracking-wide text-teal-900">Preparing</p>
            <p className="mt-1 font-mono text-3xl font-bold tabular-nums text-teal-950">
              {board.summary.preparingCount}
            </p>
          </div>
          <div className="border-2 border-emerald-600 bg-emerald-50 p-3.5">
            <p className="text-xs font-semibold uppercase tracking-wide text-emerald-900">Ready</p>
            <p className="mt-1 font-mono text-3xl font-bold tabular-nums text-emerald-950">
              {board.summary.readyCount}
            </p>
          </div>
          <div
            className={`col-span-2 border-2 p-3.5 sm:col-span-1 ${
              delayedLiveCount > 0 ? 'border-red-600 bg-red-50' : 'border-slate-300 bg-white'
            }`}
          >
            <p
              className={`text-xs font-semibold uppercase tracking-wide ${
                delayedLiveCount > 0 ? 'text-red-900' : 'text-slate-600'
              }`}
            >
              Delayed
            </p>
            <p
              className={`mt-1 font-mono text-3xl font-bold tabular-nums ${
                delayedLiveCount > 0 ? 'text-red-950' : 'text-slate-900'
              }`}
            >
              {delayedLiveCount}
            </p>
          </div>
        </div>
      )}

      {/* Stage Filter */}
      <div className="flex flex-wrap gap-2">
        {(
          [
            ['ALL', 'All Active & Ready'],
            ['NEW', 'New / Unaccepted'],
            ['ACCEPTED', 'Accepted'],
            ['PREPARING', 'Preparing'],
            ['READY', 'Ready'],
          ] as Array<[StageFilter, string]>
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => setStageFilter(key)}
            className={`rounded-md border px-3.5 py-2 text-xs font-semibold transition-colors ${
              stageFilter === key
                ? 'border-slate-900 bg-slate-900 text-white'
                : 'border-slate-300 bg-white text-slate-800 hover:bg-slate-100'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {error && (
        <div className="flex items-center justify-between gap-3 border-2 border-red-600 bg-red-50 px-4 py-3 text-sm font-medium text-red-900">
          <span>{error}</span>
          <button
            type="button"
            onClick={() => setError(null)}
            className="text-xs font-bold underline"
          >
            Dismiss
          </button>
        </div>
      )}

      {notice && (
        <div className="flex items-center justify-between gap-3 border-2 border-emerald-600 bg-emerald-50 px-4 py-3 text-sm font-medium text-emerald-950">
          <span>{notice}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="text-xs font-bold underline"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Ticket Grid */}
      {loading ? (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {[1, 2, 3].map((k) => (
            <div key={k} className="h-56 border border-slate-200 bg-white" />
          ))}
        </div>
      ) : visibleTickets.length === 0 ? (
        <div className="border-2 border-dashed border-slate-300 bg-white p-12 text-center">
          <p className="font-display text-lg font-semibold text-slate-900">
            No paid kitchen tickets in this queue
          </p>
          <p className="mt-1 text-sm text-slate-600">
            Only server-verified PAID orders appear here. Pending, failed, or expired orders never
            enter normal kitchen preparation.
          </p>
        </div>
      ) : (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {visibleTickets.map((ticket) => {
            const actionSpec = primaryActionForStage(ticket.stage);
            const isBusy = busyOrderId === ticket.orderId;
            return (
              <article
                key={ticket.id}
                className={`flex flex-col justify-between p-4 shadow-sm ${cardBorderClasses(
                  ticket.stage,
                  ticket.liveDelayed,
                )}`}
              >
                <div className="space-y-3">
                  {/* Top Header: Order, Table, Stage, Timer */}
                  <div className="flex items-start justify-between gap-2 border-b border-slate-200 pb-3">
                    <div className="min-w-0">
                      <p className="font-mono text-xl font-extrabold tracking-tight text-slate-950">
                        #{ticket.orderNumber}
                      </p>
                      <p className="mt-0.5 text-sm font-bold text-slate-800">
                        Table {ticket.tableCode} · {ticket.tableDisplayName}
                      </p>
                      <p className="font-mono text-xs text-slate-500">
                        {ticket.kotNumber} · {formatDateTimeInTimeZone(ticket.createdAt, effectiveTimeZone)}
                      </p>
                    </div>
                    <div className="flex shrink-0 flex-col items-end gap-1.5">
                      <span
                        className={`rounded px-2.5 py-1 font-mono text-xs font-extrabold tracking-wide ${stageBadgeClasses(
                          ticket.stage,
                          ticket.liveDelayed,
                        )}`}
                      >
                        {stageLabel(ticket.stage)}
                      </span>
                      <span
                        className={`inline-flex items-center gap-1 font-mono text-sm font-bold tabular-nums ${
                          ticket.liveDelayed ? 'text-red-700' : 'text-slate-900'
                        }`}
                      >
                        {ticket.liveDelayed ? (
                          <AlertTriangle className="h-4 w-4 shrink-0" />
                        ) : (
                          <Clock className="h-4 w-4 shrink-0 text-slate-500" />
                        )}
                        {formatElapsed(ticket.liveElapsed)}
                      </span>
                      {ticket.liveDelayed && (
                        <span className="font-mono text-[11px] font-extrabold uppercase tracking-wider text-red-700">
                          DELAYED
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Items List — Large & Distance-Readable */}
                  <ul className="space-y-2.5">
                    {ticket.items.map((item) => (
                      <li key={item.id} className="border-b border-slate-100 pb-2 last:border-b-0 last:pb-0">
                        <div className="flex items-start gap-2.5">
                          <span className="inline-flex min-w-[2.25rem] items-center justify-center rounded bg-slate-900 px-1.5 py-0.5 font-mono text-base font-extrabold tabular-nums text-white">
                            {item.quantity}×
                          </span>
                          <div className="min-w-0 flex-1">
                            <p className="text-base font-bold leading-snug text-slate-950">
                              {item.itemName}
                            </p>
                            {item.variantLabel && (
                              <p className="text-sm font-semibold text-teal-900">
                                Variant: {item.variantLabel}
                              </p>
                            )}
                            {item.addonNames.length > 0 && (
                              <p className="text-sm font-medium text-slate-700">
                                + {item.addonNames.join(', ')}
                              </p>
                            )}
                            {item.notes && (
                              <p className="mt-1 rounded border border-amber-400 bg-amber-100 px-2 py-1 text-sm font-bold text-amber-950">
                                Note: {item.notes}
                              </p>
                            )}
                          </div>
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>

                {/* Actions Footer */}
                <div className="mt-4 space-y-2 border-t border-slate-200 pt-3">
                  {actionSpec && canUpdateKitchen ? (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleAction(ticket, actionSpec.action)}
                      className={`w-full rounded-md px-4 py-3 text-sm font-extrabold uppercase tracking-wide disabled:opacity-60 ${actionSpec.buttonClass}`}
                    >
                      {isBusy ? 'Updating...' : actionSpec.label}
                    </button>
                  ) : ticket.stage === 'READY' ? (
                    <div className="flex items-center justify-center gap-1.5 rounded-md bg-emerald-100 px-3 py-2.5 text-sm font-bold text-emerald-950">
                      <CheckCircle2 className="h-4 w-4" />
                      Ready for serving
                    </div>
                  ) : null}

                  <button
                    type="button"
                    onClick={() => setSelectedTicket(ticket)}
                    className="w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                  >
                    View ticket details
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* Details Modal — zero payment secrets or customer phone PII */}
      {selectedTicket && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4"
          role="dialog"
          aria-modal="true"
          aria-label={`Kitchen ticket ${selectedTicket.kotNumber}`}
        >
          <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto border-2 border-slate-900 bg-white">
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
              <div>
                <h2 className="font-mono text-lg font-bold text-slate-950">
                  {selectedTicket.kotNumber} · #{selectedTicket.orderNumber}
                </h2>
                <p className="text-xs text-slate-600">
                  Table {selectedTicket.tableCode} · {selectedTicket.tableDisplayName} · v
                  {selectedTicket.version}
                </p>
              </div>
              <button
                type="button"
                aria-label="Close ticket details"
                onClick={() => setSelectedTicket(null)}
                className="rounded p-1.5 text-slate-600 hover:bg-slate-100"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="space-y-4 p-5">
              <div className="grid grid-cols-2 gap-3 text-xs">
                <div className="border border-slate-200 bg-slate-50 p-2.5">
                  <p className="font-semibold text-slate-500">Order received</p>
                  <p className="mt-0.5 font-mono text-slate-900">
                    {formatDateTimeInTimeZone(selectedTicket.createdAt, effectiveTimeZone)}
                  </p>
                </div>
                <div className="border border-slate-200 bg-slate-50 p-2.5">
                  <p className="font-semibold text-slate-500">Accepted</p>
                  <p className="mt-0.5 font-mono text-slate-900">
                    {selectedTicket.acceptedAt
                      ? formatDateTimeInTimeZone(selectedTicket.acceptedAt, effectiveTimeZone)
                      : '—'}
                  </p>
                </div>
                <div className="border border-slate-200 bg-slate-50 p-2.5">
                  <p className="font-semibold text-slate-500">Prep started</p>
                  <p className="mt-0.5 font-mono text-slate-900">
                    {selectedTicket.preparingStartedAt
                      ? formatDateTimeInTimeZone(selectedTicket.preparingStartedAt, effectiveTimeZone)
                      : '—'}
                  </p>
                </div>
                <div className="border border-slate-200 bg-slate-50 p-2.5">
                  <p className="font-semibold text-slate-500">Marked READY</p>
                  <p className="mt-0.5 font-mono text-slate-900">
                    {selectedTicket.readyAt
                      ? formatDateTimeInTimeZone(selectedTicket.readyAt, effectiveTimeZone)
                      : '—'}
                  </p>
                </div>
              </div>

              <div className="space-y-2 border-t border-slate-200 pt-3">
                <h3 className="text-xs font-bold uppercase tracking-wide text-slate-600">
                  Items ({selectedTicket.itemCount})
                </h3>
                {selectedTicket.items.map((item) => (
                  <div key={item.id} className="border border-slate-200 p-3">
                    <p className="text-sm font-bold text-slate-950">
                      {item.quantity}× {item.itemName}
                    </p>
                    {item.variantLabel && (
                      <p className="text-xs font-semibold text-teal-900">
                        Variant: {item.variantLabel}
                      </p>
                    )}
                    {item.addonNames.length > 0 && (
                      <p className="text-xs text-slate-700">Add-ons: {item.addonNames.join(', ')}</p>
                    )}
                    {item.notes && (
                      <p className="mt-1 rounded bg-amber-100 px-2 py-1 text-xs font-bold text-amber-950">
                        Instruction: {item.notes}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
