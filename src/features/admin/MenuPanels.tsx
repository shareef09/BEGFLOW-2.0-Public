import { Fragment, useEffect, useState, type FormEvent } from 'react';
import {
  Archive,
  ArrowDown,
  ArrowUp,
  Check,
  Pencil,
  Plus,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import { apiRequest, ApiRequestError } from '../../lib/apiClient.ts';
import { MenuItemImage } from '../../components/MenuItemImage.tsx';
import { MenuItemOptionsPanel } from './MenuItemOptionsPanel.tsx';
import {
  formatMoney,
  formatTaxRateBps,
  getCurrencyMinorUnits,
  majorUnitsToMinorUnits,
  minorUnitsToMajorString,
} from '../../../shared/money.ts';
import type { RoleKey } from '../../../shared/constants/domain.ts';
import type { MenuCategoryDto, MenuItemDto } from '../../../shared/types/contracts.ts';

function parsePriceMinorSafe(raw: string, currencyCode: string | null): number | null {
  try {
    const minor = majorUnitsToMinorUnits(raw.trim(), currencyCode);
    if (minor < 1 || minor > 100_000_000) return null;
    return minor;
  } catch {
    return null;
  }
}

function bpsToPercentInput(bps: number): string {
  const value = bps / 100;
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(2)));
}

function parseTaxRateBpsSafe(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  const pct = Number(trimmed);
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) return null;
  return Math.round(pct * 100);
}

interface CategoriesPanelProps {
  categories: MenuCategoryDto[];
  items: MenuItemDto[];
  canManageMenu: boolean;
  role: RoleKey;
  onChanged: () => Promise<void>;
}

export function CategoriesPanel({
  categories,
  items,
  canManageMenu,
  role,
  onChanged,
}: CategoriesPanelProps) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const handleCreate = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await apiRequest('/menu/categories', {
        method: 'POST',
        body: {
          name: name.trim(),
          description: description.trim() || null,
          sortOrder: categories.length,
          isActive: true,
        },
      });
      setName('');
      setDescription('');
      await onChanged();
      setNotice('Category added.');
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Unable to create category.');
    } finally {
      setBusy(false);
    }
  };

  const startEdit = (cat: MenuCategoryDto) => {
    setEditingId(cat.id);
    setEditName(cat.name);
    setEditDescription(cat.description ?? '');
    setError(null);
    setNotice(null);
  };

  const handleSaveEdit = async (categoryId: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await apiRequest(`/menu/categories/${categoryId}`, {
        method: 'PATCH',
        body: {
          name: editName.trim(),
          description: editDescription.trim() || null,
        },
      });
      setEditingId(null);
      await onChanged();
      setNotice('Category updated.');
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Unable to update category.');
    } finally {
      setBusy(false);
    }
  };

  const handleReorder = async (index: number, delta: -1 | 1) => {
    const nextIndex = index + delta;
    if (nextIndex < 0 || nextIndex >= categories.length) return;
    const reordered = [...categories];
    const [moved] = reordered.splice(index, 1);
    reordered.splice(nextIndex, 0, moved);
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await apiRequest('/menu/categories/reorder', {
        method: 'POST',
        body: { orderedIds: reordered.map((c) => c.id) },
      });
      await onChanged();
      setNotice('Category order updated.');
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Unable to reorder.');
    } finally {
      setBusy(false);
    }
  };

  const handleToggle = async (cat: MenuCategoryDto) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await apiRequest(`/menu/categories/${cat.id}`, {
        method: 'PATCH',
        body: { isActive: !cat.isActive },
      });
      await onChanged();
      setNotice(cat.isActive ? `Category "${cat.name}" hidden from QR menu.` : `Category "${cat.name}" visible on QR menu.`);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Unable to update category.');
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (cat: MenuCategoryDto) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await apiRequest(`/menu/categories/${cat.id}`, { method: 'DELETE' });
      await onChanged();
      setNotice(`Category "${cat.name}" archived.`);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Unable to delete category.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      {!canManageMenu && (
        <div className="border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900">
          Read-only view for role <span className="font-mono font-semibold">{role}</span>. Only
          OWNER or MANAGER can create, edit, reorder, or remove categories.
        </div>
      )}

      {canManageMenu && (
        <form
          onSubmit={handleCreate}
          className="flex flex-wrap items-end gap-3 border border-slate-200 bg-white p-5"
        >
          <label className="min-w-[200px] flex-1 space-y-1 text-xs font-medium text-slate-700">
            <span>Category name</span>
            <input
              required
              minLength={2}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Starters"
              className="w-full rounded border border-slate-300 px-3 py-2 text-sm focus:border-teal-700 focus:outline-none"
            />
          </label>
          <label className="min-w-[220px] flex-1 space-y-1 text-xs font-medium text-slate-700">
            <span>Description (optional)</span>
            <input
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Freshly prepared small plates"
              className="w-full rounded border border-slate-300 px-3 py-2 text-sm focus:border-teal-700 focus:outline-none"
            />
          </label>
          <button
            type="submit"
            disabled={busy}
            className="inline-flex items-center gap-1.5 rounded-md bg-teal-700 px-4 py-2 text-xs font-semibold text-white hover:bg-teal-800 disabled:opacity-60 whitespace-nowrap"
          >
            <Plus className="h-3.5 w-3.5" />
            Add category
          </button>
          {error && <p className="w-full text-xs font-medium text-red-700">{error}</p>}
          {notice && <p className="w-full text-xs font-medium text-teal-800">{notice}</p>}
        </form>
      )}

      <section className="border border-slate-200 bg-white">
        <div className="border-b border-slate-200 px-6 py-4">
          <h2 className="text-base font-semibold text-slate-900">Display order & categories</h2>
          <p className="text-xs text-slate-500">
            Categories with active items cannot be removed until items are archived or moved.
          </p>
        </div>
        {categories.length === 0 ? (
          <div className="p-6 text-sm text-slate-500">
            No categories yet. Add your first category above to begin building your menu.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-slate-200 text-xs text-slate-500">
                  <th className="px-6 py-3 font-medium">Order</th>
                  <th className="px-6 py-3 font-medium">Name</th>
                  <th className="px-6 py-3 font-medium">Items</th>
                  <th className="px-6 py-3 font-medium">State</th>
                  {canManageMenu && <th className="px-6 py-3 text-right font-medium">Actions</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {categories.map((cat, idx) => {
                  const count = items.filter((i) => i.categoryId === cat.id).length;
                  const isEditing = editingId === cat.id;
                  return (
                    <tr key={cat.id} className="hover:bg-slate-50">
                      <td className="px-6 py-3 font-mono text-xs tabular-nums text-slate-600">
                        {idx + 1}
                      </td>
                      <td className="px-6 py-3">
                        {isEditing ? (
                          <div className="grid gap-2 sm:grid-cols-2">
                            <input
                              value={editName}
                              onChange={(e) => setEditName(e.target.value)}
                              minLength={2}
                              aria-label="Category name"
                              className="w-full rounded border border-slate-300 px-2.5 py-1.5 text-sm focus:border-teal-700 focus:outline-none"
                            />
                            <input
                              value={editDescription}
                              onChange={(e) => setEditDescription(e.target.value)}
                              placeholder="Description (optional)"
                              aria-label="Category description"
                              className="w-full rounded border border-slate-300 px-2.5 py-1.5 text-xs focus:border-teal-700 focus:outline-none"
                            />
                          </div>
                        ) : (
                          <>
                            <p className="font-medium text-slate-900">{cat.name}</p>
                            {cat.description && (
                              <p className="text-xs text-slate-500">{cat.description}</p>
                            )}
                          </>
                        )}
                      </td>
                      <td className="px-6 py-3 font-mono text-xs tabular-nums text-slate-700">
                        {count}
                      </td>
                      <td className="px-6 py-3 text-xs text-slate-700">
                        {cat.isActive ? 'Visible' : 'Hidden'}
                      </td>
                      {canManageMenu && (
                        <td className="px-6 py-3">
                          <div className="flex items-center justify-end gap-1.5">
                            {isEditing ? (
                              <>
                                <button
                                  type="button"
                                  disabled={busy || editName.trim().length < 2}
                                  onClick={() => void handleSaveEdit(cat.id)}
                                  className="inline-flex items-center gap-1 rounded bg-teal-700 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-teal-800 disabled:opacity-50"
                                >
                                  <Check className="h-3.5 w-3.5" />
                                  Save
                                </button>
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => setEditingId(null)}
                                  className="inline-flex h-8 w-8 items-center justify-center rounded border border-slate-200 text-slate-600 hover:bg-slate-100"
                                  aria-label="Cancel edit"
                                >
                                  <X className="h-3.5 w-3.5" />
                                </button>
                              </>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  disabled={idx === 0 || busy}
                                  onClick={() => void handleReorder(idx, -1)}
                                  aria-label={`Move ${cat.name} up`}
                                  className="inline-flex h-8 w-8 items-center justify-center rounded border border-slate-200 text-slate-600 hover:bg-slate-100 disabled:opacity-40"
                                >
                                  <ArrowUp className="h-3.5 w-3.5" />
                                </button>
                                <button
                                  type="button"
                                  disabled={idx === categories.length - 1 || busy}
                                  onClick={() => void handleReorder(idx, 1)}
                                  aria-label={`Move ${cat.name} down`}
                                  className="inline-flex h-8 w-8 items-center justify-center rounded border border-slate-200 text-slate-600 hover:bg-slate-100 disabled:opacity-40"
                                >
                                  <ArrowDown className="h-3.5 w-3.5" />
                                </button>
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => startEdit(cat)}
                                  aria-label={`Edit ${cat.name}`}
                                  className="inline-flex h-8 w-8 items-center justify-center rounded border border-slate-200 text-slate-600 hover:bg-slate-100 disabled:opacity-40"
                                >
                                  <Pencil className="h-3.5 w-3.5" />
                                </button>
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => void handleToggle(cat)}
                                  className="rounded border border-slate-300 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
                                >
                                  {cat.isActive ? 'Hide' : 'Show'}
                                </button>
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => void handleDelete(cat)}
                                  aria-label={`Delete ${cat.name}`}
                                  className="inline-flex h-8 w-8 items-center justify-center rounded border border-slate-200 text-slate-500 hover:bg-red-50 hover:text-red-700 disabled:opacity-40"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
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
    </div>
  );
}

interface MenuItemsPanelProps {
  categories: MenuCategoryDto[];
  items: MenuItemDto[];
  currencyCode: string | null;
  taxName: string | null;
  taxInclusive: boolean;
  defaultTaxRateBps: number;
  canManageMenu: boolean;
  canToggleStock: boolean;
  role: RoleKey;
  onChanged: () => Promise<void>;
}

export function MenuItemsPanel({
  categories,
  items,
  currencyCode,
  taxName,
  taxInclusive,
  defaultTaxRateBps,
  canManageMenu,
  canToggleStock,
  role,
  onChanged,
}: MenuItemsPanelProps) {
  const minorUnits = getCurrencyMinorUnits(currencyCode);
  const taxLabel = taxName?.trim() || 'Tax';
  const priceLabel = currencyCode ? `Price (${currencyCode})` : 'Price';
  const pricePlaceholder = minorUnits === 0 ? '1200' : minorUnits === 3 ? '2.500' : '12.50';

  const [filterCategory, setFilterCategory] = useState('all');
  const [filterDiet, setFilterDiet] = useState<'all' | 'veg' | 'nonveg'>('all');

  const [categoryId, setCategoryId] = useState(categories[0]?.id ?? '');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [priceInput, setPriceInput] = useState('');
  const [taxRateInput, setTaxRateInput] = useState(bpsToPercentInput(defaultTaxRateBps));
  const [imageUrl, setImageUrl] = useState('');
  const [isVeg, setIsVeg] = useState(true);

  const [editingItemId, setEditingItemId] = useState<string | null>(null);
  const [optionsItemId, setOptionsItemId] = useState<string | null>(null);
  const [editCategoryId, setEditCategoryId] = useState('');
  const [editName, setEditName] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [editPriceInput, setEditPriceInput] = useState('');
  const [editTaxRateInput, setEditTaxRateInput] = useState('0');
  const [editImageUrl, setEditImageUrl] = useState('');
  const [editIsVeg, setEditIsVeg] = useState(true);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    setTaxRateInput(bpsToPercentInput(defaultTaxRateBps));
  }, [defaultTaxRateBps]);

  useEffect(() => {
    if (categories.length === 0) {
      setCategoryId('');
    } else if (!categories.some((c) => c.id === categoryId)) {
      setCategoryId(categories[0].id);
    }
  }, [categories, categoryId]);

  const selectedCategoryId = categories.some((c) => c.id === categoryId)
    ? categoryId
    : categories[0]?.id || '';
  const canReorder = canManageMenu && filterCategory === 'all' && filterDiet === 'all';

  const filteredItems = items.filter((item) => {
    if (filterCategory !== 'all' && item.categoryId !== filterCategory) return false;
    if (filterDiet === 'veg' && !item.isVeg) return false;
    if (filterDiet === 'nonveg' && item.isVeg) return false;
    return true;
  });

  const handleCreate = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);

    const pricePaise = parsePriceMinorSafe(priceInput, currencyCode);
    if (pricePaise === null) {
      const unitHint =
        minorUnits === 0 ? 'whole units only' : `up to ${minorUnits} decimals`;
      setError(
        `Enter a valid ${currencyCode ? `${currencyCode} ` : ''}price (${unitHint}).`,
      );
      return;
    }
    const taxRateBps = parseTaxRateBpsSafe(taxRateInput);
    if (taxRateBps === null) {
      setError(`${taxLabel} rate must be between 0% and 100%.`);
      return;
    }

    setBusy(true);
    try {
      await apiRequest('/menu/items', {
        method: 'POST',
        body: {
          categoryId: selectedCategoryId,
          name: name.trim(),
          description: description.trim() || null,
          pricePaise,
          taxRateBps,
          imageUrl: imageUrl.trim() || null,
          isVeg,
          isAvailable: true,
          sortOrder: items.length,
        },
      });
      setName('');
      setDescription('');
      setPriceInput('');
      setImageUrl('');
      await onChanged();
      setNotice('Menu item added.');
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Unable to add menu item.');
    } finally {
      setBusy(false);
    }
  };

  const startEditItem = (item: MenuItemDto) => {
    setEditingItemId(item.id);
    setEditCategoryId(item.categoryId);
    setEditName(item.name);
    setEditDescription(item.description ?? '');
    setEditPriceInput(minorUnitsToMajorString(item.pricePaise, currencyCode));
    setEditTaxRateInput(bpsToPercentInput(item.taxRateBps));
    setEditImageUrl(item.imageUrl ?? '');
    setEditIsVeg(item.isVeg);
    setError(null);
    setNotice(null);
  };

  const handleSaveItemEdit = async (e: FormEvent) => {
    e.preventDefault();
    if (!editingItemId) return;
    setError(null);
    setNotice(null);

    const pricePaise = parsePriceMinorSafe(editPriceInput, currencyCode);
    if (pricePaise === null) {
      const unitHint =
        minorUnits === 0 ? 'whole units only' : `up to ${minorUnits} decimals`;
      setError(
        `Enter a valid ${currencyCode ? `${currencyCode} ` : ''}price (${unitHint}).`,
      );
      return;
    }
    const editTaxRateBps = parseTaxRateBpsSafe(editTaxRateInput);
    if (editTaxRateBps === null) {
      setError(`${taxLabel} rate must be between 0% and 100%.`);
      return;
    }

    setBusy(true);
    try {
      await apiRequest(`/menu/items/${editingItemId}`, {
        method: 'PATCH',
        body: {
          categoryId: editCategoryId,
          name: editName.trim(),
          description: editDescription.trim() || null,
          pricePaise,
          taxRateBps: editTaxRateBps,
          imageUrl: editImageUrl.trim() || null,
          isVeg: editIsVeg,
        },
      });
      setEditingItemId(null);
      await onChanged();
      setNotice('Menu item updated.');
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Unable to update menu item.');
    } finally {
      setBusy(false);
    }
  };

  const handleReorderItems = async (index: number, delta: -1 | 1) => {
    if (!canReorder) return;
    const nextIndex = index + delta;
    if (nextIndex < 0 || nextIndex >= items.length) return;
    const reordered = [...items];
    const [moved] = reordered.splice(index, 1);
    reordered.splice(nextIndex, 0, moved);
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await apiRequest('/menu/items/reorder', {
        method: 'POST',
        body: { orderedIds: reordered.map((i) => i.id) },
      });
      await onChanged();
      setNotice('Menu item display order updated.');
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Unable to reorder menu items.');
    } finally {
      setBusy(false);
    }
  };

  const handleToggleAvailability = async (item: MenuItemDto) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await apiRequest(`/menu/items/${item.id}/availability`, {
        method: 'PATCH',
        body: { isAvailable: !item.isAvailable },
      });
      await onChanged();
      setNotice(
        item.isAvailable ? `"${item.name}" marked Sold out.` : `"${item.name}" marked Available.`,
      );
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Unable to toggle availability.');
    } finally {
      setBusy(false);
    }
  };

  const handleArchive = async (item: MenuItemDto) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await apiRequest(`/menu/items/${item.id}/archive`, { method: 'POST' });
      if (editingItemId === item.id) setEditingItemId(null);
      await onChanged();
      setNotice(`"${item.name}" archived.`);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Unable to archive item.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      {!canManageMenu && (
        <div className="border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900">
          {canToggleStock ? (
            <>
              Role <span className="font-mono font-semibold">{role}</span> can toggle item
              availability only. Price edits and archiving require OWNER or MANAGER.
            </>
          ) : (
            <>
              Read-only view for role <span className="font-mono font-semibold">{role}</span>.
            </>
          )}
        </div>
      )}

      {canManageMenu && (
        <form onSubmit={handleCreate} className="space-y-4 border border-slate-200 bg-white p-5">
          <h2 className="text-base font-semibold text-slate-900">Add menu item</h2>
          {categories.length === 0 ? (
            <p className="text-sm text-amber-700">
              Create at least one menu category before adding items.
            </p>
          ) : (
            <>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <label className="space-y-1 text-xs font-medium text-slate-700">
                  <span>Category</span>
                  <select
                    value={selectedCategoryId}
                    onChange={(e) => setCategoryId(e.target.value)}
                    className="w-full rounded border border-slate-300 bg-white px-3 py-2 text-sm focus:border-teal-700 focus:outline-none"
                  >
                    {categories.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="space-y-1 text-xs font-medium text-slate-700">
                  <span>Item name</span>
                  <input
                    required
                    minLength={2}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="Signature Dish"
                    className="w-full rounded border border-slate-300 px-3 py-2 text-sm focus:border-teal-700 focus:outline-none"
                  />
                </label>
                <label className="space-y-1 text-xs font-medium text-slate-700">
                  <span>{priceLabel}</span>
                  <input
                    required
                    inputMode={minorUnits === 0 ? 'numeric' : 'decimal'}
                    value={priceInput}
                    onChange={(e) => setPriceInput(e.target.value)}
                    placeholder={pricePlaceholder}
                    className="w-full rounded border border-slate-300 px-3 py-2 font-mono text-sm tabular-nums focus:border-teal-700 focus:outline-none"
                  />
                </label>
                <label className="space-y-1 text-xs font-medium text-slate-700">
                  <span>{taxLabel} rate (%)</span>
                  <input
                    type="number"
                    min={0}
                    max={100}
                    step="0.01"
                    value={taxRateInput}
                    onChange={(e) => setTaxRateInput(e.target.value)}
                    className="w-full rounded border border-slate-300 bg-white px-3 py-2 font-mono text-sm tabular-nums focus:border-teal-700 focus:outline-none"
                  />
                </label>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <label className="space-y-1 text-xs font-medium text-slate-700">
                  <span>Description (optional)</span>
                  <input
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    placeholder="Short description of ingredients or preparation"
                    className="w-full rounded border border-slate-300 px-3 py-2 text-sm focus:border-teal-700 focus:outline-none"
                  />
                </label>
                <label className="space-y-1 text-xs font-medium text-slate-700">
                  <span>Image URL (https:// optional)</span>
                  <input
                    value={imageUrl}
                    onChange={(e) => setImageUrl(e.target.value)}
                    placeholder="https://example.com/item.jpg"
                    className="w-full rounded border border-slate-300 px-3 py-2 text-sm focus:border-teal-700 focus:outline-none"
                  />
                </label>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3">
                <label className="inline-flex items-center gap-2 text-sm text-slate-800">
                  <input
                    type="checkbox"
                    checked={isVeg}
                    onChange={(e) => setIsVeg(e.target.checked)}
                    className="h-4 w-4 rounded border-slate-300 text-teal-700"
                  />
                  Vegetarian item
                </label>
                <button
                  type="submit"
                  disabled={busy}
                  className="inline-flex items-center gap-1.5 rounded-md bg-teal-700 px-4 py-2 text-xs font-semibold text-white hover:bg-teal-800 disabled:opacity-60"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Save item
                </button>
              </div>
            </>
          )}
          {error && <p className="text-xs font-medium text-red-700">{error}</p>}
          {notice && <p className="text-xs font-medium text-teal-800">{notice}</p>}
        </form>
      )}

      {!canManageMenu && (error || notice) && (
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

      {canManageMenu && editingItemId && (
        <form
          onSubmit={handleSaveItemEdit}
          className="space-y-4 border border-teal-700/40 bg-white p-5"
        >
          <div className="flex items-center justify-between gap-3 border-b border-slate-200 pb-3">
            <h3 className="text-sm font-semibold text-slate-900">Edit menu item</h3>
            <button
              type="button"
              onClick={() => setEditingItemId(null)}
              className="inline-flex items-center gap-1 text-xs font-medium text-slate-600 hover:text-slate-900"
            >
              <X className="h-3.5 w-3.5" />
              Cancel
            </button>
          </div>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <label className="space-y-1 text-xs font-medium text-slate-700">
              <span>Category</span>
              <select
                value={editCategoryId}
                onChange={(e) => setEditCategoryId(e.target.value)}
                className="w-full rounded border border-slate-300 bg-white px-3 py-2 text-sm focus:border-teal-700 focus:outline-none"
              >
                {categories.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="space-y-1 text-xs font-medium text-slate-700">
              <span>Item name</span>
              <input
                required
                minLength={2}
                value={editName}
                onChange={(e) => setEditName(e.target.value)}
                className="w-full rounded border border-slate-300 px-3 py-2 text-sm focus:border-teal-700 focus:outline-none"
              />
            </label>
            <label className="space-y-1 text-xs font-medium text-slate-700">
              <span>{priceLabel}</span>
              <input
                required
                inputMode={minorUnits === 0 ? 'numeric' : 'decimal'}
                value={editPriceInput}
                onChange={(e) => setEditPriceInput(e.target.value)}
                className="w-full rounded border border-slate-300 px-3 py-2 font-mono text-sm tabular-nums focus:border-teal-700 focus:outline-none"
              />
            </label>
            <label className="space-y-1 text-xs font-medium text-slate-700">
              <span>{taxLabel} rate (%)</span>
              <input
                type="number"
                min={0}
                max={100}
                step="0.01"
                value={editTaxRateInput}
                onChange={(e) => setEditTaxRateInput(e.target.value)}
                className="w-full rounded border border-slate-300 bg-white px-3 py-2 font-mono text-sm tabular-nums focus:border-teal-700 focus:outline-none"
              />
            </label>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="space-y-1 text-xs font-medium text-slate-700">
              <span>Description (optional)</span>
              <input
                value={editDescription}
                onChange={(e) => setEditDescription(e.target.value)}
                className="w-full rounded border border-slate-300 px-3 py-2 text-sm focus:border-teal-700 focus:outline-none"
              />
            </label>
            <label className="space-y-1 text-xs font-medium text-slate-700">
              <span>Image URL (https:// optional)</span>
              <input
                value={editImageUrl}
                onChange={(e) => setEditImageUrl(e.target.value)}
                className="w-full rounded border border-slate-300 px-3 py-2 text-sm focus:border-teal-700 focus:outline-none"
              />
            </label>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <label className="inline-flex items-center gap-2 text-sm text-slate-800">
              <input
                type="checkbox"
                checked={editIsVeg}
                onChange={(e) => setEditIsVeg(e.target.checked)}
                className="h-4 w-4 rounded border-slate-300 text-teal-700"
              />
              Vegetarian item
            </label>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setEditingItemId(null)}
                className="rounded-md border border-slate-300 px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={busy}
                className="rounded-md bg-teal-700 px-4 py-2 text-xs font-semibold text-white hover:bg-teal-800 disabled:opacity-60"
              >
                Save changes
              </button>
            </div>
          </div>
        </form>
      )}

      <section className="border border-slate-200 bg-white">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-6 py-4">
          <div>
            <h3 className="text-base font-semibold text-slate-900">Menu catalog</h3>
            {canManageMenu && (filterCategory !== 'all' || filterDiet !== 'all') && (
              <p className="text-xs text-slate-500">
                Clear filters to reorder item display sequence.
              </p>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={filterCategory}
              onChange={(e) => setFilterCategory(e.target.value)}
              className="rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-700"
            >
              <option value="all">All categories</option>
              {categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
            <div className="flex gap-1 rounded-md bg-slate-100 p-0.5">
              {(['all', 'veg', 'nonveg'] as const).map((diet) => (
                <button
                  key={diet}
                  type="button"
                  onClick={() => setFilterDiet(diet)}
                  className={`rounded px-2.5 py-1 text-xs font-medium whitespace-nowrap ${
                    filterDiet === diet ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
                  }`}
                >
                  {diet === 'all' ? 'All' : diet === 'veg' ? 'Veg' : 'Non-veg'}
                </button>
              ))}
            </div>
          </div>
        </div>

        {filteredItems.length === 0 ? (
          <div className="p-6 text-sm text-slate-500">
            {items.length === 0
              ? 'No menu items yet. Add your first dish above once a category exists.'
              : 'No menu items match the current filter.'}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-slate-200 text-xs text-slate-500">
                  <th className="px-6 py-3 font-medium">Item</th>
                  <th className="px-6 py-3 font-medium">Category</th>
                  <th className="px-6 py-3 font-medium">Diet</th>
                  <th className="px-6 py-3 text-right font-medium">Price</th>
                  <th className="px-6 py-3 font-medium">Availability</th>
                  <th className="px-6 py-3 text-right font-medium">
                    {canManageMenu ? 'Actions' : 'Options'}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredItems.map((item, idx) => {
                  const catName = categories.find((c) => c.id === item.categoryId)?.name ?? '—';
                  const isOptionsOpen = optionsItemId === item.id;
                  return (
                    <Fragment key={item.id}>
                      <tr className={isOptionsOpen ? 'bg-slate-50' : 'hover:bg-slate-50'}>
                        <td className="px-6 py-3">
                          <div className="flex items-center gap-3">
                            <MenuItemImage
                              src={item.imageUrl}
                              alt={item.name}
                              className="h-10 w-10"
                            />
                            <div className="min-w-0">
                              <p className="font-medium text-slate-900">{item.name}</p>
                              {item.description && (
                                <p className="max-w-xs truncate text-xs text-slate-500">
                                  {item.description}
                                </p>
                              )}
                            </div>
                          </div>
                        </td>
                        <td className="px-6 py-3 text-xs text-slate-600">{catName}</td>
                        <td className="px-6 py-3 text-xs text-slate-700">
                          {item.isVeg ? 'Veg' : 'Non-veg'}
                        </td>
                        <td className="px-6 py-3 text-right font-mono text-xs tabular-nums text-slate-900">
                          {formatMoney(item.pricePaise, currencyCode)}
                          <span className="ml-1 text-slate-400">
                            · {formatTaxRateBps(item.taxRateBps)} {taxLabel}
                            {taxInclusive && item.taxRateBps > 0 ? ' incl.' : ''}
                          </span>
                        </td>
                        <td className="px-6 py-3">
                          <button
                            type="button"
                            disabled={busy || !canToggleStock}
                            onClick={() => void handleToggleAvailability(item)}
                            className={`rounded border px-2.5 py-1 text-xs font-medium whitespace-nowrap disabled:opacity-60 ${
                              item.isAvailable
                                ? 'border-teal-700/30 bg-teal-50 text-teal-800 hover:bg-teal-100'
                                : 'border-amber-700/30 bg-amber-50 text-amber-800 hover:bg-amber-100'
                            }`}
                          >
                            {item.isAvailable ? 'Available' : 'Sold out'}
                          </button>
                        </td>
                        <td className="px-6 py-3">
                          <div className="flex items-center justify-end gap-1.5">
                            <button
                              type="button"
                              onClick={() => setOptionsItemId(isOptionsOpen ? null : item.id)}
                              className={`inline-flex items-center gap-1 rounded border px-2.5 py-1.5 text-xs font-medium whitespace-nowrap ${
                                isOptionsOpen
                                  ? 'border-teal-700 bg-teal-50 text-teal-900'
                                  : 'border-slate-200 text-slate-700 hover:bg-slate-100'
                              }`}
                            >
                              <SlidersHorizontal className="h-3.5 w-3.5" />
                              Options
                            </button>
                            {canManageMenu && (
                              <>
                                <button
                                  type="button"
                                  disabled={!canReorder || idx === 0 || busy}
                                  onClick={() => void handleReorderItems(idx, -1)}
                                  aria-label={`Move ${item.name} up`}
                                  className="inline-flex h-8 w-8 items-center justify-center rounded border border-slate-200 text-slate-600 hover:bg-slate-100 disabled:opacity-40"
                                >
                                  <ArrowUp className="h-3.5 w-3.5" />
                                </button>
                                <button
                                  type="button"
                                  disabled={!canReorder || idx === filteredItems.length - 1 || busy}
                                  onClick={() => void handleReorderItems(idx, 1)}
                                  aria-label={`Move ${item.name} down`}
                                  className="inline-flex h-8 w-8 items-center justify-center rounded border border-slate-200 text-slate-600 hover:bg-slate-100 disabled:opacity-40"
                                >
                                  <ArrowDown className="h-3.5 w-3.5" />
                                </button>
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => startEditItem(item)}
                                  aria-label={`Edit ${item.name}`}
                                  className="inline-flex h-8 w-8 items-center justify-center rounded border border-slate-200 text-slate-600 hover:bg-slate-100 disabled:opacity-40"
                                >
                                  <Pencil className="h-3.5 w-3.5" />
                                </button>
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => void handleArchive(item)}
                                  className="inline-flex items-center gap-1 rounded border border-slate-200 px-2.5 py-1.5 text-xs text-slate-600 hover:bg-red-50 hover:text-red-700 whitespace-nowrap"
                                >
                                  <Archive className="h-3.5 w-3.5" />
                                  Archive
                                </button>
                              </>
                            )}
                          </div>
                        </td>
                      </tr>
                      {isOptionsOpen && (
                        <tr>
                          <td colSpan={6} className="p-0">
                            <MenuItemOptionsPanel
                              item={item}
                              currencyCode={currencyCode}
                              canManageMenu={canManageMenu}
                              onClose={() => setOptionsItemId(null)}
                            />
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
