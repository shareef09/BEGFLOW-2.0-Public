import type {
  DeviceHealthStatus,
  OrderStatus,
  PrintBridgePlatform,
  PrinterDriverProtocol,
  PrinterTransport,
  PrintJobStatus,
  RoleKey,
} from '../../../shared/constants/domain.ts';
import type {
  AuditLogDto,
  BridgeHealthReportInput,
  ClaimedPrintJobDto,
  CustomerCartQuoteDto,
  DiningTableDto,
  KdsBoardResponseDto,
  KdsTicketAction,
  KdsTicketDto,
  KdsTicketStage,
  MenuCategoryDto,
  MenuItemAddonDto,
  MenuItemDto,
  MenuItemVariantDto,
  OrderDetailDto,
  OrderPaymentState,
  OrderSummaryDto,
  PaymentReconcileResultDto,
  PaymentRecordDto,
  PaymentWebhookResultDto,
  PrintBridgeDeviceDto,
  PrintBridgeProvisionedDto,
  PrinterDto,
  PrintJobAckInput,
  PrintJobDto,
  PublicCustomerMenuDto,
  PublicInvitePreviewDto,
  PublicOrderCreatedDto,
  RestaurantProfileDto,
  SessionInfoDto,
  StaffInviteDto,
  StaffMemberDto,
  TenantPaymentSettingsDto,
} from '../../../shared/types/contracts.ts';
import type { RestaurantSettings } from '../../../shared/validation/schemas.ts';

export interface SessionRecord {
  id: string;
  userId: string;
  userEmail: string;
  userName: string;
  membershipId: string;
  tenantId: string;
  tenantSlug: string;
  role: RoleKey;
  csrfTokenHash: string;
  csrfTokenPlainForBootstrap?: string;
  expiresAt: string;
  revokedAt: string | null;
}

export interface AuditWriteInput {
  tenantId: string | null;
  actorUserId: string | null;
  actorRole: string | null;
  action: string;
  entityType: string;
  entityId: string | null;
  metadata?: Record<string, unknown>;
  requestId: string;
}

export interface ActorContext {
  tenantId: string;
  userId: string;
  membershipId: string;
  role: RoleKey;
  requestId: string;
}

export interface OnboardRestaurantInput {
  slug: string;
  legalName: string;
  displayName: string;
  ownerName: string;
  ownerEmail: string;
  ownerPasswordHash: string;
  countryCode?: string | null;
  currencyCode?: string | null;
  timeZone?: string | null;
  contactPhone?: string;
  addressLine?: string;
  addressLine2?: string;
  city?: string;
  state?: string;
  postalCode?: string;
  taxRegistered?: boolean;
  taxName?: string | null;
  taxId?: string | null;
  taxInclusive?: boolean;
  gstRegistered?: boolean;
  gstin?: string | null;
  defaultTaxRateBps: number;
  requestId: string;
}

export interface OnboardRestaurantResult {
  restaurant: RestaurantProfileDto;
  ownerUser: { id: string; email: string; fullName: string };
  membership: { id: string; role: RoleKey };
}

export interface UpdateRestaurantProfileInput {
  legalName?: string;
  displayName?: string;
  countryCode?: string | null;
  currencyCode?: string | null;
  timeZone?: string | null;
  contactEmail?: string | null;
  contactPhone?: string | null;
  addressLine?: string | null;
  addressLine2?: string | null;
  city?: string | null;
  state?: string | null;
  postalCode?: string | null;
  taxRegistered?: boolean;
  taxName?: string | null;
  taxId?: string | null;
  taxInclusive?: boolean;
  gstRegistered?: boolean;
  gstin?: string | null;
  defaultTaxRateBps?: number;
  settings?: Partial<RestaurantSettings>;
}

export interface CreateCategoryInput {
  name: string;
  description?: string | null;
  sortOrder: number;
  isActive: boolean;
}

export interface UpdateCategoryInput {
  name?: string;
  description?: string | null;
  sortOrder?: number;
  isActive?: boolean;
}

export interface CreateMenuItemInput {
  categoryId: string;
  name: string;
  description?: string | null;
  pricePaise: number;
  taxRateBps: number;
  imageUrl?: string | null;
  isVeg: boolean;
  isAvailable: boolean;
  sortOrder: number;
}

export interface UpdateMenuItemInput {
  categoryId?: string;
  name?: string;
  description?: string | null;
  pricePaise?: number;
  taxRateBps?: number;
  imageUrl?: string | null;
  isVeg?: boolean;
  isAvailable?: boolean;
  sortOrder?: number;
}

export interface CreateVariantInput {
  optionGroup?: string | null;
  label: string;
  priceDeltaMinor: number;
  isAvailable: boolean;
  sortOrder: number;
}

export interface UpdateVariantInput {
  optionGroup?: string | null;
  label?: string;
  priceDeltaMinor?: number;
  isAvailable?: boolean;
  sortOrder?: number;
}

export interface CreateAddonInput {
  name: string;
  priceMinor: number;
  isAvailable: boolean;
  sortOrder: number;
}

export interface UpdateAddonInput {
  name?: string;
  priceMinor?: number;
  isAvailable?: boolean;
  sortOrder?: number;
}

export interface OrderListOptions {
  status?: OrderStatus;
  search?: string;
  tableId?: string;
  fromDate?: string;
  toDate?: string;
  limit?: number;
}

export interface TransitionOrderStatusInput {
  nextStatus: OrderStatus;
  reason?: string;
}

export interface CreateTableInput {
  tableCode: string;
  displayName: string;
  seatingCapacity: number;
}

export interface UpdateTableInput {
  displayName?: string;
  seatingCapacity?: number;
  isActive?: boolean;
}

export interface AuthUserRecord {
  id: string;
  email: string;
  fullName: string;
  passwordHash: string;
  isActive: boolean;
  failedLoginAttempts: number;
  lockedUntil: string | null;
}

export interface RefreshRotationResult {
  status: 'rotated';
  session: SessionRecord;
}

export interface RefreshFailureResult {
  status: 'invalid' | 'reused';
  tenantId?: string;
  userId?: string;
  familyId?: string;
}

export interface CatalogStore {
  readonly mode: 'postgresql' | 'in_memory_dev_no_pg';

  // Sessions & Refresh-Token Families
  createSession(input: {
    userId: string;
    tenantId: string;
    tokenHash: string;
    csrfTokenHash: string;
    role: RoleKey;
    expiresAt: Date;
    userAgent?: string;
    ipAddress?: string;
    refreshTokenHash?: string;
    refreshExpiresAt?: Date;
  }): Promise<SessionRecord>;
  findActiveSessionByTokenHash(tokenHash: string): Promise<SessionRecord | null>;
  revokeSessionByTokenHash(tokenHash: string, reason?: string): Promise<void>;
  rotateRefreshToken(input: {
    presentedRefreshHash: string;
    newRefreshHash: string;
    newRefreshExpiresAt: Date;
    newAccessTokenHash: string;
    newCsrfTokenHash: string;
    newAccessExpiresAt: Date;
    requestId: string;
  }): Promise<RefreshRotationResult | RefreshFailureResult>;
  listUserSessions(actor: ActorContext, currentSessionId: string): Promise<SessionInfoDto[]>;
  revokeSessionById(actor: ActorContext, sessionId: string, reason?: string): Promise<boolean>;
  revokeAllUserSessions(
    userId: string,
    reason: string,
    options?: { tenantId?: string; exceptSessionId?: string },
  ): Promise<number>;

  // Password Authentication, Lockout & Reset
  findAuthUserByEmail(email: string): Promise<AuthUserRecord | null>;
  findAuthUserById(userId: string): Promise<AuthUserRecord | null>;
  findActiveMembershipForLogin(
    userId: string,
    tenantSlug?: string,
  ): Promise<{ tenantId: string; tenantSlug: string; membershipId: string; role: RoleKey } | null>;
  recordLoginFailure(userId: string, maxAttempts: number, lockDurationMs: number): Promise<{ lockedUntil: string | null }>;
  recordLoginSuccess(userId: string): Promise<void>;
  createPasswordResetToken(input: {
    userId: string;
    tokenHash: string;
    expiresAt: Date;
  }): Promise<void>;
  consumePasswordResetAndUpdateHash(input: {
    tokenHash: string;
    newPasswordHash: string;
    requestId: string;
  }): Promise<{ userId: string; email: string } | null>;
  updateUserPassword(input: {
    actor: ActorContext;
    newPasswordHash: string;
    currentSessionId: string;
  }): Promise<void>;

  // Staff Management & Invitations
  listStaffMembers(actor: ActorContext): Promise<StaffMemberDto[]>;
  listStaffInvites(actor: ActorContext): Promise<StaffInviteDto[]>;
  createStaffInvite(
    actor: ActorContext,
    input: {
      email: string;
      fullName: string;
      role: Exclude<RoleKey, 'SUPER_ADMIN'>;
      tokenHash: string;
      expiresAt: Date;
    },
  ): Promise<StaffInviteDto>;
  revokeStaffInvite(actor: ActorContext, inviteId: string): Promise<StaffInviteDto>;
  getPublicInvitePreview(tokenHash: string): Promise<PublicInvitePreviewDto | null>;
  acceptStaffInvite(input: {
    tokenHash: string;
    fullName?: string;
    passwordHash: string;
    requestId: string;
  }): Promise<{ userId: string; tenantId: string; tenantSlug: string; membershipId: string; role: Exclude<RoleKey, 'SUPER_ADMIN'> }>;
  updateStaffRole(
    actor: ActorContext,
    membershipId: string,
    newRole: Exclude<RoleKey, 'SUPER_ADMIN'>,
  ): Promise<StaffMemberDto>;
  setStaffActiveStatus(
    actor: ActorContext,
    membershipId: string,
    isActive: boolean,
  ): Promise<StaffMemberDto>;

  createDevRoleMembership(
    tenantId: string,
    role: Exclude<RoleKey, 'SUPER_ADMIN'>,
  ): Promise<{ userId: string; email: string; fullName: string; membershipId: string }>;

  // Restaurant management
  onboardRestaurant(input: OnboardRestaurantInput): Promise<OnboardRestaurantResult>;
  getRestaurantProfile(actor: ActorContext): Promise<RestaurantProfileDto>;
  updateRestaurantProfile(
    actor: ActorContext,
    input: UpdateRestaurantProfileInput,
  ): Promise<RestaurantProfileDto>;
  setRestaurantActiveStatus(
    actor: ActorContext,
    isActive: boolean,
    reason?: string,
  ): Promise<RestaurantProfileDto>;

  // Categories
  listCategories(actor: ActorContext, includeArchived?: boolean): Promise<MenuCategoryDto[]>;
  createCategory(actor: ActorContext, input: CreateCategoryInput): Promise<MenuCategoryDto>;
  updateCategory(
    actor: ActorContext,
    categoryId: string,
    input: UpdateCategoryInput,
  ): Promise<MenuCategoryDto>;
  reorderCategories(actor: ActorContext, orderedIds: string[]): Promise<MenuCategoryDto[]>;
  deleteOrArchiveCategory(actor: ActorContext, categoryId: string): Promise<{ archived: true }>;

  // Menu items
  listMenuItems(
    actor: ActorContext,
    options?: { categoryId?: string; includeArchived?: boolean },
  ): Promise<MenuItemDto[]>;
  createMenuItem(actor: ActorContext, input: CreateMenuItemInput): Promise<MenuItemDto>;
  updateMenuItem(
    actor: ActorContext,
    itemId: string,
    input: UpdateMenuItemInput,
  ): Promise<MenuItemDto>;
  setMenuItemAvailability(
    actor: ActorContext,
    itemId: string,
    isAvailable: boolean,
  ): Promise<MenuItemDto>;
  archiveMenuItem(actor: ActorContext, itemId: string): Promise<MenuItemDto>;
  reorderMenuItems(actor: ActorContext, orderedIds: string[]): Promise<MenuItemDto[]>;

  // Menu item variants & add-ons (Step 4B)
  listItemVariants(actor: ActorContext, itemId: string): Promise<MenuItemVariantDto[]>;
  createItemVariant(
    actor: ActorContext,
    itemId: string,
    input: CreateVariantInput,
  ): Promise<MenuItemVariantDto>;
  updateItemVariant(
    actor: ActorContext,
    itemId: string,
    variantId: string,
    input: UpdateVariantInput,
  ): Promise<MenuItemVariantDto>;
  deleteItemVariant(actor: ActorContext, itemId: string, variantId: string): Promise<{ deleted: true }>;

  listItemAddons(actor: ActorContext, itemId: string): Promise<MenuItemAddonDto[]>;
  createItemAddon(
    actor: ActorContext,
    itemId: string,
    input: CreateAddonInput,
  ): Promise<MenuItemAddonDto>;
  updateItemAddon(
    actor: ActorContext,
    itemId: string,
    addonId: string,
    input: UpdateAddonInput,
  ): Promise<MenuItemAddonDto>;
  deleteItemAddon(actor: ActorContext, itemId: string, addonId: string): Promise<{ deleted: true }>;

  // Tables & QR
  listTables(actor: ActorContext): Promise<DiningTableDto[]>;
  getTable(actor: ActorContext, tableId: string): Promise<DiningTableDto>;
  createTable(actor: ActorContext, input: CreateTableInput): Promise<DiningTableDto>;
  updateTable(
    actor: ActorContext,
    tableId: string,
    input: UpdateTableInput,
  ): Promise<DiningTableDto>;
  rotateTableQr(actor: ActorContext, tableId: string): Promise<DiningTableDto>;
  revokeTableQr(actor: ActorContext, tableId: string): Promise<DiningTableDto>;

  // Public QR menu resolution (strictly verified token payload passed by server)
  getPublicMenuByVerifiedQr(verified: VerifiedQrContext): Promise<PublicCustomerMenuDto>;

  // Phase 4 — Server-authoritative cart pricing, prepaid order creation & tenant order reads/transitions
  quotePublicQrOrder(
    verified: VerifiedQrContext,
    items: readonly CartLineInput[],
  ): Promise<CustomerCartQuoteDto>;
  createPublicQrOrder(
    verified: VerifiedQrContext,
    input: CreatePublicQrOrderInput,
  ): Promise<PublicOrderCreatedDto>;
  getPublicQrOrderStatus(
    verified: VerifiedQrContext,
    orderId: string,
  ): Promise<OrderDetailDto>;
  listOrders(actor: ActorContext, options?: OrderListOptions): Promise<OrderSummaryDto[]>;
  getOrderById(actor: ActorContext, orderId: string): Promise<OrderDetailDto>;
  transitionOrderStatus(
    actor: ActorContext,
    orderId: string,
    input: TransitionOrderStatusInput,
  ): Promise<OrderDetailDto>;

  // Phase 5 — Prepaid payment sessions, idempotent webhook processing & reconciliation
  preparePaymentAttempt(scope: PaymentOrderScope): Promise<{
    order: OrderDetailDto;
    reusablePayment: { payment: PaymentRecordDto; paymentSessionId: string } | null;
    nextAttemptNumber: number;
  }>;
  recordCreatedPaymentSession(input: UpsertPaymentSessionInput): Promise<PaymentRecordDto>;
  processVerifiedPaymentWebhook(
    input: ProcessVerifiedPaymentWebhookInput,
  ): Promise<PaymentWebhookResultDto>;
  applyVerifiedPaymentVerification(
    input: ApplyVerifiedPaymentVerificationInput,
  ): Promise<PaymentReconcileResultDto>;
  getLatestPaymentForOrderScope(scope: PaymentOrderScope): Promise<{
    order: OrderDetailDto;
    payment: PaymentRecordDto | null;
    paymentSessionId?: string | null;
  }>;
  listOrderPayments(actor: ActorContext, orderId: string): Promise<PaymentRecordDto[]>;
  listPayments(actor: ActorContext, options?: PaymentListOptions): Promise<PaymentRecordDto[]>;

  // Step 5B — Tenant-scoped global payment provider preferences (no secrets stored)
  getTenantPaymentSettings(actor: ActorContext): Promise<TenantPaymentSettingsDto>;
  getTenantPaymentSettingsByTenantId(tenantId: string): Promise<TenantPaymentSettingsDto>;
  getTenantPaymentRegionByTenantId(tenantId: string): Promise<{
    tenantId: string;
    countryCode: string | null;
    currencyCode: string | null;
  }>;
  updateTenantPaymentSettings(
    actor: ActorContext,
    input: UpdateTenantPaymentSettingsInput,
  ): Promise<TenantPaymentSettingsDto>;

  // Phase 6A — Kitchen Display System (KDS; strictly verified PAID+ orders only, tenant-scoped)
  listKdsTickets(actor: ActorContext, options?: KdsListOptions): Promise<KdsBoardResponseDto>;
  getKdsTicketByOrderId(actor: ActorContext, orderId: string): Promise<KdsTicketDto>;
  transitionKdsTicket(
    actor: ActorContext,
    orderId: string,
    input: TransitionKdsTicketInput,
  ): Promise<KdsTicketDto>;

  // Phase 6B — Local Print Bridge, Printers & Print Jobs (tenant-scoped, never alters order/payment status)
  listPrintBridgeDevices(actor: ActorContext): Promise<PrintBridgeDeviceDto[]>;
  registerPrintBridgeDevice(
    actor: ActorContext,
    input: RegisterPrintBridgeDeviceInput,
  ): Promise<PrintBridgeProvisionedDto>;
  rotatePrintBridgeToken(
    actor: ActorContext,
    deviceId: string,
    tokenTtlDays?: number,
  ): Promise<PrintBridgeProvisionedDto>;
  revokePrintBridgeDevice(actor: ActorContext, deviceId: string): Promise<PrintBridgeDeviceDto>;
  authenticatePrintBridgeToken(rawTokenHash: string): Promise<AuthenticatedPrintBridgeContext | null>;

  listPrinters(actor: ActorContext): Promise<PrinterDto[]>;
  createPrinter(actor: ActorContext, input: CreatePrinterInput): Promise<PrinterDto>;
  updatePrinter(
    actor: ActorContext,
    printerId: string,
    input: UpdatePrinterInput,
  ): Promise<PrinterDto>;
  createPrinterTestSlipJob(actor: ActorContext, printerId: string): Promise<PrintJobDto>;

  enqueueKitchenPrintJob(
    actor: ActorContext,
    input: EnqueueKitchenPrintJobInput,
  ): Promise<{ job: PrintJobDto; idempotentReplay: boolean }>;
  tryAutoEnqueueKitchenPrintJobOnAccept(
    actor: ActorContext,
    orderId: string,
  ): Promise<PrintJobDto | null>;
  listPrintJobs(actor: ActorContext, options?: PrintJobListOptions): Promise<PrintJobDto[]>;
  getPrintJobById(actor: ActorContext, jobId: string): Promise<PrintJobDto>;
  retryPrintJob(actor: ActorContext, jobId: string): Promise<PrintJobDto>;
  cancelPrintJob(actor: ActorContext, jobId: string, reason?: string): Promise<PrintJobDto>;

  reportBridgeHealth(
    bridge: AuthenticatedPrintBridgeContext,
    report: BridgeHealthReportInput,
  ): Promise<PrintBridgeDeviceDto>;
  claimPrintJobsForDevice(
    bridge: AuthenticatedPrintBridgeContext,
    maxJobs: number,
  ): Promise<ClaimedPrintJobDto[]>;
  acknowledgePrintJob(
    bridge: AuthenticatedPrintBridgeContext,
    jobId: string,
    ack: PrintJobAckInput,
  ): Promise<PrintJobDto>;

  // Audit logs (append-only)
  listAuditLogs(actor: ActorContext, limit?: number): Promise<AuditLogDto[]>;
  appendAuditLog(input: AuditWriteInput): Promise<AuditLogDto>;
}

export interface KdsListOptions {
  stage?: KdsTicketStage | 'ALL';
  includeReady?: boolean;
  limit?: number;
}

export interface TransitionKdsTicketInput {
  action: KdsTicketAction;
  expectedVersion?: number;
  reason?: string;
}

export interface VerifiedQrContext {
  tenantId: string;
  tableId: string;
  qrVersion: number;
}

export interface CartLineInput {
  menuItemId: string;
  variantId?: string | null;
  addonIds?: string[];
  quantity: number;
  notes?: string;
}

export interface CreatePublicQrOrderInput {
  idempotencyKey: string;
  customerName?: string;
  customerPhone?: string;
  items: readonly CartLineInput[];
  requestId: string;
}

export interface PaymentOrderScope {
  tenantId: string;
  orderId: string;
  tableId?: string;
}

export interface UpsertPaymentSessionInput {
  scope: PaymentOrderScope;
  provider: string;
  providerOrderId: string;
  paymentSessionId: string;
  expiresAt: string;
  attemptNumber: number;
  requestId: string;
}

export interface ProcessVerifiedPaymentWebhookInput {
  provider: string;
  eventId: string;
  eventType: string;
  payloadSha256: string;
  providerOrderId: string | null;
  providerPaymentId?: string | null;
  incomingPaymentStatus: Exclude<OrderPaymentState, 'NOT_INITIATED'>;
  incomingEventKind?: 'PAYMENT' | 'ORDER_EXPIRED' | 'ORDER_CANCELLED';
  reportedAmountMinor?: number | null;
  reportedCurrencyCode?: string | null;
  paymentMethodSummary?: string | null;
  failureReason?: string | null;
  s2sVerified: boolean;
  requestId: string;
}

export interface ApplyVerifiedPaymentVerificationInput {
  scope: PaymentOrderScope;
  paymentId: string;
  verifiedStatus: OrderPaymentState;
  providerPaymentId?: string | null;
  paymentMethodSummary?: string | null;
  failureReason?: string | null;
  amountMinorVerified?: number | null;
  currencyCodeVerified?: string | null;
  verifiedAt: string;
  actorType: 'STAFF' | 'CUSTOMER' | 'SYSTEM_WEBHOOK';
  actorUserId?: string | null;
  actorRole?: string | null;
  actorMembershipId?: string | null;
  requestId: string;
}

export interface PaymentListOptions {
  status?: Exclude<OrderPaymentState, 'NOT_INITIATED'>;
  orderId?: string;
  limit?: number;
}

export interface UpdateTenantPaymentSettingsInput {
  preferredProvider?: string | null;
  enabledProviders?: string[];
}

export interface RegisterPrintBridgeDeviceInput {
  deviceName: string;
  osPlatform: PrintBridgePlatform;
  agentVersion?: string;
  tokenTtlDays: number;
}

export interface AuthenticatedPrintBridgeContext {
  deviceId: string;
  tenantId: string;
  requestId: string;
}

export interface CreatePrinterInput {
  bridgeDeviceId: string;
  name: string;
  transport: PrinterTransport;
  driverProtocol: PrinterDriverProtocol;
  endpointHint: string;
  paperWidthMm: 58 | 80;
  locale?: string | null;
  copies: number;
  isDefaultKitchen: boolean;
  isActive: boolean;
}

export interface UpdatePrinterInput {
  bridgeDeviceId?: string;
  name?: string;
  transport?: PrinterTransport;
  driverProtocol?: PrinterDriverProtocol;
  endpointHint?: string;
  paperWidthMm?: 58 | 80;
  locale?: string | null;
  copies?: number;
  isDefaultKitchen?: boolean;
  isActive?: boolean;
}

export interface EnqueueKitchenPrintJobInput {
  orderId: string;
  printerId?: string;
  idempotencyKey?: string;
  reprint?: boolean;
  reason?: string;
}

export interface PrintJobListOptions {
  status?: PrintJobStatus;
  printerId?: string;
  orderId?: string;
  limit?: number;
}

export type { DeviceHealthStatus };

