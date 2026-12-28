import { AppError } from '../../middleware/errorHandler.ts';
import { formatEstimatedReadyTime } from '../../../shared/datetime.ts';
import { computeGlobalOrderPricing } from '../../../shared/money.ts';
import type {
  CustomerCartQuoteDto,
  MenuItemDto,
  OrderAddonSnapshotDto,
  RestaurantProfileDto,
} from '../../../shared/types/contracts.ts';
import type { CartLineInput } from './store.ts';

export interface ResolvedVariantRow {
  id: string;
  tenantId: string;
  menuItemId: string;
  optionGroup: string | null;
  label: string;
  priceDeltaMinor: number;
  isAvailable: boolean;
  sortOrder: number;
}

export interface ResolvedAddonRow {
  id: string;
  tenantId: string;
  menuItemId: string;
  name: string;
  priceMinor: number;
  isAvailable: boolean;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export interface ComputedOrderPayload {
  quote: CustomerCartQuoteDto;
  splitTaxEvenly: boolean;
}

/**
 * Single authoritative server-side pricing calculator shared by MemoryStore and PostgresStore.
 * Never trusts client-submitted prices, totals, currencies, or tenant/table IDs.
 */
export function buildAuthoritativeOrderQuote(params: {
  tenant: RestaurantProfileDto;
  table: { id: string; tableCode: string };
  items: readonly CartLineInput[];
  menuItemMap: ReadonlyMap<string, MenuItemDto>;
  variantMap: ReadonlyMap<string, ResolvedVariantRow>;
  addonMap?: ReadonlyMap<string, ResolvedAddonRow>;
  nowIso: string;
}): ComputedOrderPayload {
  const { tenant, table, items, menuItemMap, variantMap, addonMap, nowIso } = params;

  if (!tenant.currencyCode) {
    throw new AppError(
      409,
      'CURRENCY_NOT_CONFIGURED',
      'This restaurant must configure an ISO 4217 currency before accepting orders.',
    );
  }

  if (items.length === 0) {
    throw new AppError(400, 'EMPTY_CART', 'Order must contain at least one menu item.');
  }

  const resolvedInputs: Array<{
    menuItemId: string;
    itemName: string;
    variantId: string | null;
    variantLabel: string | null;
    addons: OrderAddonSnapshotDto[];
    unitPriceMinor: number;
    taxRateBps: number;
    quantity: number;
    notes: string | null;
  }> = [];

  for (const line of items) {
    const cleanNotes = line.notes?.trim() || null;
    if (cleanNotes && !tenant.settings.allowOrderNotes) {
      throw new AppError(
        400,
        'ORDER_NOTES_DISABLED',
        'This restaurant is not currently accepting item notes.',
      );
    }

    const menuItem = menuItemMap.get(line.menuItemId);
    if (!menuItem || menuItem.tenantId !== tenant.id || menuItem.archivedAt !== null || !menuItem.isActive) {
      throw new AppError(404, 'MENU_ITEM_NOT_FOUND', 'One or more menu items are unavailable.');
    }
    if (!menuItem.isAvailable) {
      throw new AppError(
        409,
        'ITEM_UNAVAILABLE',
        `"${menuItem.name}" is currently sold out.`,
      );
    }

    let variantId: string | null = null;
    let variantLabel: string | null = null;
    let unitPriceMinor = menuItem.pricePaise;

    if (line.variantId) {
      const variant = variantMap.get(line.variantId);
      if (
        !variant ||
        variant.tenantId !== tenant.id ||
        variant.menuItemId !== menuItem.id
      ) {
        throw new AppError(404, 'VARIANT_NOT_FOUND', 'Selected item option could not be found.');
      }
      if (!variant.isAvailable) {
        throw new AppError(
          409,
          'ITEM_UNAVAILABLE',
          `"${menuItem.name} (${variant.label})" is currently unavailable.`,
        );
      }
      const adjusted = menuItem.pricePaise + variant.priceDeltaMinor;
      if (!Number.isSafeInteger(adjusted) || adjusted < 0) {
        throw new AppError(
          400,
          'INVALID_VARIANT_PRICE',
          'Selected option produces an invalid item price.',
        );
      }
      variantId = variant.id;
      variantLabel = variant.label;
      unitPriceMinor = adjusted;
    }

    const addons: OrderAddonSnapshotDto[] = [];
    const uniqueAddonIds = [...new Set(line.addonIds ?? [])];
    for (const addonId of uniqueAddonIds) {
      const addon = addonMap?.get(addonId);
      if (
        !addon ||
        addon.tenantId !== tenant.id ||
        addon.menuItemId !== menuItem.id
      ) {
        throw new AppError(404, 'ADDON_NOT_FOUND', 'Selected add-on could not be found.');
      }
      if (!addon.isAvailable) {
        throw new AppError(
          409,
          'ITEM_UNAVAILABLE',
          `"${addon.name}" is currently unavailable for "${menuItem.name}".`,
        );
      }
      const nextUnit = unitPriceMinor + addon.priceMinor;
      if (!Number.isSafeInteger(nextUnit) || nextUnit < 0 || nextUnit > 100_000_000) {
        throw new AppError(
          400,
          'INVALID_ADDON_PRICE',
          'Selected add-ons produce an invalid item price.',
        );
      }
      unitPriceMinor = nextUnit;
      addons.push({
        addonId: addon.id,
        name: addon.name,
        priceMinor: addon.priceMinor,
      });
    }

    resolvedInputs.push({
      menuItemId: menuItem.id,
      itemName: menuItem.name,
      variantId,
      variantLabel,
      addons,
      unitPriceMinor,
      taxRateBps: menuItem.taxRateBps,
      quantity: line.quantity,
      notes: cleanNotes,
    });
  }

  const splitTaxEvenly =
    (tenant.countryCode === 'IN' && tenant.taxName?.toUpperCase() === 'GST') ||
    tenant.currencyCode === 'INR';

  const pricing = computeGlobalOrderPricing(
    resolvedInputs.map((r) => ({
      unitPriceMinor: r.unitPriceMinor,
      quantity: r.quantity,
      taxRateBps: r.taxRateBps,
    })),
    {
      currencyCode: tenant.currencyCode,
      taxInclusive: tenant.taxInclusive,
      splitTaxEvenly,
    },
  );

  const estimatedReadyTime = tenant.settings.showEstimatedPrepTime
    ? formatEstimatedReadyTime(tenant.settings.defaultPrepMinutes, nowIso, tenant.timeZone) || null
    : null;

  return {
    splitTaxEvenly,
    quote: {
      restaurantId: tenant.id,
      tableId: table.id,
      tableCode: table.tableCode,
      currencyCode: tenant.currencyCode,
      timeZone: tenant.timeZone,
      taxName: tenant.taxName,
      taxInclusive: tenant.taxInclusive,
      netSubtotalMinor: pricing.netSubtotalMinor,
      totalTaxMinor: pricing.totalTaxMinor,
      primaryTaxMinor: pricing.primaryTaxMinor,
      secondaryTaxMinor: pricing.secondaryTaxMinor,
      totalMinor: pricing.totalMinor,
      defaultPrepMinutes: tenant.settings.defaultPrepMinutes,
      showEstimatedPrepTime: tenant.settings.showEstimatedPrepTime,
      estimatedReadyTime,
      lines: resolvedInputs.map((r, idx) => ({
        menuItemId: r.menuItemId,
        itemName: r.itemName,
        variantId: r.variantId,
        variantLabel: r.variantLabel,
        addons: r.addons,
        unitPriceMinor: r.unitPriceMinor,
        taxRateBps: r.taxRateBps,
        quantity: r.quantity,
        lineNetMinor: pricing.lines[idx].lineNetMinor,
        lineTaxMinor: pricing.lines[idx].lineTaxMinor,
        lineTotalMinor: pricing.lines[idx].lineTotalMinor,
        notes: r.notes,
      })),
    },
  };
}
