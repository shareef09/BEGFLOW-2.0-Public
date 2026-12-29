import type {
  BackupStorageMode,
  DeviceHealthStatus,
  OrderStatus,
  PrintBridgePlatform,
  PrinterDriverProtocol,
  PrinterTransport,
  PrintJobStatus,
  PrintJobType,
  RoleKey,
} from '../constants/domain.ts';

export interface ApiSuccessEnvelope<T> {
  data: T;
  meta?: {
    requestId: string;
    timestamp: string;
  };
}

export interface ApiErrorEnvelope {
  error: {
    code: string;
    message: string;
    requestId: string;
    details?: unknown;
  };
}

export interface HealthReadinessResponse {
  service: string;
  phase: string;
  status: 'ok' | 'degraded';
  database: {
    configured: boolean;
    reachable: boolean;
    engine: 'postgresql';
    mode: 'postgresql' | 'not_configured';
    rlsVerification: 'ci_verified';
  };
  payments: {
    provider: 'cashfree' | 'multi_provider';
    mode: 'prepaid_only';
    configured: boolean;
    env?: 'SANDBOX' | 'PRODUCTION';
    supportedCurrencies?: readonly string[];
    providers?: Array<{
      provider: string;
      configured: boolean;
      integrationStatus: 'IMPLEMENTED_ADAPTER' | 'FOUNDATION_STUB';
    }>;
  };
  printers: {
    architecture: 'local_print_bridge';
    transports: readonly PrinterTransport[];
  };
  backups: {
    status: 'configured' | 'not_configured';
    configured: boolean;
    mode: BackupStorageMode;
    cloudProviderCommitted: false;
  };
  auth: {
    mechanism: 'http_only_secure_samesite_cookies';
    serverSideSessions: true;
    refreshTokenRotation: true;
    csrfProtection: true;
  };
}

export interface TenantSessionSummary {
  sessionId: string;
  userId: string;
  tenantId: string | null;
  role: RoleKey;
  csrfToken: string;
  expiresAt: string;
}

export interface OrderAddonSnapshotDto {
  addonId: string;
  name: string;
  priceMinor: number;
}

export interface OrderStatusHistoryDto {
  id: string;
  orderId: string;
  fromStatus: OrderStatus | null;
  toStatus: OrderStatus;
  actorMembershipId: string | null;
  actorType: 'CUSTOMER' | 'STAFF' | 'SYSTEM_WEBHOOK';
  reason: string | null;
  createdAt: string;
}

export interface OrderSummaryDto {
  id: string;
  tenantId: string;
  tableId: string;
  tableCode: string;
  tableDisplayName: string;
  orderNumber: string;
  status: OrderStatus;
  paymentStatus: OrderPaymentState;
  itemCount: number;
  subtotalPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  totalPaise: number;
  currency: string;
  createdAt: string;
}

export interface OrderItemDetailDto {
  id: string;
  menuItemId: string;
  itemName: string;
  variantLabel: string | null;
  addons: OrderAddonSnapshotDto[];
  unitPriceMinor: number;
  taxRateBps: number;
  quantity: number;
  lineNetMinor: number;
  lineTaxMinor: number;
  lineTotalMinor: number;
  notes: string | null;
}

export type OrderPaymentState =
  | 'NOT_INITIATED'
  | 'PENDING'
  | 'PAID'
  | 'FAILED'
  | 'EXPIRED'
  | 'REFUND_PENDING'
  | 'REFUNDED';

export interface OrderDetailDto extends OrderSummaryDto {
  tableCode: string;
  tableDisplayName: string;
  taxName: string | null;
  taxInclusive: boolean;
  timeZone: string | null;
  customerName: string | null;
  customerPhone: string | null;
  idempotencyKey: string;
  paymentStatus: OrderPaymentState;
  updatedAt: string;
  items: OrderItemDetailDto[];
  statusHistory: OrderStatusHistoryDto[];
}

export interface CustomerCartQuoteDto {
  restaurantId: string;
  tableId: string;
  tableCode: string;
  currencyCode: string;
  timeZone: string | null;
  taxName: string | null;
  taxInclusive: boolean;
  netSubtotalMinor: number;
  totalTaxMinor: number;
  primaryTaxMinor: number;
  secondaryTaxMinor: number;
  totalMinor: number;
  defaultPrepMinutes: number;
  showEstimatedPrepTime: boolean;
  estimatedReadyTime: string | null;
  lines: Array<{
    menuItemId: string;
    itemName: string;
    variantId: string | null;
    variantLabel: string | null;
    addons: OrderAddonSnapshotDto[];
    unitPriceMinor: number;
    taxRateBps: number;
    quantity: number;
    lineNetMinor: number;
    lineTaxMinor: number;
    lineTotalMinor: number;
    notes: string | null;
  }>;
}

export interface PublicOrderCreatedDto {
  order: OrderDetailDto;
  idempotentReplay: boolean;
  paymentRequired: true;
  paymentMode: 'prepaid_only';
  paymentProviderStatus:
    | 'PHASE_5_NOT_CONFIGURED'
    | 'CASHFREE_UNCONFIGURED'
    | 'CASHFREE_SANDBOX'
    | 'CASHFREE_PRODUCTION'
    | 'PROVIDER_READY'
    | 'PROVIDER_UNCONFIGURED';
}

export interface PaymentRecordDto {
  id: string;
  tenantId: string;
  orderId: string;
  orderNumber: string;
  provider: string;
  providerOrderId: string;
  providerPaymentId: string | null;
  amountMinor: number;
  currencyCode: string;
  status: Exclude<OrderPaymentState, 'NOT_INITIATED'>;
  paymentMethodSummary: string | null;
  failureReason: string | null;
  attemptNumber: number;
  expiresAt: string | null;
  s2sVerifiedAt: string | null;
  lastVerifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PaymentSessionCreatedDto {
  paymentId: string;
  orderId: string;
  orderNumber: string;
  provider: string;
  providerOrderId: string;
  paymentSessionId: string;
  status: Exclude<OrderPaymentState, 'NOT_INITIATED'>;
  amountMinor: number;
  currencyCode: string;
  attemptNumber: number;
  expiresAt: string | null;
  mode: 'SANDBOX' | 'PRODUCTION';
  reused: boolean;
  redirectUrl?: string | null;
  integrationStatus?: PaymentProviderIntegrationStatus;
}

export type PaymentWebhookProcessingStatus =
  | 'PROCESSED'
  | 'IGNORED_DUPLICATE'
  | 'IGNORED_OUT_OF_ORDER'
  | 'UNMATCHED'
  | 'FAILED';

export interface PaymentWebhookResultDto {
  eventId: string;
  processingStatus: PaymentWebhookProcessingStatus;
  duplicate: boolean;
  orderId: string | null;
  paymentId: string | null;
  orderStatus: OrderStatus | null;
  paymentStatus: Exclude<OrderPaymentState, 'NOT_INITIATED'> | null;
  reason?: string;
}

export interface PaymentReconcileResultDto {
  order: OrderDetailDto;
  payment: PaymentRecordDto | null;
  verifiedStatus: OrderPaymentState;
  changed: boolean;
  message: string;
}

export const KNOWN_PAYMENT_PROVIDERS = ['CASHFREE', 'STRIPE', 'ADYEN', 'PAYPAL'] as const;
export type KnownPaymentProviderCode = (typeof KNOWN_PAYMENT_PROVIDERS)[number];
export type PaymentProviderIntegrationStatus = 'IMPLEMENTED_ADAPTER' | 'FOUNDATION_STUB';

export interface PaymentProviderCapability {
  providerCode: string;
  displayName: string;
  integrationStatus: PaymentProviderIntegrationStatus;
  supportedCountries: readonly string[] | '*';
  supportedCurrencies: readonly string[] | '*';
  supportsHostedCheckout: boolean;
  supportsServerVerification: boolean;
  supportsWebhooks: boolean;
  notes: string;
}

export interface TenantPaymentSettingsDto {
  tenantId: string;
  preferredProvider: string | null;
  enabledProviders: string[];
  updatedAt: string | null;
}

export interface PaymentProviderEligibilityDto {
  providerCode: string;
  displayName: string;
  integrationStatus: PaymentProviderIntegrationStatus;
  configured: boolean;
  webhookConfigured: boolean;
  countryEligible: boolean;
  currencyEligible: boolean;
  eligible: boolean;
  enabled: boolean;
  preferred: boolean;
  ineligibilityReasons: string[];
  supportedCountries: readonly string[] | '*';
  supportedCurrencies: readonly string[] | '*';
  notes: string;
}

export interface TenantPaymentProvidersOverviewDto {
  tenantId: string;
  countryCode: string | null;
  currencyCode: string | null;
  settings: TenantPaymentSettingsDto;
  providers: PaymentProviderEligibilityDto[];
  resolvedProvider: string | null;
}

export interface ProviderWebhookVerifyResult {
  valid: boolean;
  reason?:
    | 'missing_headers'
    | 'invalid_timestamp'
    | 'stale_timestamp'
    | 'invalid_signature'
    | 'not_configured'
    | 'not_implemented';
}

export interface ParsedProviderWebhookEvent {
  eventId: string;
  eventType: string;
  providerOrderId: string | null;
  providerPaymentId: string | null;
  incomingPaymentStatus: Exclude<OrderPaymentState, 'NOT_INITIATED'>;
  incomingEventKind: 'PAYMENT' | 'ORDER_EXPIRED' | 'ORDER_CANCELLED';
  reportedAmountMinor: number | null;
  reportedCurrencyCode: string | null;
  paymentMethodSummary: string | null;
  failureReason: string | null;
}

/**
 * Extensible worldwide prepaid payment provider interface.
 * Phase 5 implements the Cashfree adapter behind this boundary; Step 5B adds a secure
 * provider registry and modular boundaries for Stripe, Adyen, and PayPal without changing
 * cart/order creation logic.
 */
export interface PaymentProviderAdapter {
  readonly providerCode: string;
  readonly displayName?: string;
  readonly integrationStatus?: PaymentProviderIntegrationStatus;
  readonly webhookIsAuthoritative?: boolean;
  readonly supportedCountries?: readonly string[] | '*';
  readonly supportedCurrencies: readonly string[] | '*';
  isConfigured(): boolean;
  isWebhookConfigured?(): boolean;
  verifyWebhook?(input: {
    rawBody: string;
    headers: Record<string, string | undefined>;
    secretOverride?: string;
    maxAgeMs?: number;
    nowMs?: number;
  }): ProviderWebhookVerifyResult;
  verifyWebhookAsync?(input: {
    rawBody: string;
    decodedJson: unknown;
    headers: Record<string, string | undefined>;
    secretOverride?: string;
    maxAgeMs?: number;
    nowMs?: number;
  }): Promise<ProviderWebhookVerifyResult>;
  parseWebhookEvent?(input: {
    rawBody: string;
    decodedJson: unknown;
    headers: Record<string, string | undefined>;
    payloadSha256: string;
  }): ParsedProviderWebhookEvent | null;
  createPrepaidCheckout(input: {
    tenantId: string;
    orderId: string;
    orderNumber: string;
    amountMinor: number;
    currencyCode: string;
    countryCode?: string | null;
    providerOrderId?: string;
    attemptNumber?: number;
    customerName?: string | null;
    customerPhone?: string | null;
    returnUrl?: string | null;
    expiresAt?: Date;
  }): Promise<{
    providerOrderId: string;
    checkoutSessionId?: string;
    redirectUrl?: string;
    expiresAt?: string;
  }>;
  captureOrder?(input: {
    providerOrderId: string;
    expectedAmountMinor: number;
    expectedCurrencyCode: string;
    idempotencyKey?: string;
  }): Promise<{
    status: OrderPaymentState;
    providerPaymentId?: string;
    paymentMethodSummary?: string | null;
    failureReason?: string | null;
    amountMinorVerified?: number | null;
    currencyCodeVerified?: string | null;
    verifiedAt: string;
  }>;
  verifyOrderStatusServerSide(input: {
    providerOrderId: string;
    expectedAmountMinor: number;
    expectedCurrencyCode: string;
    checkoutSessionId?: string | null;
    sessionResult?: string | null;
  }): Promise<{
    status: OrderPaymentState;
    providerPaymentId?: string;
    paymentMethodSummary?: string | null;
    failureReason?: string | null;
    amountMinorVerified?: number | null;
    currencyCodeVerified?: string | null;
    verifiedAt: string;
  }>;
}

/**
 * Provider-independent backup adapter contract.
 * No cloud provider (R2 / B2 / etc.) is committed until live cost/card checks complete.
 */
export interface BackupUploadResult {
  providerType: BackupStorageMode;
  storageKey: string;
  sha256: string;
  sizeBytes: number;
  encrypted: true;
  uploadedAt: string;
}

export interface BackupStorageProvider {
  readonly providerType: BackupStorageMode;
  upload(storageKey: string, encryptedPayload: Uint8Array, sha256: string): Promise<BackupUploadResult>;
  download(storageKey: string): Promise<Uint8Array>;
  headChecksum(storageKey: string): Promise<string | null>;
  list(prefix?: string): Promise<string[]>;
  delete(storageKey: string): Promise<void>;
}

export interface RestaurantProfileDto {
  id: string;
  slug: string;
  legalName: string;
  displayName: string;
  countryCode: string | null;
  timeZone: string | null;
  currencyCode: string | null;
  taxRegistered: boolean;
  taxName: string | null;
  taxId: string | null;
  taxInclusive: boolean;
  gstin: string | null;
  gstRegistered: boolean;
  defaultTaxRateBps: number;
  contactEmail: string | null;
  contactPhone: string | null;
  addressLine: string | null;
  addressLine2: string | null;
  city: string | null;
  state: string | null;
  postalCode: string | null;
  isActive: boolean;
  settings: {
    allowOrderNotes: boolean;
    showEstimatedPrepTime: boolean;
    defaultPrepMinutes: number;
    prepaidOnly: true;
    dineInTagline?: string;
  };
  createdAt: string;
  updatedAt: string;
}

export interface MenuCategoryDto {
  id: string;
  tenantId: string;
  name: string;
  description: string | null;
  sortOrder: number;
  isActive: boolean;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MenuItemDto {
  id: string;
  tenantId: string;
  categoryId: string;
  name: string;
  description: string | null;
  pricePaise: number;
  taxRateBps: number;
  imageUrl: string | null;
  isVeg: boolean;
  isAvailable: boolean;
  isActive: boolean;
  sortOrder: number;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MenuItemVariantDto {
  id: string;
  tenantId: string;
  menuItemId: string;
  optionGroup: string | null;
  label: string;
  priceDeltaMinor: number;
  isAvailable: boolean;
  sortOrder: number;
}

export interface MenuItemAddonDto {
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

export interface DiningTableDto {
  id: string;
  tenantId: string;
  tableCode: string;
  displayName: string;
  seatingCapacity: number;
  qrVersion: number;
  qrRevokedAt: string | null;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface TableQrBundleDto {
  table: DiningTableDto;
  token: string;
  orderPath: string;
  qrDataUrl: string;
}

export interface AuditLogDto {
  id: string;
  tenantId: string | null;
  actorUserId: string | null;
  actorRole: string | null;
  action: string;
  entityType: string;
  entityId: string | null;
  metadata: Record<string, unknown>;
  requestId: string | null;
  createdAt: string;
}

export interface PublicCustomerMenuDto {
  restaurant: {
    id: string;
    slug: string;
    displayName: string;
    city: string | null;
    countryCode: string | null;
    contactPhone: string | null;
    currencyCode: string | null;
    timeZone: string | null;
    taxName: string | null;
    taxInclusive: boolean;
    showEstimatedPrepTime: boolean;
    defaultPrepMinutes: number;
    allowOrderNotes: boolean;
    dineInTagline?: string;
  };
  table: {
    id: string;
    tableCode: string;
    displayName: string;
    qrVersion: number;
  };
  categories: Array<{
    id: string;
    name: string;
    description: string | null;
    sortOrder: number;
    items: Array<{
      id: string;
      name: string;
      description: string | null;
      pricePaise: number;
      taxRateBps: number;
      imageUrl: string | null;
      isVeg: boolean;
      isAvailable: boolean;
      variants: Array<{
        id: string;
        optionGroup: string | null;
        label: string;
        priceDeltaMinor: number;
        isAvailable: boolean;
        sortOrder: number;
      }>;
      addons: Array<{
        id: string;
        name: string;
        priceMinor: number;
        isAvailable: boolean;
        sortOrder: number;
      }>;
    }>;
  }>;
}

export interface ActiveSessionDto {
  sessionId: string;
  userId: string;
  userEmail: string;
  userName: string;
  membershipId: string;
  tenantId: string;
  tenantSlug: string;
  role: RoleKey;
  permissions: readonly string[];
  csrfToken: string;
  persistenceMode: 'postgresql' | 'in_memory_dev_no_pg';
  expiresAt: string;
}

export interface SessionInfoDto {
  id: string;
  userAgent: string | null;
  ipAddress: string | null;
  createdAt: string;
  expiresAt: string;
  isCurrent: boolean;
}

export interface StaffMemberDto {
  membershipId: string;
  userId: string;
  email: string;
  fullName: string;
  role: Exclude<RoleKey, 'SUPER_ADMIN'>;
  isActive: boolean;
  lastLoginAt: string | null;
  lockedUntil: string | null;
  createdAt: string;
}

export interface StaffInviteDto {
  id: string;
  tenantId: string;
  email: string;
  fullName: string;
  role: Exclude<RoleKey, 'SUPER_ADMIN'>;
  expiresAt: string;
  acceptedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  status: 'PENDING' | 'ACCEPTED' | 'REVOKED' | 'EXPIRED';
}

export interface PublicInvitePreviewDto {
  tenantSlug: string;
  restaurantName: string;
  email: string;
  fullName: string;
  role: Exclude<RoleKey, 'SUPER_ADMIN'>;
  expiresAt: string;
}

// Phase 6A — Kitchen Display System (KDS) Contracts
// Intentionally excludes payment secrets, provider IDs, session IDs, prices, and customer phone PII.
export type KdsTicketStage = 'NEW' | 'ACCEPTED' | 'PREPARING' | 'READY';
export type KdsTicketDbStatus = 'QUEUED' | 'PREPARING' | 'READY' | 'BUMPED';
export type KdsTicketAction = 'ACCEPT' | 'START_PREPARING' | 'MARK_READY';

export interface KdsTicketItemDto {
  id: string;
  menuItemId: string;
  itemName: string;
  variantLabel: string | null;
  addonNames: string[];
  quantity: number;
  notes: string | null;
}

export interface KdsTicketDto {
  id: string;
  orderId: string;
  kotNumber: string;
  orderNumber: string;
  tableId: string;
  tableCode: string;
  tableDisplayName: string;
  orderStatus: 'PAID' | 'ACCEPTED' | 'PREPARING' | 'READY';
  stage: KdsTicketStage;
  ticketStatus: KdsTicketDbStatus;
  timeZone: string | null;
  defaultPrepMinutes: number;
  elapsedSeconds: number;
  isDelayed: boolean;
  itemCount: number;
  items: KdsTicketItemDto[];
  version: number;
  acceptedByMembershipId: string | null;
  createdAt: string;
  acceptedAt: string | null;
  preparingStartedAt: string | null;
  readyAt: string | null;
  updatedAt: string;
}

export interface KdsBoardResponseDto {
  restaurant: {
    id: string;
    displayName: string;
    timeZone: string | null;
    defaultPrepMinutes: number;
  };
  serverTime: string;
  summary: {
    newCount: number;
    acceptedCount: number;
    preparingCount: number;
    readyCount: number;
    delayedCount: number;
  };
  tickets: KdsTicketDto[];
}

// Phase 6B — Local Print Bridge & Kitchen Printing Contracts
// Intentionally excludes bridge tokens/hashes after provisioning, payment secrets, prices, subtotal, tax, and customer phone PII.
export interface PrintBridgeDeviceDto {
  id: string;
  tenantId: string;
  deviceName: string;
  osPlatform: PrintBridgePlatform;
  tokenPrefix: string | null;
  tokenExpiresAt: string | null;
  tokenRotatedAt: string | null;
  agentVersion: string | null;
  healthStatus: DeviceHealthStatus;
  healthDetails: Record<string, unknown>;
  lastSeenAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PrintBridgeProvisionedDto {
  device: PrintBridgeDeviceDto;
  /** Returned ONCE on registration or token rotation. Store securely on the restaurant bridge host only. */
  deviceToken: string;
  tokenWarning: string;
}

export interface PrinterDriverCapabilityDto {
  protocol: PrinterDriverProtocol;
  displayName: string;
  supportedTransports: readonly PrinterTransport[];
  supportedPaperWidthsMm: readonly (58 | 80)[];
  hardwareStatus: 'ADAPTER_READY_HW_UNVERIFIED';
  notes: string;
}

export interface PrinterDto {
  id: string;
  tenantId: string;
  bridgeDeviceId: string;
  bridgeDeviceName: string;
  name: string;
  transport: PrinterTransport;
  driverProtocol: PrinterDriverProtocol;
  endpointHint: string;
  paperWidthMm: 58 | 80;
  locale: string | null;
  copies: number;
  isDefaultKitchen: boolean;
  isActive: boolean;
  healthStatus: DeviceHealthStatus;
  lastHealthAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface KitchenTicketPrintItem {
  quantity: number;
  itemName: string;
  variantLabel: string | null;
  addonNames: string[];
  notes: string | null;
}

/**
 * Kitchen-safe print payload.
 * MUST NOT contain item prices, subtotal, tax, totals, payment method details, or customer phone numbers.
 */
export interface KitchenTicketPrintData {
  jobType: PrintJobType;
  restaurantName: string;
  orderNumber: string;
  kotNumber: string;
  tableCode: string;
  tableDisplayName: string;
  paymentMarker: 'PAID';
  timeZone: string;
  localDateText: string;
  localTimeText: string;
  printedAtIso: string;
  paperWidthMm: 58 | 80;
  copies: number;
  items: KitchenTicketPrintItem[];
  reprint: boolean;
}

export interface PrintJobDto {
  id: string;
  tenantId: string;
  printerId: string;
  printerName: string;
  printerTransport: PrinterTransport;
  bridgeDeviceId: string;
  kitchenTicketId: string | null;
  orderId: string | null;
  idempotencyKey: string;
  jobType: PrintJobType;
  driverProtocol: PrinterDriverProtocol;
  paperWidthMm: 58 | 80;
  status: PrintJobStatus;
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
  ticketText: string | null;
  ticketPayload: Partial<KitchenTicketPrintData>;
  payloadEscposBase64: string;
  requestedByMembershipId: string | null;
  claimedAt: string | null;
  processingStartedAt: string | null;
  printedAt: string | null;
  failedAt: string | null;
  cancelledAt: string | null;
  acknowledgedByDeviceId: string | null;
  nextRetryAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ClaimedPrintJobDto {
  id: string;
  printerId: string;
  printerName: string;
  transport: PrinterTransport;
  endpointHint: string;
  driverProtocol: PrinterDriverProtocol;
  paperWidthMm: 58 | 80;
  copies: number;
  jobType: PrintJobType;
  idempotencyKey: string;
  attempts: number;
  maxAttempts: number;
  payloadEscposBase64: string;
  ticketText: string | null;
  ticketPayload: Partial<KitchenTicketPrintData>;
  processingStartedAt: string;
}

export interface PrintJobAckInput {
  outcome: 'PRINTED' | 'FAILED';
  errorMessage?: string;
  retryable?: boolean;
  driverStatus?: string;
}

export interface BridgeHealthReportInput {
  agentVersion?: string;
  status: DeviceHealthStatus;
  details?: Record<string, string | number | boolean | null>;
  printers?: Array<{
    printerId: string;
    status: DeviceHealthStatus;
    errorMessage?: string | null;
  }>;
}
