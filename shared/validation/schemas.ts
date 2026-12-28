import { z } from 'zod';
import {
  DEVICE_HEALTH_STATUSES,
  ORDER_STATUSES,
  PRINT_BRIDGE_PLATFORMS,
  PRINT_JOB_STATUSES,
  PRINTER_DRIVER_PROTOCOLS,
  PRINTER_TRANSPORTS,
  ROLE_KEYS,
} from '../constants/domain.ts';
import {
  getCountryByCode,
  isSupportedCountryCode,
  isSupportedCurrencyCode,
  isValidIanaTimeZone,
  normalizePhoneToE164,
} from '../constants/worldwide.ts';

export const uuidSchema = z.string().uuid();

export const slugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(3, 'Restaurant identifier must be at least 3 characters')
  .max(48, 'Restaurant identifier must be at most 48 characters')
  .regex(/^[a-z0-9-]+$/, 'Use lowercase letters, numbers, and hyphens only');

export const countryCodeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .refine(isSupportedCountryCode, 'Select a supported country (ISO 3166-1 alpha-2 code)');

export const currencyCodeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .refine(isSupportedCurrencyCode, 'Select a supported ISO 4217 currency code');

export const timeZoneSchema = z
  .string()
  .trim()
  .min(2)
  .max(64)
  .refine(isValidIanaTimeZone, 'Select a valid IANA time zone identifier');

export const gstinSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/, 'Enter a valid 15-character GSTIN');

/**
 * International E.164 phone validator & normalizer.
 * Accepts numbers with a "+" country dialing prefix (or "00" IDD prefix) and optional
 * spaces, hyphens, parentheses, or dots; outputs strict E.164 (+<country><subscriber>).
 */
export const internationalPhoneSchema = z
  .string()
  .trim()
  .transform((val, ctx) => {
    const normalized = normalizePhoneToE164(val);
    if (!normalized) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Enter a valid international phone number including country code (e.g. +14155550199)',
      });
      return z.NEVER;
    }
    return normalized;
  });

export const postalCodeSchema = z
  .string()
  .trim()
  .min(2, 'Postal code is too short')
  .max(20, 'Postal code is too long')
  .regex(/^[A-Za-z0-9\s-]+$/, 'Use letters, numbers, spaces, or hyphens only');

export const taxNameSchema = z
  .string()
  .trim()
  .min(1, 'Enter a tax name (e.g. VAT, Sales Tax, GST)')
  .max(40, 'Tax name must be at most 40 characters');

export const taxIdSchema = z
  .string()
  .trim()
  .min(2, 'Tax identification number is too short')
  .max(40, 'Tax identification number is too long')
  .regex(/^[A-Za-z0-9\s./-]+$/, 'Tax ID contains unsupported characters');

export const safeImageUrlSchema = z
  .string()
  .trim()
  .max(500)
  .refine((val) => {
    if (!val) return true;
    try {
      const parsed = new URL(val);
      return parsed.protocol === 'https:' || parsed.protocol === 'http:';
    } catch {
      return false;
    }
  }, 'Image URL must use http:// or https://');

export const restaurantSettingsSchema = z.object({
  allowOrderNotes: z.boolean().default(true),
  showEstimatedPrepTime: z.boolean().default(true),
  defaultPrepMinutes: z.number().int().min(5).max(180).default(20),
  prepaidOnly: z.literal(true).default(true),
  dineInTagline: z.string().trim().max(140).optional(),
});

export type RestaurantSettings = z.infer<typeof restaurantSettingsSchema>;

export const passwordSchema = z
  .string()
  .min(10, 'Password must be at least 10 characters')
  .max(128, 'Password must be at most 128 characters')
  .refine((val) => /[a-z]/.test(val), 'Password must include a lowercase letter')
  .refine((val) => /[A-Z]/.test(val), 'Password must include an uppercase letter')
  .refine((val) => /\d/.test(val), 'Password must include a number');

export const tenantRoleSchema = z.enum(ROLE_KEYS).refine((r) => r !== 'SUPER_ADMIN', {
  message: 'Super Admin cannot be assigned at restaurant level',
});

function validateCountryPostal(
  countryCode: string | null | undefined,
  postalCode: string | null | undefined,
  ctx: z.RefinementCtx,
): void {
  if (!countryCode || !postalCode) return;
  const country = getCountryByCode(countryCode);
  if (!country?.addressFormat.postalPattern) return;
  if (!country.addressFormat.postalPattern.test(postalCode.trim())) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['postalCode'],
      message: country.addressFormat.postalFormatHint
        ? `Enter a valid ${country.addressFormat.postalLabel} (${country.addressFormat.postalFormatHint})`
        : `Enter a valid ${country.addressFormat.postalLabel} for ${country.name}`,
    });
  }
}

export const onboardRestaurantSchema = z
  .object({
    slug: slugSchema,
    legalName: z.string().trim().min(2).max(140),
    displayName: z.string().trim().min(2).max(100),
    ownerName: z.string().trim().min(2).max(100),
    ownerEmail: z.string().trim().email().max(160),
    ownerPassword: passwordSchema,
    countryCode: countryCodeSchema.optional(),
    currencyCode: currencyCodeSchema.optional(),
    timeZone: timeZoneSchema.optional(),
    contactPhone: internationalPhoneSchema.optional(),
    addressLine: z.string().trim().min(2).max(240).optional(),
    addressLine2: z.string().trim().min(1).max(240).optional(),
    city: z.string().trim().min(2).max(80).optional(),
    state: z.string().trim().min(2).max(80).optional(),
    postalCode: postalCodeSchema.optional(),
    taxRegistered: z.boolean().optional(),
    taxName: taxNameSchema.nullable().optional(),
    taxId: taxIdSchema.nullable().optional(),
    taxInclusive: z.boolean().default(false),
    gstRegistered: z.boolean().optional(),
    gstin: gstinSchema.nullable().optional(),
    defaultTaxRateBps: z.number().int().min(0).max(10000).default(0),
  })
  .superRefine((data, ctx) => {
    validateCountryPostal(data.countryCode, data.postalCode, ctx);
  });

export const updateRestaurantProfileSchema = z
  .object({
    legalName: z.string().trim().min(2).max(140).optional(),
    displayName: z.string().trim().min(2).max(100).optional(),
    countryCode: countryCodeSchema.nullable().optional(),
    currencyCode: currencyCodeSchema.nullable().optional(),
    timeZone: timeZoneSchema.nullable().optional(),
    contactEmail: z.string().trim().email().max(160).nullable().optional(),
    contactPhone: internationalPhoneSchema.nullable().optional(),
    addressLine: z.string().trim().min(2).max(240).nullable().optional(),
    addressLine2: z.string().trim().min(1).max(240).nullable().optional(),
    city: z.string().trim().min(2).max(80).nullable().optional(),
    state: z.string().trim().min(2).max(80).nullable().optional(),
    postalCode: postalCodeSchema.nullable().optional(),
    taxRegistered: z.boolean().optional(),
    taxName: taxNameSchema.nullable().optional(),
    taxId: taxIdSchema.nullable().optional(),
    taxInclusive: z.boolean().optional(),
    gstRegistered: z.boolean().optional(),
    gstin: gstinSchema.nullable().optional(),
    defaultTaxRateBps: z.number().int().min(0).max(10000).optional(),
    settings: restaurantSettingsSchema.partial().optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    validateCountryPostal(data.countryCode, data.postalCode, ctx);
  });

export const updateRestaurantStatusSchema = z
  .object({
    isActive: z.boolean(),
    reason: z.string().trim().max(240).optional(),
  })
  .strict();

export const createCategorySchema = z
  .object({
    name: z.string().trim().min(2).max(80),
    description: z.string().trim().max(240).nullable().optional(),
    sortOrder: z.number().int().min(0).max(10000).default(0),
    isActive: z.boolean().default(true),
  })
  .strict();

export const updateCategorySchema = z
  .object({
    name: z.string().trim().min(2).max(80).optional(),
    description: z.string().trim().max(240).nullable().optional(),
    sortOrder: z.number().int().min(0).max(10000).optional(),
    isActive: z.boolean().optional(),
  })
  .strict();

export const reorderIdsSchema = z
  .object({
    orderedIds: z.array(uuidSchema).min(1).max(200),
  })
  .strict();

export const createMenuItemSchema = z
  .object({
    categoryId: uuidSchema,
    name: z.string().trim().min(2).max(120),
    description: z.string().trim().max(400).nullable().optional(),
    pricePaise: z.number().int().min(1).max(100_000_000),
    taxRateBps: z.number().int().min(0).max(10000).default(0),
    imageUrl: safeImageUrlSchema.nullable().optional(),
    isVeg: z.boolean().default(true),
    isAvailable: z.boolean().default(true),
    sortOrder: z.number().int().min(0).max(10000).default(0),
  })
  .strict();

export const updateMenuItemSchema = z
  .object({
    categoryId: uuidSchema.optional(),
    name: z.string().trim().min(2).max(120).optional(),
    description: z.string().trim().max(400).nullable().optional(),
    pricePaise: z.number().int().min(1).max(100_000_000).optional(),
    taxRateBps: z.number().int().min(0).max(10000).optional(),
    imageUrl: safeImageUrlSchema.nullable().optional(),
    isVeg: z.boolean().optional(),
    isAvailable: z.boolean().optional(),
    sortOrder: z.number().int().min(0).max(10000).optional(),
  })
  .strict();

export const toggleAvailabilitySchema = z
  .object({
    isAvailable: z.boolean(),
  })
  .strict();

export const createTableSchema = z
  .object({
    tableCode: z
      .string()
      .trim()
      .min(1)
      .max(24)
      .regex(/^[A-Za-z0-9-]+$/, 'Table code may only contain letters, numbers, and hyphens'),
    displayName: z.string().trim().min(1).max(60),
    seatingCapacity: z.number().int().min(1).max(40).default(4),
  })
  .strict();

export const updateTableSchema = z
  .object({
    displayName: z.string().trim().min(1).max(60).optional(),
    seatingCapacity: z.number().int().min(1).max(40).optional(),
    isActive: z.boolean().optional(),
  })
  .strict();

export const createOrderRequestSchema = z.object({
  // Notice: client sends itemId + quantity ONLY; prices/taxes are ALWAYS recomputed server-side.
  items: z
    .array(
      z.object({
        menuItemId: uuidSchema,
        variantId: uuidSchema.optional(),
        quantity: z.number().int().min(1).max(100),
        notes: z.string().max(180).optional(),
      }),
    )
    .min(1)
    .max(50),
  customerName: z.string().trim().min(1).max(80).optional(),
  customerPhone: internationalPhoneSchema.optional(),
});

export type CreateOrderRequest = z.infer<typeof createOrderRequestSchema>;

export const updateOrderStatusSchema = z
  .object({
    nextStatus: z.enum(ORDER_STATUSES),
    reason: z.string().trim().max(240).optional(),
  })
  .strict();

export const createVariantSchema = z
  .object({
    optionGroup: z.string().trim().max(48).nullable().optional(),
    label: z.string().trim().min(1, 'Variant label is required').max(64),
    priceDeltaMinor: z.number().int().min(-10_000_000).max(100_000_000).default(0),
    isAvailable: z.boolean().default(true),
    sortOrder: z.number().int().min(0).max(10000).default(0),
  })
  .strict();

export const updateVariantSchema = z
  .object({
    optionGroup: z.string().trim().max(48).nullable().optional(),
    label: z.string().trim().min(1, 'Variant label is required').max(64).optional(),
    priceDeltaMinor: z.number().int().min(-10_000_000).max(100_000_000).optional(),
    isAvailable: z.boolean().optional(),
    sortOrder: z.number().int().min(0).max(10000).optional(),
  })
  .strict();

export const createAddonSchema = z
  .object({
    name: z.string().trim().min(1, 'Add-on name is required').max(80),
    priceMinor: z.number().int().min(0).max(100_000_000).default(0),
    isAvailable: z.boolean().default(true),
    sortOrder: z.number().int().min(0).max(10000).default(0),
  })
  .strict();

export const updateAddonSchema = z
  .object({
    name: z.string().trim().min(1, 'Add-on name is required').max(80).optional(),
    priceMinor: z.number().int().min(0).max(100_000_000).optional(),
    isAvailable: z.boolean().optional(),
    sortOrder: z.number().int().min(0).max(10000).optional(),
  })
  .strict();

export const assignOrderSchema = z.object({
  staffMembershipId: uuidSchema,
});

export const registerPrinterSchema = z.object({
  name: z.string().trim().min(2).max(80),
  transport: z.enum(PRINTER_TRANSPORTS),
  endpointHint: z.string().trim().min(1).max(160),
  paperWidthMm: z.union([z.literal(58), z.literal(80)]).default(80),
  bridgeDeviceId: uuidSchema,
});

export const inviteStaffSchema = z
  .object({
    email: z.string().trim().email().max(160),
    fullName: z.string().trim().min(2).max(100),
    role: tenantRoleSchema,
    expiresInHours: z.number().int().min(1).max(168).default(48),
  })
  .strict();

export const acceptInviteSchema = z
  .object({
    token: z.string().trim().min(24).max(128),
    fullName: z.string().trim().min(2).max(100).optional(),
    password: passwordSchema,
  })
  .strict();

export const updateStaffRoleSchema = z
  .object({
    role: tenantRoleSchema,
  })
  .strict();

export const updateStaffStatusSchema = z
  .object({
    isActive: z.boolean(),
  })
  .strict();

export const loginSchema = z
  .object({
    email: z.string().trim().email().max(160),
    password: z.string().min(1).max(128),
    tenantSlug: slugSchema.optional(),
  })
  .strict();

export const forgotPasswordSchema = z
  .object({
    email: z.string().trim().email().max(160),
  })
  .strict();

export const resetPasswordSchema = z
  .object({
    token: z.string().trim().min(24).max(128),
    newPassword: passwordSchema,
  })
  .strict();

export const changePasswordSchema = z
  .object({
    currentPassword: z.string().min(1).max(128),
    newPassword: passwordSchema,
  })
  .strict();

export const qrTokenPayloadSchema = z.object({
  kid: z.string().min(1).max(16),
  tenantId: uuidSchema,
  tableId: uuidSchema,
  qrVersion: z.number().int().min(1),
  issuedAt: z.number().int().positive(),
});

export type QrTokenPayload = z.infer<typeof qrTokenPayloadSchema>;

/**
 * Step 4A — Strict customer cart & order schemas.
 * Uses `.strict()` so any client-submitted `unitPricePaise`, `price`, `totalPaise`,
 * `tenantId`, `tableId`, `status`, or `currencyCode` is rejected with HTTP 400.
 */
export const cartLineInputSchema = z
  .object({
    menuItemId: uuidSchema,
    variantId: uuidSchema.nullable().optional(),
    addonIds: z.array(uuidSchema).max(20).optional(),
    quantity: z.number().int().min(1).max(100),
    notes: z
      .string()
      .trim()
      .max(240, 'Item note must be at most 240 characters')
      .optional(),
  })
  .strict();

export const publicCartQuoteSchema = z
  .object({
    items: z.array(cartLineInputSchema).min(1, 'Cart must contain at least one item').max(50),
  })
  .strict();

export const orderIdempotencyKeySchema = z
  .string()
  .trim()
  .min(8, 'Idempotency key is too short')
  .max(128, 'Idempotency key is too long')
  .regex(/^[A-Za-z0-9_.:-]+$/, 'Idempotency key contains unsupported characters');

export const createPublicQrOrderSchema = z
  .object({
    idempotencyKey: orderIdempotencyKeySchema,
    customerName: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .optional(),
    customerPhone: internationalPhoneSchema.optional(),
    items: z.array(cartLineInputSchema).min(1, 'Order must contain at least one item').max(50),
  })
  .strict();

const isoDateFilterSchema = z
  .string()
  .trim()
  .refine((val) => !Number.isNaN(Date.parse(val)), 'Enter a valid ISO date or timestamp');

export const orderListQuerySchema = z.object({
  status: z.enum(ORDER_STATUSES).optional(),
  search: z.string().trim().max(64).optional(),
  tableId: uuidSchema.optional(),
  fromDate: isoDateFilterSchema.optional(),
  toDate: isoDateFilterSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

// Phase 5 & 5B — Strict payment request schemas (reject any client-supplied status/amount/currency/secrets!)
export const paymentProviderCodeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9_]{2,32}$/, 'Invalid payment provider code');

export const createPaymentSessionSchema = z
  .object({
    provider: paymentProviderCodeSchema.optional(),
  })
  .strict();

export const verifyPaymentRequestSchema = z
  .object({
    sessionResult: z.string().trim().min(1).max(4096).optional(),
  })
  .strict();

export const updateTenantPaymentSettingsSchema = z
  .object({
    preferredProvider: paymentProviderCodeSchema.nullable().optional(),
    enabledProviders: z.array(paymentProviderCodeSchema).max(10).optional(),
  })
  .strict();

export const paymentStatusFilterSchema = z.enum([
  'PENDING',
  'PAID',
  'FAILED',
  'EXPIRED',
  'REFUND_PENDING',
  'REFUNDED',
]);

export const paymentListQuerySchema = z.object({
  status: paymentStatusFilterSchema.optional(),
  orderId: uuidSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export const cashfreeWebhookEnvelopeSchema = z.object({
  type: z.string().min(1).max(80),
  event_time: z.string().optional(),
  data: z
    .object({
      order: z
        .object({
          order_id: z.string().min(1).max(128).optional(),
          order_amount: z.union([z.number(), z.string()]).optional(),
          order_currency: z.string().min(3).max(3).optional(),
          order_status: z.string().max(64).optional(),
        })
        .passthrough()
        .optional(),
      payment: z
        .object({
          cf_payment_id: z.union([z.string(), z.number()]).optional(),
          payment_status: z.string().max(64).optional(),
          payment_amount: z.union([z.number(), z.string()]).optional(),
          payment_currency: z.string().min(3).max(3).optional(),
          payment_group: z.string().max(64).optional(),
          payment_method: z.unknown().optional(),
          payment_message: z.string().max(300).optional(),
        })
        .passthrough()
        .optional(),
    })
    .passthrough()
    .optional(),
});

// Phase 6A — Strict KDS query & action schemas (reject client tenantId, status, timestamps, payment fields)
export const kdsListQuerySchema = z
  .object({
    stage: z.enum(['ALL', 'NEW', 'ACCEPTED', 'PREPARING', 'READY']).default('ALL'),
    includeReady: z
      .enum(['true', 'false'])
      .optional()
      .transform((v) => v !== 'false'),
    limit: z.coerce.number().int().min(1).max(100).default(60),
  })
  .strict();

export const kdsTicketActionSchema = z
  .object({
    action: z.enum(['ACCEPT', 'START_PREPARING', 'MARK_READY']),
    expectedVersion: z.number().int().min(1).optional(),
    reason: z.string().trim().max(240).optional(),
  })
  .strict();

// Phase 6B — Strict Local Print Bridge & Kitchen Printing schemas.
// Uses `.strict()` so client-supplied tenantId, status, paymentStatus, secrets, or tokens are rejected.
const endpointHintSchema = z
  .string()
  .trim()
  .min(1, 'Enter a local device path, printer name, LAN IP:port, or Bluetooth identifier')
  .max(160)
  .refine(
    (val) => !/(password|secret|token|api[_-]?key|bearer)/i.test(val) && !/[\r\n]/.test(val),
    'Endpoint hint must not contain credentials or line breaks',
  );

export const registerPrintBridgeSchema = z
  .object({
    deviceName: z.string().trim().min(2).max(80),
    osPlatform: z.enum(PRINT_BRIDGE_PLATFORMS),
    agentVersion: z.string().trim().max(32).optional(),
    tokenTtlDays: z.number().int().min(1).max(365).default(90),
  })
  .strict();

export const rotatePrintBridgeTokenSchema = z
  .object({
    tokenTtlDays: z.number().int().min(1).max(365).default(90),
  })
  .strict();

export const createPrinterSchema = z
  .object({
    bridgeDeviceId: uuidSchema,
    name: z.string().trim().min(2).max(80),
    transport: z.enum(PRINTER_TRANSPORTS),
    driverProtocol: z.enum(PRINTER_DRIVER_PROTOCOLS).default('ESCPOS'),
    endpointHint: endpointHintSchema,
    paperWidthMm: z.union([z.literal(58), z.literal(80)]).default(80),
    locale: z.string().trim().min(2).max(20).nullable().optional(),
    copies: z.number().int().min(1).max(5).default(1),
    isDefaultKitchen: z.boolean().default(false),
    isActive: z.boolean().default(true),
  })
  .strict();

export const updatePrinterSchema = z
  .object({
    bridgeDeviceId: uuidSchema.optional(),
    name: z.string().trim().min(2).max(80).optional(),
    transport: z.enum(PRINTER_TRANSPORTS).optional(),
    driverProtocol: z.enum(PRINTER_DRIVER_PROTOCOLS).optional(),
    endpointHint: endpointHintSchema.optional(),
    paperWidthMm: z.union([z.literal(58), z.literal(80)]).optional(),
    locale: z.string().trim().min(2).max(20).nullable().optional(),
    copies: z.number().int().min(1).max(5).optional(),
    isDefaultKitchen: z.boolean().optional(),
    isActive: z.boolean().optional(),
  })
  .strict();

export const createReprintJobSchema = z
  .object({
    orderId: uuidSchema,
    printerId: uuidSchema.optional(),
    idempotencyKey: orderIdempotencyKeySchema.optional(),
    reason: z.string().trim().max(240).optional(),
  })
  .strict();

export const printJobListQuerySchema = z
  .object({
    status: z.enum(PRINT_JOB_STATUSES).optional(),
    printerId: uuidSchema.optional(),
    orderId: uuidSchema.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict();

export const cancelPrintJobSchema = z
  .object({
    reason: z.string().trim().max(240).optional(),
  })
  .strict();

export const bridgeHealthReportSchema = z
  .object({
    agentVersion: z.string().trim().max(32).optional(),
    status: z.enum(DEVICE_HEALTH_STATUSES),
    details: z
      .record(z.string().max(48), z.union([z.string().max(120), z.number().finite(), z.boolean(), z.null()]))
      .optional(),
    printers: z
      .array(
        z
          .object({
            printerId: uuidSchema,
            status: z.enum(DEVICE_HEALTH_STATUSES),
            errorMessage: z.string().trim().max(240).nullable().optional(),
          })
          .strict(),
      )
      .max(25)
      .optional(),
  })
  .strict();

export const bridgeClaimJobsSchema = z
  .object({
    maxJobs: z.number().int().min(1).max(10).default(5),
  })
  .strict();

export const bridgeAckJobSchema = z
  .object({
    outcome: z.enum(['PRINTED', 'FAILED']),
    errorMessage: z.string().trim().max(240).optional(),
    retryable: z.boolean().optional(),
    driverStatus: z.string().trim().max(64).optional(),
  })
  .strict();
