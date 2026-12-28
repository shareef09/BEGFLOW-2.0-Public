import { useState, type FormEvent } from 'react';
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  Eye,
  Pencil,
  Plus,
  QrCode,
  RefreshCw,
  ShieldBan,
  X,
} from 'lucide-react';
import { apiRequest, ApiRequestError } from '../../lib/apiClient.ts';
import { MenuItemImage } from '../../components/MenuItemImage.tsx';
import { formatOperationalLocaleSummary } from '../../../shared/datetime.ts';
import { formatMoney, formatTaxRateBps } from '../../../shared/money.ts';
import type { RoleKey } from '../../../shared/constants/domain.ts';
import type {
  DiningTableDto,
  PublicCustomerMenuDto,
  TableQrBundleDto,
} from '../../../shared/types/contracts.ts';

interface Props {
  tables: DiningTableDto[];
  canManageTables: boolean;
  canRotateQr: boolean;
  role: RoleKey;
  onChanged: () => Promise<void>;
  onOpenQrPath: (orderPath: string) => void;
}

export function TablesQrPanel({
  tables,
  canManageTables,
  canRotateQr,
  role,
  onChanged,
  onOpenQrPath,
}: Props) {
  const [tableCode, setTableCode] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [seatingCapacity, setSeatingCapacity] = useState(4);

  const [editingTableId, setEditingTableId] = useState<string | null>(null);
  const [editDisplayName, setEditDisplayName] = useState('');
  const [editSeatingCapacity, setEditSeatingCapacity] = useState(4);

  const [activeQr, setActiveQr] = useState<TableQrBundleDto | null>(null);
  const [publicMenu, setPublicMenu] = useState<PublicCustomerMenuDto | null>(null);
  const [copiedLink, setCopiedLink] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const handleCreateTable = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const qr = await apiRequest<TableQrBundleDto>('/tables', {
        method: 'POST',
        body: {
          tableCode: tableCode.trim().toUpperCase(),
          displayName: displayName.trim(),
          seatingCapacity,
        },
      });
      setActiveQr(qr);
      setPublicMenu(null);
      setTableCode('');
      setDisplayName('');
      await onChanged();
      setNotice(`Table ${qr.table.tableCode} created with signed QR v${qr.table.qrVersion}.`);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Unable to create table.');
    } finally {
      setBusy(false);
    }
  };

  const startEditTable = (t: DiningTableDto) => {
    setEditingTableId(t.id);
    setEditDisplayName(t.displayName);
    setEditSeatingCapacity(t.seatingCapacity);
    setError(null);
    setNotice(null);
  };

  const handleSaveTableEdit = async (tableId: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await apiRequest<DiningTableDto>(`/tables/${tableId}`, {
        method: 'PATCH',
        body: {
          displayName: editDisplayName.trim(),
          seatingCapacity: editSeatingCapacity,
        },
      });
      setEditingTableId(null);
      if (activeQr?.table.id === tableId) {
        setActiveQr({ ...activeQr, table: updated });
      }
      await onChanged();
      setNotice(`Updated table ${updated.tableCode}.`);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Unable to update table.');
    } finally {
      setBusy(false);
    }
  };

  const handleToggleTableActive = async (t: DiningTableDto) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    setPublicMenu(null);
    try {
      const updated = await apiRequest<DiningTableDto>(`/tables/${t.id}`, {
        method: 'PATCH',
        body: { isActive: !t.isActive },
      });
      if (activeQr?.table.id === t.id) {
        setActiveQr({ ...activeQr, table: updated });
      }
      await onChanged();
      setNotice(
        updated.isActive
          ? `Table ${updated.tableCode} reactivated for QR ordering.`
          : `Table ${updated.tableCode} deactivated. Scans will be blocked until reactivated.`,
      );
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Unable to toggle table state.');
    } finally {
      setBusy(false);
    }
  };

  const handleViewQr = async (tableId: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    setPublicMenu(null);
    setCopiedLink(false);
    try {
      const qr = await apiRequest<TableQrBundleDto>(`/tables/${tableId}/qr`);
      setActiveQr(qr);
    } catch (err) {
      setActiveQr(null);
      setError(err instanceof ApiRequestError ? err.message : 'Unable to load QR code.');
    } finally {
      setBusy(false);
    }
  };

  const handleRotateQr = async (tableId: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    setPublicMenu(null);
    setCopiedLink(false);
    try {
      const qr = await apiRequest<TableQrBundleDto>(`/tables/${tableId}/qr/rotate`, {
        method: 'POST',
      });
      setActiveQr(qr);
      await onChanged();
      setNotice(`QR regenerated (v${qr.table.qrVersion}). All previous printed codes are now invalid.`);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Unable to rotate QR code.');
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeQr = async (tableId: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    setPublicMenu(null);
    setCopiedLink(false);
    try {
      const updated = await apiRequest<DiningTableDto>(`/tables/${tableId}/qr/revoke`, {
        method: 'POST',
      });
      setActiveQr(null);
      await onChanged();
      setNotice(`QR for table ${updated.tableCode} has been revoked.`);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Unable to revoke QR code.');
    } finally {
      setBusy(false);
    }
  };

  const handleCopyQrLink = async (orderPath: string) => {
    const fullUrl = `${window.location.origin}${orderPath}`;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(fullUrl);
        setCopiedLink(true);
        setNotice('Standalone QR menu link copied to clipboard.');
        return;
      }
    } catch {
      // Clipboard API may be blocked inside restricted iframe contexts.
    }
    setNotice(`Copy blocked by browser context. Select and copy: ${fullUrl}`);
  };

  const handlePreviewCustomerMenu = async (token: string) => {
    setBusy(true);
    setError(null);
    try {
      const menu = await apiRequest<PublicCustomerMenuDto>(
        `/public/qr/${encodeURIComponent(token)}/menu`,
      );
      setPublicMenu(menu);
    } catch (err) {
      setPublicMenu(null);
      setError(err instanceof ApiRequestError ? err.message : 'Unable to preview menu.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      {!canManageTables && (
        <div className="border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900">
          Read-only view for role <span className="font-mono font-semibold">{role}</span>. Creating
          tables and rotating/revoking QR tokens require OWNER or MANAGER.
        </div>
      )}

      {canManageTables && (
        <form
          onSubmit={handleCreateTable}
          className="flex flex-wrap items-end gap-3 border border-slate-200 bg-white p-5"
        >
          <label className="w-32 space-y-1 text-xs font-medium text-slate-700">
            <span>Table code</span>
            <input
              required
              pattern="[A-Za-z0-9-]+"
              maxLength={24}
              value={tableCode}
              onChange={(e) => setTableCode(e.target.value.toUpperCase())}
              placeholder="T1"
              className="w-full rounded border border-slate-300 px-3 py-2 font-mono text-sm focus:border-teal-700 focus:outline-none"
            />
          </label>
          <label className="min-w-[200px] flex-1 space-y-1 text-xs font-medium text-slate-700">
            <span>Display name</span>
            <input
              required
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              placeholder="Window Booth 1"
              className="w-full rounded border border-slate-300 px-3 py-2 text-sm focus:border-teal-700 focus:outline-none"
            />
          </label>
          <label className="w-28 space-y-1 text-xs font-medium text-slate-700">
            <span>Seats</span>
            <input
              type="number"
              min={1}
              max={40}
              value={seatingCapacity}
              onChange={(e) => setSeatingCapacity(Math.max(1, Number(e.target.value) || 4))}
              className="w-full rounded border border-slate-300 px-3 py-2 font-mono text-sm tabular-nums focus:border-teal-700 focus:outline-none"
            />
          </label>
          <button
            type="submit"
            disabled={busy}
            className="inline-flex items-center gap-1.5 rounded-md bg-teal-700 px-4 py-2 text-xs font-semibold text-white hover:bg-teal-800 disabled:opacity-60 whitespace-nowrap"
          >
            <Plus className="h-3.5 w-3.5" />
            Add table
          </button>
          {error && <p className="w-full text-xs font-medium text-red-700">{error}</p>}
          {notice && <p className="w-full text-xs font-medium text-teal-800">{notice}</p>}
        </form>
      )}

      {!canManageTables && (error || notice) && (
        <div
          className={`border px-4 py-2.5 text-xs font-medium ${
            error
              ? 'border-red-200 bg-red-50 text-red-700'
              : 'border-teal-200 bg-teal-50 text-teal-800'
          }`}
        >
          {error || notice}
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-3">
        <section className="border border-slate-200 bg-white lg:col-span-2">
          <div className="border-b border-slate-200 px-6 py-4">
            <h2 className="text-base font-semibold text-slate-900">Dining tables & QR tokens</h2>
            <p className="text-xs text-slate-500">
              Each QR cryptographically encodes its restaurant and table. Customers never type table
              numbers manually.
            </p>
          </div>
          {tables.length === 0 ? (
            <div className="p-6 text-sm text-slate-500">
              No tables accessible yet. Add Table T1 above (OWNER/MANAGER) to generate your first
              signed QR code.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-slate-200 text-xs text-slate-500">
                    <th className="px-6 py-3 font-medium">Table</th>
                    <th className="px-6 py-3 font-medium">Seats</th>
                    <th className="px-6 py-3 font-medium">QR</th>
                    <th className="px-6 py-3 font-medium">Status</th>
                    {canManageTables && (
                      <th className="px-6 py-3 text-right font-medium">Actions</th>
                    )}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {tables.map((t) => {
                    const isEditing = editingTableId === t.id;
                    return (
                      <tr key={t.id} className="hover:bg-slate-50">
                        <td className="px-6 py-3">
                          <p className="font-mono text-xs font-semibold text-slate-900">
                            {t.tableCode}
                          </p>
                          {isEditing ? (
                            <input
                              value={editDisplayName}
                              onChange={(e) => setEditDisplayName(e.target.value)}
                              aria-label="Table display name"
                              className="mt-1 w-full min-w-[140px] rounded border border-slate-300 px-2 py-1 text-xs focus:border-teal-700 focus:outline-none"
                            />
                          ) : (
                            <p className="text-xs text-slate-500">{t.displayName}</p>
                          )}
                        </td>
                        <td className="px-6 py-3 font-mono text-xs tabular-nums text-slate-700">
                          {isEditing ? (
                            <input
                              type="number"
                              min={1}
                              max={40}
                              value={editSeatingCapacity}
                              onChange={(e) =>
                                setEditSeatingCapacity(Math.max(1, Number(e.target.value) || 1))
                              }
                              aria-label="Seating capacity"
                              className="w-16 rounded border border-slate-300 px-2 py-1 font-mono text-xs tabular-nums focus:border-teal-700 focus:outline-none"
                            />
                          ) : (
                            t.seatingCapacity
                          )}
                        </td>
                        <td className="px-6 py-3 font-mono text-xs tabular-nums text-slate-700">
                          v{t.qrVersion}
                        </td>
                        <td className="px-6 py-3 text-xs font-medium whitespace-nowrap">
                          {!t.isActive ? (
                            <span className="text-amber-800">Table inactive</span>
                          ) : t.qrRevokedAt ? (
                            <span className="text-red-700">QR revoked</span>
                          ) : (
                            <span className="text-teal-800">Active</span>
                          )}
                        </td>
                        {canManageTables && (
                          <td className="px-6 py-3">
                            <div className="flex flex-wrap items-center justify-end gap-1.5">
                              {isEditing ? (
                                <>
                                  <button
                                    type="button"
                                    disabled={busy || !editDisplayName.trim()}
                                    onClick={() => void handleSaveTableEdit(t.id)}
                                    className="inline-flex items-center gap-1 rounded bg-teal-700 px-2.5 py-1 text-xs font-medium text-white hover:bg-teal-800 disabled:opacity-50"
                                  >
                                    <Check className="h-3.5 w-3.5" />
                                    Save
                                  </button>
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => setEditingTableId(null)}
                                    aria-label="Cancel table edit"
                                    className="inline-flex h-7 w-7 items-center justify-center rounded border border-slate-200 text-slate-600 hover:bg-slate-100"
                                  >
                                    <X className="h-3.5 w-3.5" />
                                  </button>
                                </>
                              ) : (
                                <>
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => startEditTable(t)}
                                    aria-label={`Edit table ${t.tableCode}`}
                                    className="inline-flex h-7 w-7 items-center justify-center rounded border border-slate-200 text-slate-600 hover:bg-slate-100 disabled:opacity-40"
                                  >
                                    <Pencil className="h-3.5 w-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => void handleToggleTableActive(t)}
                                    className="rounded border border-slate-300 px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 whitespace-nowrap"
                                  >
                                    {t.isActive ? 'Deactivate' : 'Reactivate'}
                                  </button>
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => void handleViewQr(t.id)}
                                    className="inline-flex items-center gap-1 rounded border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 whitespace-nowrap"
                                  >
                                    <QrCode className="h-3.5 w-3.5" />
                                    Show
                                  </button>
                                  {canRotateQr && (
                                    <>
                                      <button
                                        type="button"
                                        disabled={busy}
                                        onClick={() => void handleRotateQr(t.id)}
                                        className="inline-flex items-center gap-1 rounded border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 whitespace-nowrap"
                                      >
                                        <RefreshCw className="h-3.5 w-3.5" />
                                        Rotate
                                      </button>
                                      <button
                                        type="button"
                                        disabled={busy || Boolean(t.qrRevokedAt)}
                                        onClick={() => void handleRevokeQr(t.id)}
                                        className="inline-flex items-center gap-1 rounded border border-slate-200 px-2.5 py-1 text-xs text-slate-600 hover:bg-red-50 hover:text-red-700 disabled:opacity-40 whitespace-nowrap"
                                      >
                                        <ShieldBan className="h-3.5 w-3.5" />
                                        Revoke
                                      </button>
                                    </>
                                  )}
                                </>
                              )}
                            </div>
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="flex flex-col border border-slate-200 bg-white p-5">
          <h3 className="text-base font-semibold text-slate-900">Active QR preview</h3>
          {!activeQr ? (
            <p className="mt-2 text-sm text-slate-500">
              Select Show or Rotate on any table to render its signed QR image, download it for
              table tents, or preview the customer menu experience.
            </p>
          ) : (
            <div className="mt-4 space-y-4">
              {!activeQr.table.isActive && (
                <div className="border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                  Table {activeQr.table.tableCode} is inactive. Scanning this QR code is currently
                  blocked until reactivated.
                </div>
              )}
              <div className="flex justify-center border border-slate-200 bg-white p-4">
                <img
                  src={activeQr.qrDataUrl}
                  alt={`Signed QR code for table ${activeQr.table.tableCode}`}
                  referrerPolicy="no-referrer"
                  className="h-52 w-52 object-contain"
                />
              </div>
              <div className="space-y-1 text-xs">
                <p className="font-mono font-semibold text-slate-900">
                  {activeQr.table.tableCode} · {activeQr.table.displayName} · v
                  {activeQr.table.qrVersion}
                </p>
                <p className="break-all rounded bg-slate-100 p-2 font-mono text-[11px] text-slate-600">
                  {activeQr.orderPath}
                </p>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => void handleCopyQrLink(activeQr.orderPath)}
                  className="inline-flex items-center justify-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
                >
                  {copiedLink ? <Check className="h-3.5 w-3.5 text-teal-700" /> : <Copy className="h-3.5 w-3.5" />}
                  {copiedLink ? 'Copied' : 'Copy link'}
                </button>
                <a
                  href={activeQr.qrDataUrl}
                  download={`begflow-${activeQr.table.tableCode}-v${activeQr.table.qrVersion}.png`}
                  className="inline-flex items-center justify-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
                >
                  <Download className="h-3.5 w-3.5" />
                  Save PNG
                </a>
              </div>
              <div className="space-y-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onOpenQrPath(activeQr.orderPath)}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-md bg-teal-700 px-4 py-2 text-xs font-semibold text-white hover:bg-teal-800 disabled:opacity-60"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  Open standalone QR menu
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handlePreviewCustomerMenu(activeQr.token)}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-md bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
                >
                  <Eye className="h-3.5 w-3.5" />
                  Inline menu preview
                </button>
              </div>
            </div>
          )}
        </section>
      </div>

      {publicMenu && (
        <section className="border border-slate-200 bg-white">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-6 py-4">
            <div>
              <h3 className="text-base font-semibold text-slate-900">
                {publicMenu.restaurant.displayName} · Table {publicMenu.table.tableCode}
              </h3>
              <p className="text-xs text-slate-500">
                Resolved directly from signed QR v{publicMenu.table.qrVersion} ·{' '}
                <span className="font-mono">
                  {formatOperationalLocaleSummary(
                    publicMenu.restaurant.currencyCode,
                    publicMenu.restaurant.timeZone,
                  )}
                </span>{' '}
                ·{' '}
                {publicMenu.restaurant.taxInclusive
                  ? `${publicMenu.restaurant.taxName?.trim() || 'Tax'} incl.`
                  : `${publicMenu.restaurant.taxName?.trim() || 'Tax'} excl.`}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setPublicMenu(null)}
              className="text-xs font-medium text-slate-600 hover:text-slate-900"
            >
              Close preview
            </button>
          </div>
          <div className="divide-y divide-slate-200 px-6 py-4">
            {publicMenu.categories.length === 0 ? (
              <p className="py-4 text-sm text-slate-500">
                No active categories published yet for this restaurant.
              </p>
            ) : (
              publicMenu.categories.map((cat) => (
                <div key={cat.id} className="space-y-3 py-4">
                  <div>
                    <h4 className="font-display text-sm font-semibold text-slate-900">
                      {cat.name}
                    </h4>
                    {cat.description && (
                      <p className="text-xs text-slate-500">{cat.description}</p>
                    )}
                  </div>
                  <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                    {cat.items.map((item) => (
                      <div key={item.id} className="flex gap-3 border border-slate-200 p-4">
                        <MenuItemImage src={item.imageUrl} alt={item.name} className="h-12 w-12" />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-start justify-between gap-2">
                            <p className="font-medium text-slate-900">{item.name}</p>
                            <span className="shrink-0 font-mono text-xs font-semibold tabular-nums text-slate-900">
                              {formatMoney(item.pricePaise, publicMenu.restaurant.currencyCode)}
                            </span>
                          </div>
                          {item.description && (
                            <p className="mt-1 text-xs text-slate-500">{item.description}</p>
                          )}
                          <p className="mt-2 text-xs text-slate-600">
                            {item.isVeg ? 'Veg' : 'Non-veg'}
                            {item.taxRateBps > 0 && (
                              <>
                                {' · '}
                                <span className="tabular-nums">
                                  {formatTaxRateBps(item.taxRateBps)}{' '}
                                  {publicMenu.restaurant.taxName?.trim() || 'Tax'}
                                  {publicMenu.restaurant.taxInclusive ? ' incl.' : ''}
                                </span>
                              </>
                            )}{' '}
                            · {item.isAvailable ? 'Available' : 'Sold out'}
                          </p>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ))
            )}
          </div>
        </section>
      )}
    </div>
  );
}
