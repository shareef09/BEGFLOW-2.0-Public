import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Plus, Trash2, X } from 'lucide-react';
import { apiRequest, ApiRequestError } from '../../lib/apiClient.ts';
import {
  formatMoney,
  getCurrencyMinorUnits,
  majorUnitsToMinorUnits,
  minorUnitsToMajorString,
} from '../../../shared/money.ts';
import type {
  MenuItemAddonDto,
  MenuItemDto,
  MenuItemVariantDto,
} from '../../../shared/types/contracts.ts';

interface MenuItemOptionsPanelProps {
  item: MenuItemDto;
  currencyCode: string | null;
  canManageMenu: boolean;
  onClose: () => void;
}

function parseSignedMinorSafe(raw: string, currencyCode: string | null): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  const isNegative = trimmed.startsWith('-');
  const unsigned = trimmed.replace(/^[+-]/, '');
  if (!unsigned) return null;
  try {
    const absMinor = majorUnitsToMinorUnits(unsigned, currencyCode);
    const signed = isNegative ? -absMinor : absMinor;
    if (!Number.isSafeInteger(signed) || signed < -10_000_000 || signed > 100_000_000) {
      return null;
    }
    return signed;
  } catch {
    return null;
  }
}

function parseNonNegativeMinorSafe(raw: string, currencyCode: string | null): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  try {
    const minor = majorUnitsToMinorUnits(trimmed, currencyCode);
    if (!Number.isSafeInteger(minor) || minor < 0 || minor > 100_000_000) {
      return null;
    }
    return minor;
  } catch {
    return null;
  }
}

function formatDelta(deltaMinor: number, currencyCode: string | null): string {
  if (deltaMinor === 0) return 'No extra charge';
  const sign = deltaMinor > 0 ? '+' : '-';
  return `${sign}${formatMoney(Math.abs(deltaMinor), currencyCode)}`;
}

export function MenuItemOptionsPanel({
  item,
  currencyCode,
  canManageMenu,
  onClose,
}: MenuItemOptionsPanelProps) {
  const minorUnits = getCurrencyMinorUnits(currencyCode);
  const deltaPlaceholder = minorUnits === 0 ? '200 or -100' : minorUnits === 3 ? '0.500' : '2.00';
  const addonPlaceholder = minorUnits === 0 ? '150' : minorUnits === 3 ? '0.250' : '1.50';

  const [variants, setVariants] = useState<MenuItemVariantDto[]>([]);
  const [addons, setAddons] = useState<MenuItemAddonDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Variant form state
  const [optionGroup, setOptionGroup] = useState('Size');
  const [variantLabel, setVariantLabel] = useState('');
  const [variantDelta, setVariantDelta] = useState('0');
  const [editingVariantId, setEditingVariantId] = useState<string | null>(null);

  // Add-on form state
  const [addonName, setAddonName] = useState('');
  const [addonPrice, setAddonPrice] = useState('0');
  const [editingAddonId, setEditingAddonId] = useState<string | null>(null);

  const loadOptions = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [vList, aList] = await Promise.all([
        apiRequest<MenuItemVariantDto[]>(`/menu/items/${item.id}/variants`),
        apiRequest<MenuItemAddonDto[]>(`/menu/items/${item.id}/addons`),
      ]);
      setVariants(vList);
      setAddons(aList);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Unable to load item options.');
    } finally {
      setLoading(false);
    }
  }, [item.id]);

  useEffect(() => {
    void loadOptions();
  }, [loadOptions]);

  const handleSaveVariant = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);

    const priceDeltaMinor = parseSignedMinorSafe(variantDelta, currencyCode);
    if (priceDeltaMinor === null) {
      setError(
        `Enter a valid ${currencyCode ? `${currencyCode} ` : ''}price adjustment (${
          minorUnits === 0 ? 'whole units' : `up to ${minorUnits} decimals`
        }).`,
      );
      return;
    }

    setBusy(true);
    try {
      if (editingVariantId) {
        await apiRequest(`/menu/items/${item.id}/variants/${editingVariantId}`, {
          method: 'PATCH',
          body: {
            optionGroup: optionGroup.trim() || null,
            label: variantLabel.trim(),
            priceDeltaMinor,
          },
        });
        setNotice('Variant updated.');
      } else {
        await apiRequest(`/menu/items/${item.id}/variants`, {
          method: 'POST',
          body: {
            optionGroup: optionGroup.trim() || null,
            label: variantLabel.trim(),
            priceDeltaMinor,
            isAvailable: true,
            sortOrder: variants.length,
          },
        });
        setNotice('Variant added.');
      }
      setEditingVariantId(null);
      setVariantLabel('');
      setVariantDelta('0');
      await loadOptions();
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Unable to save variant.');
    } finally {
      setBusy(false);
    }
  };

  const handleToggleVariant = async (v: MenuItemVariantDto) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await apiRequest(`/menu/items/${item.id}/variants/${v.id}`, {
        method: 'PATCH',
        body: { isAvailable: !v.isAvailable },
      });
      await loadOptions();
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Unable to update variant.');
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteVariant = async (v: MenuItemVariantDto) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await apiRequest(`/menu/items/${item.id}/variants/${v.id}`, { method: 'DELETE' });
      if (editingVariantId === v.id) {
        setEditingVariantId(null);
        setVariantLabel('');
        setVariantDelta('0');
      }
      await loadOptions();
      setNotice(`Removed variant "${v.label}".`);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Unable to remove variant.');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveAddon = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);

    const priceMinor = parseNonNegativeMinorSafe(addonPrice, currencyCode);
    if (priceMinor === null) {
      setError(
        `Enter a valid non-negative ${currencyCode ? `${currencyCode} ` : ''}add-on price (${
          minorUnits === 0 ? 'whole units' : `up to ${minorUnits} decimals`
        }).`,
      );
      return;
    }

    setBusy(true);
    try {
      if (editingAddonId) {
        await apiRequest(`/menu/items/${item.id}/addons/${editingAddonId}`, {
          method: 'PATCH',
          body: {
            name: addonName.trim(),
            priceMinor,
          },
        });
        setNotice('Add-on updated.');
      } else {
        await apiRequest(`/menu/items/${item.id}/addons`, {
          method: 'POST',
          body: {
            name: addonName.trim(),
            priceMinor,
            isAvailable: true,
            sortOrder: addons.length,
          },
        });
        setNotice('Add-on added.');
      }
      setEditingAddonId(null);
      setAddonName('');
      setAddonPrice('0');
      await loadOptions();
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Unable to save add-on.');
    } finally {
      setBusy(false);
    }
  };

  const handleToggleAddon = async (a: MenuItemAddonDto) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await apiRequest(`/menu/items/${item.id}/addons/${a.id}`, {
        method: 'PATCH',
        body: { isAvailable: !a.isAvailable },
      });
      await loadOptions();
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Unable to update add-on.');
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteAddon = async (a: MenuItemAddonDto) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await apiRequest(`/menu/items/${item.id}/addons/${a.id}`, { method: 'DELETE' });
      if (editingAddonId === a.id) {
        setEditingAddonId(null);
        setAddonName('');
        setAddonPrice('0');
      }
      await loadOptions();
      setNotice(`Removed add-on "${a.name}".`);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Unable to remove add-on.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4 border-t border-teal-700/20 bg-slate-50 p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h4 className="text-sm font-semibold text-slate-900">
            Variants &amp; Add-ons — {item.name}
          </h4>
          <p className="text-xs text-slate-500">
            Base price {formatMoney(item.pricePaise, currencyCode)}
            {currencyCode ? ` (${currencyCode})` : ''} · Changes reflect immediately on customer QR
            menus and server-side checkout quotes.
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100"
        >
          <X className="h-3.5 w-3.5" />
          Close
        </button>
      </div>

      {error && <p className="text-xs font-medium text-red-700">{error}</p>}
      {notice && <p className="text-xs font-medium text-teal-800">{notice}</p>}

      {loading ? (
        <p className="text-xs text-slate-500">Loading variants and add-ons...</p>
      ) : (
        <div className="grid gap-5 lg:grid-cols-2">
          {/* Variants (Size / Portion / Flavor / Spice) */}
          <div className="space-y-3 border border-slate-200 bg-white p-4">
            <h5 className="text-xs font-semibold uppercase tracking-wide text-slate-700">
              Variants ({variants.length})
            </h5>
            {variants.length === 0 ? (
              <p className="text-xs text-slate-500">
                No variants configured. Customers will order the base item.
              </p>
            ) : (
              <ul className="divide-y divide-slate-100 border border-slate-200">
                {variants.map((v) => (
                  <li key={v.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
                    <div className="min-w-0">
                      <span className="font-medium text-slate-900">{v.label}</span>
                      {v.optionGroup && (
                        <span className="ml-1.5 text-slate-500">({v.optionGroup})</span>
                      )}
                      <p className="font-mono text-[11px] tabular-nums text-slate-600">
                        {formatDelta(v.priceDeltaMinor, currencyCode)} · Final{' '}
                        {formatMoney(item.pricePaise + v.priceDeltaMinor, currencyCode)}
                      </p>
                    </div>
                    {canManageMenu ? (
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleToggleVariant(v)}
                          className={`rounded border px-2 py-0.5 text-[11px] font-medium ${
                            v.isAvailable
                              ? 'border-teal-700/30 bg-teal-50 text-teal-800'
                              : 'border-amber-700/30 bg-amber-50 text-amber-800'
                          }`}
                        >
                          {v.isAvailable ? 'Available' : 'Unavailable'}
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            setEditingVariantId(v.id);
                            setOptionGroup(v.optionGroup ?? '');
                            setVariantLabel(v.label);
                            const absStr = minorUnitsToMajorString(
                              Math.abs(v.priceDeltaMinor),
                              currencyCode,
                            );
                            setVariantDelta(v.priceDeltaMinor < 0 ? `-${absStr}` : absStr);
                          }}
                          className="rounded border border-slate-300 px-2 py-0.5 text-[11px] text-slate-700 hover:bg-slate-50"
                        >
                          Edit
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          aria-label={`Delete variant ${v.label}`}
                          onClick={() => void handleDeleteVariant(v)}
                          className="rounded border border-slate-300 p-1 text-slate-500 hover:bg-red-50 hover:text-red-700"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    ) : (
                      <span className={v.isAvailable ? 'text-teal-800' : 'text-amber-800'}>
                        {v.isAvailable ? 'Available' : 'Unavailable'}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            )}

            {canManageMenu && (
              <form onSubmit={handleSaveVariant} className="space-y-2 border-t border-slate-100 pt-3">
                <div className="grid gap-2 sm:grid-cols-3">
                  <input
                    value={optionGroup}
                    onChange={(e) => setOptionGroup(e.target.value)}
                    placeholder="Group (e.g. Size)"
                    maxLength={48}
                    className="rounded border border-slate-300 px-2.5 py-1.5 text-xs focus:border-teal-700 focus:outline-none"
                  />
                  <input
                    required
                    value={variantLabel}
                    onChange={(e) => setVariantLabel(e.target.value)}
                    placeholder="Label (e.g. Large)"
                    maxLength={64}
                    className="rounded border border-slate-300 px-2.5 py-1.5 text-xs focus:border-teal-700 focus:outline-none"
                  />
                  <input
                    value={variantDelta}
                    onChange={(e) => setVariantDelta(e.target.value)}
                    placeholder={`+/- ${deltaPlaceholder}`}
                    className="rounded border border-slate-300 px-2.5 py-1.5 font-mono text-xs tabular-nums focus:border-teal-700 focus:outline-none"
                  />
                </div>
                <div className="flex items-center justify-end gap-2">
                  {editingVariantId && (
                    <button
                      type="button"
                      onClick={() => {
                        setEditingVariantId(null);
                        setVariantLabel('');
                        setVariantDelta('0');
                      }}
                      className="rounded border border-slate-300 px-2.5 py-1 text-xs text-slate-600 hover:bg-slate-50"
                    >
                      Cancel
                    </button>
                  )}
                  <button
                    type="submit"
                    disabled={busy}
                    className="inline-flex items-center gap-1 rounded bg-teal-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-teal-800 disabled:opacity-60"
                  >
                    <Plus className="h-3 w-3" />
                    {editingVariantId ? 'Update variant' : 'Add variant'}
                  </button>
                </div>
              </form>
            )}
          </div>

          {/* Add-ons / Extras */}
          <div className="space-y-3 border border-slate-200 bg-white p-4">
            <h5 className="text-xs font-semibold uppercase tracking-wide text-slate-700">
              Add-ons &amp; Extras ({addons.length})
            </h5>
            {addons.length === 0 ? (
              <p className="text-xs text-slate-500">
                No add-ons configured for this item yet.
              </p>
            ) : (
              <ul className="divide-y divide-slate-100 border border-slate-200">
                {addons.map((a) => (
                  <li key={a.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
                    <div className="min-w-0">
                      <span className="font-medium text-slate-900">{a.name}</span>
                      <p className="font-mono text-[11px] tabular-nums text-slate-600">
                        +{formatMoney(a.priceMinor, currencyCode)}
                      </p>
                    </div>
                    {canManageMenu ? (
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleToggleAddon(a)}
                          className={`rounded border px-2 py-0.5 text-[11px] font-medium ${
                            a.isAvailable
                              ? 'border-teal-700/30 bg-teal-50 text-teal-800'
                              : 'border-amber-700/30 bg-amber-50 text-amber-800'
                          }`}
                        >
                          {a.isAvailable ? 'Available' : 'Unavailable'}
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            setEditingAddonId(a.id);
                            setAddonName(a.name);
                            setAddonPrice(minorUnitsToMajorString(a.priceMinor, currencyCode));
                          }}
                          className="rounded border border-slate-300 px-2 py-0.5 text-[11px] text-slate-700 hover:bg-slate-50"
                        >
                          Edit
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          aria-label={`Delete add-on ${a.name}`}
                          onClick={() => void handleDeleteAddon(a)}
                          className="rounded border border-slate-300 p-1 text-slate-500 hover:bg-red-50 hover:text-red-700"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    ) : (
                      <span className={a.isAvailable ? 'text-teal-800' : 'text-amber-800'}>
                        {a.isAvailable ? 'Available' : 'Unavailable'}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            )}

            {canManageMenu && (
              <form onSubmit={handleSaveAddon} className="space-y-2 border-t border-slate-100 pt-3">
                <div className="grid gap-2 sm:grid-cols-2">
                  <input
                    required
                    value={addonName}
                    onChange={(e) => setAddonName(e.target.value)}
                    placeholder="Add-on name (e.g. Extra cheese)"
                    maxLength={80}
                    className="rounded border border-slate-300 px-2.5 py-1.5 text-xs focus:border-teal-700 focus:outline-none"
                  />
                  <input
                    value={addonPrice}
                    onChange={(e) => setAddonPrice(e.target.value)}
                    placeholder={`Price (${addonPlaceholder})`}
                    className="rounded border border-slate-300 px-2.5 py-1.5 font-mono text-xs tabular-nums focus:border-teal-700 focus:outline-none"
                  />
                </div>
                <div className="flex items-center justify-end gap-2">
                  {editingAddonId && (
                    <button
                      type="button"
                      onClick={() => {
                        setEditingAddonId(null);
                        setAddonName('');
                        setAddonPrice('0');
                      }}
                      className="rounded border border-slate-300 px-2.5 py-1 text-xs text-slate-600 hover:bg-slate-50"
                    >
                      Cancel
                    </button>
                  )}
                  <button
                    type="submit"
                    disabled={busy}
                    className="inline-flex items-center gap-1 rounded bg-teal-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-teal-800 disabled:opacity-60"
                  >
                    <Plus className="h-3 w-3" />
                    {editingAddonId ? 'Update add-on' : 'Add extra'}
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
