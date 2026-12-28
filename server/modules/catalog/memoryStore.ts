import crypto from 'node:crypto';
import { AppError } from '../../middleware/errorHandler.ts';
import {
  canRolePerformOrderTransition,
  canTransitionOrderStatus,
  isServerOnlyPaymentTargetStatus,
  type RoleKey,
} from '../../../shared/constants/domain.ts';
import type {
  AuditLogDto,
  CustomerCartQuoteDto,
  DiningTableDto,
  KdsBoardResponseDto,
  KdsTicketDbStatus,
  KdsTicketDto,
  MenuCategoryDto,
  MenuItemAddonDto,
  MenuItemDto,
  MenuItemVariantDto,
  OrderDetailDto,
  OrderPaymentState,
  OrderSummaryDto,
  PaymentReconcileResultDto,
  PaymentRecordDto,
  PaymentWebhookProcessingStatus,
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
  BridgeHealthReportInput,
  ClaimedPrintJobDto,
  KitchenTicketPrintData,
} from '../../../shared/types/contracts.ts';
import {
  evaluatePaymentWebhookTransition,
  sanitizeFailureReason,
  sanitizePaymentAuditMetadata,
  sanitizePaymentMethodSummary,
  type PersistedPaymentStatus,
} from '../payments/paymentState.ts';
import {
  buildAuthoritativeOrderQuote,
  type ResolvedAddonRow,
  type ResolvedVariantRow,
} from './orderPricing.ts';
import type {
  ActorContext,
  ApplyVerifiedPaymentVerificationInput,
  AuditWriteInput,
  AuthUserRecord,
  CartLineInput,
  CatalogStore,
  CreateAddonInput,
  CreateCategoryInput,
  CreateMenuItemInput,
  CreatePublicQrOrderInput,
  CreateTableInput,
  CreateVariantInput,
  KdsListOptions,
  OnboardRestaurantInput,
  OnboardRestaurantResult,
  OrderListOptions,
  PaymentListOptions,
  PaymentOrderScope,
  ProcessVerifiedPaymentWebhookInput,
  RefreshFailureResult,
  RefreshRotationResult,
  SessionRecord,
  TransitionKdsTicketInput,
  TransitionOrderStatusInput,
  UpdateAddonInput,
  UpdateCategoryInput,
  UpdateMenuItemInput,
  UpdateRestaurantProfileInput,
  UpdateTableInput,
  UpdateTenantPaymentSettingsInput,
  UpdateVariantInput,
  UpsertPaymentSessionInput,
  VerifiedQrContext,
  AuthenticatedPrintBridgeContext,
  CreatePrinterInput,
  EnqueueKitchenPrintJobInput,
  PrintJobListOptions,
  RegisterPrintBridgeDeviceInput,
  UpdatePrinterInput,
} from './store.ts';
import {
  buildKotNumber,
  computeKdsTiming,
  getKdsActionRule,
  isKdsEligibleOrderStatus,
  mapOrderStatusToKdsStage,
  mapOrderStatusToTicketDbStatus,
} from '../kds/kdsState.ts';
import {
  buildKitchenTicketPrintData,
  buildTestSlipPrintData,
  sanitizePrintErrorMessage,
} from '../printing/ticketFormatter.ts';
import {
  getPrinterDriverAdapter,
  isTransportCompatibleWithProtocol,
} from '../printing/printerDrivers.ts';

interface InternalUser {
  id: string;
  email: string;
  fullName: string;
  passwordHash: string;
  isActive: boolean;
  failedLoginAttempts: number;
  lockedUntil: string | null;
  lastLoginAt: string | null;
  passwordChangedAt: string | null;
  createdAt: string;
}

interface InternalMembership {
  id: string;
  tenantId: string;
  userId: string;
  role: RoleKey;
  isActive: boolean;
  createdAt: string;
}

interface InternalSession {
  id: string;
  userId: string;
  tenantId: string;
  tokenHash: string;
  csrfTokenHash: string;
  role: RoleKey;
  userAgent: string | null;
  ipAddress: string | null;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  revokedReason: string | null;
}

interface InternalRefreshToken {
  id: string;
  sessionId: string;
  familyId: string;
  tokenHash: string;
  issuedAt: string;
  expiresAt: string;
  rotatedAt: string | null;
  revokedAt: string | null;
}

interface InternalPasswordResetToken {
  id: string;
  userId: string;
  tokenHash: string;
  expiresAt: string;
  usedAt: string | null;
  createdAt: string;
}

interface InternalStaffInvite {
  id: string;
  tenantId: string;
  email: string;
  fullName: string;
  role: Exclude<RoleKey, 'SUPER_ADMIN'>;
  tokenHash: string;
  invitedByMembershipId: string;
  expiresAt: string;
  acceptedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

const DEFAULT_SETTINGS = {
  allowOrderNotes: true,
  showEstimatedPrepTime: true,
  defaultPrepMinutes: 20,
  prepaidOnly: true as const,
};

function computeInviteStatus(inv: InternalStaffInvite): StaffInviteDto['status'] {
  if (inv.acceptedAt) return 'ACCEPTED';
  if (inv.revokedAt) return 'REVOKED';
  if (new Date(inv.expiresAt).getTime() <= Date.now()) return 'EXPIRED';
  return 'PENDING';
}

function assertStaffRoleAuthority(
  actorRole: RoleKey,
  targetRole: Exclude<RoleKey, 'SUPER_ADMIN'>,
): void {
  if (actorRole !== 'OWNER' && (targetRole === 'OWNER' || targetRole === 'ADMIN')) {
    throw new AppError(
      403,
      'ROLE_HIERARCHY_FORBIDDEN',
      'Only a restaurant Owner can assign or manage Owner and Admin roles.',
    );
  }
}

/**
 * In-memory tenant-isolated development store used ONLY when DATABASE_URL is absent
 * (e.g., Google AI Studio preview container where Docker/PostgreSQL are unavailable).
 * Enforces identical tenant isolation, uniqueness constraints, composite FK checks,
 * soft-archive rules, refresh-token reuse detection, and append-only audit logging.
 * Does NOT claim real PG RLS.
 */
export class InMemoryDevCatalogStore implements CatalogStore {
  readonly mode = 'in_memory_dev_no_pg' as const;

  private readonly tenants = new Map<string, RestaurantProfileDto>();
  private readonly tenantBySlug = new Map<string, string>();
  private readonly users = new Map<string, InternalUser>();
  private readonly userByEmail = new Map<string, string>();
  private readonly memberships = new Map<string, InternalMembership>();
  private readonly sessionsById = new Map<string, InternalSession>();
  private readonly sessionIdByHash = new Map<string, string>();
  private readonly refreshByHash = new Map<string, InternalRefreshToken>();
  private readonly resetByHash = new Map<string, InternalPasswordResetToken>();
  private readonly invitesById = new Map<string, InternalStaffInvite>();
  private readonly inviteIdByHash = new Map<string, string>();
  private readonly categories = new Map<string, MenuCategoryDto>();
  private readonly menuItems = new Map<string, MenuItemDto>();
  private readonly menuItemVariants = new Map<string, ResolvedVariantRow>();
  private readonly menuItemAddons = new Map<string, ResolvedAddonRow>();
  private readonly tables = new Map<string, DiningTableDto>();
  private readonly orders = new Map<string, OrderDetailDto>();
  private readonly kitchenTickets = new Map<
    string,
    {
      id: string;
      tenantId: string;
      orderId: string;
      kotNumber: string;
      status: KdsTicketDbStatus;
      acceptedAt: string | null;
      preparingStartedAt: string | null;
      readyAt: string | null;
      acceptedByMembershipId: string | null;
      version: number;
      createdAt: string;
      updatedAt: string;
    }
  >();
  private readonly orderIdByTenantIdempotency = new Map<string, string>();
  private readonly payments = new Map<string, PaymentRecordDto & { paymentSessionId: string }>();
  private readonly paymentIdByProviderOrderId = new Map<string, string>();
  private readonly paymentIdByProviderPaymentId = new Map<string, string>();
  private readonly tenantPaymentSettings = new Map<string, TenantPaymentSettingsDto>();
  private readonly webhookEvents = new Map<
    string,
    {
      eventId: string;
      provider: string;
      tenantId: string | null;
      orderId: string | null;
      processingStatus: PaymentWebhookProcessingStatus;
      payloadSha256: string;
      processedAt: string;
    }
  >();
  private readonly auditLogs: AuditLogDto[] = [];
  private readonly printBridgeDevices = new Map<
    string,
    PrintBridgeDeviceDto & { deviceTokenHash: string }
  >();
  private readonly printBridgeIdByTokenHash = new Map<string, string>();
  private readonly printers = new Map<string, Omit<PrinterDto, 'bridgeDeviceName'>>();
  private readonly printJobs = new Map<
    string,
    Omit<PrintJobDto, 'printerName' | 'printerTransport' | 'bridgeDeviceId'>
  >();
  private readonly printJobIdByTenantIdempotency = new Map<string, string>();

  private nowIso(): string {
    return new Date().toISOString();
  }

  private assertTenant(tenantId: string): RestaurantProfileDto {
    const tenant = this.tenants.get(tenantId);
    if (!tenant) {
      throw new AppError(404, 'TENANT_NOT_FOUND', 'Restaurant not found.');
    }
    return tenant;
  }

  async appendAuditLog(input: AuditWriteInput): Promise<AuditLogDto> {
    const row: AuditLogDto = {
      id: crypto.randomUUID(),
      tenantId: input.tenantId,
      actorUserId: input.actorUserId,
      actorRole: input.actorRole,
      action: input.action,
      entityType: input.entityType,
      entityId: input.entityId,
      metadata: input.metadata ?? {},
      requestId: input.requestId,
      createdAt: this.nowIso(),
    };
    this.auditLogs.push(row);
    return structuredClone(row);
  }

  async createSession(input: {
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
  }): Promise<SessionRecord> {
    const user = this.users.get(input.userId);
    const tenant = this.tenants.get(input.tenantId);
    if (!user || !tenant) {
      throw new AppError(404, 'SESSION_TARGET_NOT_FOUND', 'User or restaurant not found.');
    }
    const membership = [...this.memberships.values()].find(
      (m) => m.tenantId === tenant.id && m.userId === user.id && m.isActive,
    );
    if (!membership) {
      throw new AppError(403, 'MEMBERSHIP_NOT_ACTIVE', 'Active restaurant membership required.');
    }

    const now = this.nowIso();
    const session: InternalSession = {
      id: crypto.randomUUID(),
      userId: user.id,
      tenantId: tenant.id,
      tokenHash: input.tokenHash,
      csrfTokenHash: input.csrfTokenHash,
      role: membership.role,
      userAgent: input.userAgent ?? null,
      ipAddress: input.ipAddress ?? null,
      createdAt: now,
      expiresAt: input.expiresAt.toISOString(),
      revokedAt: null,
      revokedReason: null,
    };
    this.sessionsById.set(session.id, session);
    this.sessionIdByHash.set(session.tokenHash, session.id);

    if (input.refreshTokenHash && input.refreshExpiresAt) {
      const rt: InternalRefreshToken = {
        id: crypto.randomUUID(),
        sessionId: session.id,
        familyId: crypto.randomUUID(),
        tokenHash: input.refreshTokenHash,
        issuedAt: now,
        expiresAt: input.refreshExpiresAt.toISOString(),
        rotatedAt: null,
        revokedAt: null,
      };
      this.refreshByHash.set(rt.tokenHash, rt);
    }

    return {
      id: session.id,
      userId: user.id,
      userEmail: user.email,
      userName: user.fullName,
      membershipId: membership.id,
      tenantId: tenant.id,
      tenantSlug: tenant.slug,
      role: membership.role,
      csrfTokenHash: session.csrfTokenHash,
      expiresAt: session.expiresAt,
      revokedAt: null,
    };
  }

  async findActiveSessionByTokenHash(tokenHash: string): Promise<SessionRecord | null> {
    const sid = this.sessionIdByHash.get(tokenHash);
    if (!sid) return null;
    const session = this.sessionsById.get(sid);
    if (!session || session.revokedAt) return null;
    if (new Date(session.expiresAt).getTime() <= Date.now()) return null;

    const user = this.users.get(session.userId);
    const tenant = this.tenants.get(session.tenantId);
    if (!user || !user.isActive || !tenant) return null;

    const membership = [...this.memberships.values()].find(
      (m) => m.tenantId === tenant.id && m.userId === user.id && m.isActive,
    );
    if (!membership) return null;

    return {
      id: session.id,
      userId: user.id,
      userEmail: user.email,
      userName: user.fullName,
      membershipId: membership.id,
      tenantId: tenant.id,
      tenantSlug: tenant.slug,
      role: membership.role,
      csrfTokenHash: session.csrfTokenHash,
      expiresAt: session.expiresAt,
      revokedAt: null,
    };
  }

  private revokeRefreshTokensForSession(sessionId: string, now: string): void {
    for (const rt of this.refreshByHash.values()) {
      if (rt.sessionId === sessionId && !rt.revokedAt) {
        rt.revokedAt = now;
      }
    }
  }

  async revokeSessionByTokenHash(tokenHash: string, reason = 'logout'): Promise<void> {
    const sid = this.sessionIdByHash.get(tokenHash);
    if (!sid) return;
    const session = this.sessionsById.get(sid);
    if (session && !session.revokedAt) {
      const now = this.nowIso();
      session.revokedAt = now;
      session.revokedReason = reason;
      this.revokeRefreshTokensForSession(session.id, now);
    }
  }

  async rotateRefreshToken(input: {
    presentedRefreshHash: string;
    newRefreshHash: string;
    newRefreshExpiresAt: Date;
    newAccessTokenHash: string;
    newCsrfTokenHash: string;
    newAccessExpiresAt: Date;
    requestId: string;
  }): Promise<RefreshRotationResult | RefreshFailureResult> {
    const existing = this.refreshByHash.get(input.presentedRefreshHash);
    if (!existing) return { status: 'invalid' };

    const session = this.sessionsById.get(existing.sessionId);
    const now = this.nowIso();

    // Reuse detection: any already-rotated or revoked refresh token revokes the entire family & session immediately!
    if (existing.rotatedAt !== null || existing.revokedAt !== null) {
      for (const rt of this.refreshByHash.values()) {
        if (rt.familyId === existing.familyId && !rt.revokedAt) {
          rt.revokedAt = now;
        }
      }
      if (session && !session.revokedAt) {
        session.revokedAt = now;
        session.revokedReason = 'refresh_reuse_detected';
      }
      if (session) {
        await this.appendAuditLog({
          tenantId: session.tenantId,
          actorUserId: session.userId,
          actorRole: session.role,
          action: 'REFRESH_TOKEN_REUSE_DETECTED',
          entityType: 'session',
          entityId: session.id,
          metadata: { familyId: existing.familyId },
          requestId: input.requestId,
        });
      }
      return {
        status: 'reused',
        tenantId: session?.tenantId,
        userId: session?.userId,
        familyId: existing.familyId,
      };
    }

    if (new Date(existing.expiresAt).getTime() <= Date.now()) {
      existing.revokedAt = now;
      return { status: 'invalid' };
    }
    if (!session || session.revokedAt) {
      existing.revokedAt = now;
      return { status: 'invalid' };
    }

    const user = this.users.get(session.userId);
    const tenant = this.tenants.get(session.tenantId);
    if (!user || !user.isActive || !tenant) {
      session.revokedAt = now;
      session.revokedReason = 'user_or_tenant_inactive';
      existing.revokedAt = now;
      return { status: 'invalid' };
    }
    const membership = [...this.memberships.values()].find(
      (m) => m.tenantId === tenant.id && m.userId === user.id && m.isActive,
    );
    if (!membership) {
      session.revokedAt = now;
      session.revokedReason = 'membership_inactive';
      existing.revokedAt = now;
      return { status: 'invalid' };
    }

    // Rotate refresh token + access token atomically
    existing.rotatedAt = now;
    const nextRefresh: InternalRefreshToken = {
      id: crypto.randomUUID(),
      sessionId: session.id,
      familyId: existing.familyId,
      tokenHash: input.newRefreshHash,
      issuedAt: now,
      expiresAt: input.newRefreshExpiresAt.toISOString(),
      rotatedAt: null,
      revokedAt: null,
    };
    this.refreshByHash.set(nextRefresh.tokenHash, nextRefresh);

    this.sessionIdByHash.delete(session.tokenHash);
    session.tokenHash = input.newAccessTokenHash;
    session.csrfTokenHash = input.newCsrfTokenHash;
    session.expiresAt = input.newAccessExpiresAt.toISOString();
    session.role = membership.role;
    this.sessionIdByHash.set(session.tokenHash, session.id);

    return {
      status: 'rotated',
      session: {
        id: session.id,
        userId: user.id,
        userEmail: user.email,
        userName: user.fullName,
        membershipId: membership.id,
        tenantId: tenant.id,
        tenantSlug: tenant.slug,
        role: membership.role,
        csrfTokenHash: session.csrfTokenHash,
        expiresAt: session.expiresAt,
        revokedAt: null,
      },
    };
  }

  async listUserSessions(actor: ActorContext, currentSessionId: string): Promise<SessionInfoDto[]> {
    const nowMs = Date.now();
    return [...this.sessionsById.values()]
      .filter(
        (s) =>
          s.tenantId === actor.tenantId &&
          s.userId === actor.userId &&
          s.revokedAt === null &&
          new Date(s.expiresAt).getTime() > nowMs,
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((s) => ({
        id: s.id,
        userAgent: s.userAgent,
        ipAddress: s.ipAddress,
        createdAt: s.createdAt,
        expiresAt: s.expiresAt,
        isCurrent: s.id === currentSessionId,
      }));
  }

  async revokeSessionById(
    actor: ActorContext,
    sessionId: string,
    reason = 'manual_revoke',
  ): Promise<boolean> {
    const s = this.sessionsById.get(sessionId);
    if (!s || s.tenantId !== actor.tenantId || s.userId !== actor.userId || s.revokedAt) {
      return false;
    }
    const now = this.nowIso();
    s.revokedAt = now;
    s.revokedReason = reason;
    this.revokeRefreshTokensForSession(s.id, now);
    await this.appendAuditLog({
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'SESSION_REVOKED',
      entityType: 'session',
      entityId: s.id,
      metadata: { reason },
      requestId: actor.requestId,
    });
    return true;
  }

  async revokeAllUserSessions(
    userId: string,
    reason: string,
    options: { tenantId?: string; exceptSessionId?: string } = {},
  ): Promise<number> {
    const now = this.nowIso();
    let count = 0;
    for (const s of this.sessionsById.values()) {
      if (s.userId !== userId || s.revokedAt) continue;
      if (options.tenantId && s.tenantId !== options.tenantId) continue;
      if (options.exceptSessionId && s.id === options.exceptSessionId) continue;
      s.revokedAt = now;
      s.revokedReason = reason;
      this.revokeRefreshTokensForSession(s.id, now);
      count += 1;
    }
    return count;
  }

  async findAuthUserByEmail(email: string): Promise<AuthUserRecord | null> {
    const uid = this.userByEmail.get(email.toLowerCase());
    if (!uid) return null;
    const u = this.users.get(uid);
    if (!u) return null;
    return {
      id: u.id,
      email: u.email,
      fullName: u.fullName,
      passwordHash: u.passwordHash,
      isActive: u.isActive,
      failedLoginAttempts: u.failedLoginAttempts,
      lockedUntil: u.lockedUntil,
    };
  }

  async findAuthUserById(userId: string): Promise<AuthUserRecord | null> {
    const u = this.users.get(userId);
    if (!u) return null;
    return {
      id: u.id,
      email: u.email,
      fullName: u.fullName,
      passwordHash: u.passwordHash,
      isActive: u.isActive,
      failedLoginAttempts: u.failedLoginAttempts,
      lockedUntil: u.lockedUntil,
    };
  }

  async findActiveMembershipForLogin(
    userId: string,
    tenantSlug?: string,
  ): Promise<{ tenantId: string; tenantSlug: string; membershipId: string; role: RoleKey } | null> {
    const normalizedSlug = tenantSlug?.toLowerCase();
    for (const m of this.memberships.values()) {
      if (m.userId !== userId || !m.isActive) continue;
      const t = this.tenants.get(m.tenantId);
      if (!t) continue;
      if (normalizedSlug && t.slug !== normalizedSlug) continue;
      return { tenantId: t.id, tenantSlug: t.slug, membershipId: m.id, role: m.role };
    }
    return null;
  }

  async recordLoginFailure(
    userId: string,
    maxAttempts: number,
    lockDurationMs: number,
  ): Promise<{ lockedUntil: string | null }> {
    const u = this.users.get(userId);
    if (!u) return { lockedUntil: null };
    const nowMs = Date.now();
    // After a prior lockout expires, start a fresh failure counter instead of re-locking on 1 typo.
    if (u.lockedUntil && new Date(u.lockedUntil).getTime() <= nowMs) {
      u.failedLoginAttempts = 1;
      u.lockedUntil = null;
      return { lockedUntil: null };
    }
    u.failedLoginAttempts += 1;
    if (u.failedLoginAttempts >= maxAttempts) {
      u.lockedUntil = new Date(nowMs + lockDurationMs).toISOString();
    }
    return { lockedUntil: u.lockedUntil };
  }

  async recordLoginSuccess(userId: string): Promise<void> {
    const u = this.users.get(userId);
    if (!u) return;
    u.failedLoginAttempts = 0;
    u.lockedUntil = null;
    u.lastLoginAt = this.nowIso();
  }

  async createPasswordResetToken(input: {
    userId: string;
    tokenHash: string;
    expiresAt: Date;
  }): Promise<void> {
    const now = this.nowIso();
    // Invalidate any previously issued unused reset tokens so only the newest link stays valid.
    for (const existing of this.resetByHash.values()) {
      if (existing.userId === input.userId && !existing.usedAt) {
        existing.usedAt = now;
      }
    }
    const rec: InternalPasswordResetToken = {
      id: crypto.randomUUID(),
      userId: input.userId,
      tokenHash: input.tokenHash,
      expiresAt: input.expiresAt.toISOString(),
      usedAt: null,
      createdAt: now,
    };
    this.resetByHash.set(rec.tokenHash, rec);
  }

  async consumePasswordResetAndUpdateHash(input: {
    tokenHash: string;
    newPasswordHash: string;
    requestId: string;
  }): Promise<{ userId: string; email: string } | null> {
    const rec = this.resetByHash.get(input.tokenHash);
    if (!rec || rec.usedAt || new Date(rec.expiresAt).getTime() <= Date.now()) {
      return null;
    }
    const u = this.users.get(rec.userId);
    if (!u || !u.isActive) return null;

    const now = this.nowIso();
    rec.usedAt = now;
    // Invalidate any other outstanding reset tokens for this user
    for (const other of this.resetByHash.values()) {
      if (other.userId === u.id && !other.usedAt) other.usedAt = now;
    }

    u.passwordHash = input.newPasswordHash;
    u.failedLoginAttempts = 0;
    u.lockedUntil = null;
    u.passwordChangedAt = now;

    await this.revokeAllUserSessions(u.id, 'password_reset');

    const mem = [...this.memberships.values()].find((m) => m.userId === u.id && m.isActive);
    if (mem) {
      await this.appendAuditLog({
        tenantId: mem.tenantId,
        actorUserId: u.id,
        actorRole: mem.role,
        action: 'PASSWORD_RESET_COMPLETED',
        entityType: 'user',
        entityId: u.id,
        metadata: {},
        requestId: input.requestId,
      });
    }
    return { userId: u.id, email: u.email };
  }

  async updateUserPassword(input: {
    actor: ActorContext;
    newPasswordHash: string;
    currentSessionId: string;
  }): Promise<void> {
    const u = this.users.get(input.actor.userId);
    if (!u) throw new AppError(404, 'USER_NOT_FOUND', 'Account not found.');
    u.passwordHash = input.newPasswordHash;
    u.passwordChangedAt = this.nowIso();
    u.failedLoginAttempts = 0;
    u.lockedUntil = null;
    await this.revokeAllUserSessions(u.id, 'password_changed', {
      exceptSessionId: input.currentSessionId,
    });
    await this.appendAuditLog({
      tenantId: input.actor.tenantId,
      actorUserId: input.actor.userId,
      actorRole: input.actor.role,
      action: 'PASSWORD_CHANGED',
      entityType: 'user',
      entityId: input.actor.userId,
      metadata: {},
      requestId: input.actor.requestId,
    });
  }

  async listStaffMembers(actor: ActorContext): Promise<StaffMemberDto[]> {
    return [...this.memberships.values()]
      .filter((m) => m.tenantId === actor.tenantId && m.role !== 'SUPER_ADMIN')
      .map((m) => {
        const u = this.users.get(m.userId);
        return {
          membershipId: m.id,
          userId: m.userId,
          email: u?.email ?? 'unknown',
          fullName: u?.fullName ?? 'Unknown',
          role: m.role as Exclude<RoleKey, 'SUPER_ADMIN'>,
          isActive: m.isActive,
          lastLoginAt: u?.lastLoginAt ?? null,
          lockedUntil:
            u?.lockedUntil && new Date(u.lockedUntil).getTime() > Date.now() ? u.lockedUntil : null,
          createdAt: m.createdAt,
        };
      })
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async listStaffInvites(actor: ActorContext): Promise<StaffInviteDto[]> {
    return [...this.invitesById.values()]
      .filter((inv) => inv.tenantId === actor.tenantId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((inv) => ({
        id: inv.id,
        tenantId: inv.tenantId,
        email: inv.email,
        fullName: inv.fullName,
        role: inv.role,
        expiresAt: inv.expiresAt,
        acceptedAt: inv.acceptedAt,
        revokedAt: inv.revokedAt,
        createdAt: inv.createdAt,
        status: computeInviteStatus(inv),
      }));
  }

  async createStaffInvite(
    actor: ActorContext,
    input: {
      email: string;
      fullName: string;
      role: Exclude<RoleKey, 'SUPER_ADMIN'>;
      tokenHash: string;
      expiresAt: Date;
    },
  ): Promise<StaffInviteDto> {
    assertStaffRoleAuthority(actor.role, input.role);
    const normalizedEmail = input.email.toLowerCase();

    const existingUserId = this.userByEmail.get(normalizedEmail);
    if (existingUserId) {
      const existingMem = [...this.memberships.values()].find(
        (m) => m.tenantId === actor.tenantId && m.userId === existingUserId && m.isActive,
      );
      if (existingMem) {
        throw new AppError(
          409,
          'MEMBER_ALREADY_EXISTS',
          'A staff member with this email is already active in this restaurant.',
        );
      }
    }

    const pendingDup = [...this.invitesById.values()].find(
      (i) =>
        i.tenantId === actor.tenantId &&
        i.email === normalizedEmail &&
        computeInviteStatus(i) === 'PENDING',
    );
    if (pendingDup) {
      throw new AppError(
        409,
        'INVITE_ALREADY_PENDING',
        'A pending invitation already exists for this email. Revoke it first to send a new one.',
      );
    }

    const now = this.nowIso();
    const inv: InternalStaffInvite = {
      id: crypto.randomUUID(),
      tenantId: actor.tenantId,
      email: normalizedEmail,
      fullName: input.fullName,
      role: input.role,
      tokenHash: input.tokenHash,
      invitedByMembershipId: actor.membershipId,
      expiresAt: input.expiresAt.toISOString(),
      acceptedAt: null,
      revokedAt: null,
      createdAt: now,
    };
    this.invitesById.set(inv.id, inv);
    this.inviteIdByHash.set(inv.tokenHash, inv.id);

    await this.appendAuditLog({
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'STAFF_INVITED',
      entityType: 'staff_invite',
      entityId: inv.id,
      metadata: { email: inv.email, role: inv.role },
      requestId: actor.requestId,
    });

    return {
      id: inv.id,
      tenantId: inv.tenantId,
      email: inv.email,
      fullName: inv.fullName,
      role: inv.role,
      expiresAt: inv.expiresAt,
      acceptedAt: null,
      revokedAt: null,
      createdAt: inv.createdAt,
      status: 'PENDING',
    };
  }

  async revokeStaffInvite(actor: ActorContext, inviteId: string): Promise<StaffInviteDto> {
    const inv = this.invitesById.get(inviteId);
    if (!inv || inv.tenantId !== actor.tenantId) {
      throw new AppError(404, 'INVITE_NOT_FOUND', 'Invitation not found.');
    }
    assertStaffRoleAuthority(actor.role, inv.role);
    if (inv.acceptedAt) {
      throw new AppError(409, 'INVITE_ALREADY_ACCEPTED', 'Accepted invitations cannot be revoked.');
    }
    if (!inv.revokedAt) {
      inv.revokedAt = this.nowIso();
      await this.appendAuditLog({
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'STAFF_INVITE_REVOKED',
        entityType: 'staff_invite',
        entityId: inv.id,
        metadata: { email: inv.email, role: inv.role },
        requestId: actor.requestId,
      });
    }
    return {
      id: inv.id,
      tenantId: inv.tenantId,
      email: inv.email,
      fullName: inv.fullName,
      role: inv.role,
      expiresAt: inv.expiresAt,
      acceptedAt: inv.acceptedAt,
      revokedAt: inv.revokedAt,
      createdAt: inv.createdAt,
      status: computeInviteStatus(inv),
    };
  }

  async getPublicInvitePreview(tokenHash: string): Promise<PublicInvitePreviewDto | null> {
    const invId = this.inviteIdByHash.get(tokenHash);
    if (!invId) return null;
    const inv = this.invitesById.get(invId);
    if (!inv || computeInviteStatus(inv) !== 'PENDING') return null;
    const tenant = this.tenants.get(inv.tenantId);
    if (!tenant) return null;
    return {
      tenantSlug: tenant.slug,
      restaurantName: tenant.displayName,
      email: inv.email,
      fullName: inv.fullName,
      role: inv.role,
      expiresAt: inv.expiresAt,
    };
  }

  async acceptStaffInvite(input: {
    tokenHash: string;
    fullName?: string;
    passwordHash: string;
    requestId: string;
  }): Promise<{
    userId: string;
    tenantId: string;
    tenantSlug: string;
    membershipId: string;
    role: Exclude<RoleKey, 'SUPER_ADMIN'>;
  }> {
    const invId = this.inviteIdByHash.get(input.tokenHash);
    if (!invId) {
      throw new AppError(404, 'INVITE_INVALID', 'This invitation link is invalid or expired.');
    }
    const inv = this.invitesById.get(invId);
    if (!inv || computeInviteStatus(inv) !== 'PENDING') {
      throw new AppError(410, 'INVITE_EXPIRED_OR_USED', 'This invitation link is no longer valid.');
    }
    const tenant = this.assertTenant(inv.tenantId);

    if (this.userByEmail.has(inv.email)) {
      throw new AppError(
        409,
        'EMAIL_ALREADY_REGISTERED',
        'An account with this email already exists. Ask your administrator for a different email.',
      );
    }

    const now = this.nowIso();
    const user: InternalUser = {
      id: crypto.randomUUID(),
      email: inv.email,
      fullName: input.fullName?.trim() || inv.fullName,
      passwordHash: input.passwordHash,
      isActive: true,
      failedLoginAttempts: 0,
      lockedUntil: null,
      lastLoginAt: now,
      passwordChangedAt: now,
      createdAt: now,
    };
    this.users.set(user.id, user);
    this.userByEmail.set(user.email, user.id);

    const membership: InternalMembership = {
      id: crypto.randomUUID(),
      tenantId: tenant.id,
      userId: user.id,
      role: inv.role,
      isActive: true,
      createdAt: now,
    };
    this.memberships.set(membership.id, membership);
    inv.acceptedAt = now;

    await this.appendAuditLog({
      tenantId: tenant.id,
      actorUserId: user.id,
      actorRole: inv.role,
      action: 'STAFF_INVITE_ACCEPTED',
      entityType: 'tenant_membership',
      entityId: membership.id,
      metadata: { email: user.email, role: inv.role, inviteId: inv.id },
      requestId: input.requestId,
    });

    return {
      userId: user.id,
      tenantId: tenant.id,
      tenantSlug: tenant.slug,
      membershipId: membership.id,
      role: inv.role,
    };
  }

  private countActiveOwners(tenantId: string): number {
    return [...this.memberships.values()].filter(
      (m) => m.tenantId === tenantId && m.role === 'OWNER' && m.isActive,
    ).length;
  }

  async updateStaffRole(
    actor: ActorContext,
    membershipId: string,
    newRole: Exclude<RoleKey, 'SUPER_ADMIN'>,
  ): Promise<StaffMemberDto> {
    const m = this.memberships.get(membershipId);
    if (!m || m.tenantId !== actor.tenantId || m.role === 'SUPER_ADMIN') {
      throw new AppError(404, 'STAFF_MEMBER_NOT_FOUND', 'Staff member not found.');
    }
    assertStaffRoleAuthority(actor.role, m.role);
    assertStaffRoleAuthority(actor.role, newRole);

    if (m.role === 'OWNER' && newRole !== 'OWNER' && m.isActive && this.countActiveOwners(actor.tenantId) <= 1) {
      throw new AppError(
        409,
        'LAST_OWNER_REQUIRED',
        'A restaurant must keep at least one active Owner.',
      );
    }

    const oldRole = m.role;
    m.role = newRole;

    // Immediately revoke all active sessions for this member so new permissions take effect cleanly.
    await this.revokeAllUserSessions(m.userId, 'role_changed', { tenantId: actor.tenantId });

    await this.appendAuditLog({
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'STAFF_ROLE_CHANGED',
      entityType: 'tenant_membership',
      entityId: m.id,
      metadata: { oldRole, newRole },
      requestId: actor.requestId,
    });

    const u = this.users.get(m.userId);
    return {
      membershipId: m.id,
      userId: m.userId,
      email: u?.email ?? 'unknown',
      fullName: u?.fullName ?? 'Unknown',
      role: m.role,
      isActive: m.isActive,
      lastLoginAt: u?.lastLoginAt ?? null,
      lockedUntil:
        u?.lockedUntil && new Date(u.lockedUntil).getTime() > Date.now() ? u.lockedUntil : null,
      createdAt: m.createdAt,
    };
  }

  async setStaffActiveStatus(
    actor: ActorContext,
    membershipId: string,
    isActive: boolean,
  ): Promise<StaffMemberDto> {
    const m = this.memberships.get(membershipId);
    if (!m || m.tenantId !== actor.tenantId || m.role === 'SUPER_ADMIN') {
      throw new AppError(404, 'STAFF_MEMBER_NOT_FOUND', 'Staff member not found.');
    }
    assertStaffRoleAuthority(actor.role, m.role);

    if (!isActive && m.id === actor.membershipId) {
      throw new AppError(409, 'CANNOT_DEACTIVATE_SELF', 'You cannot deactivate your own account.');
    }
    if (!isActive && m.role === 'OWNER' && m.isActive && this.countActiveOwners(actor.tenantId) <= 1) {
      throw new AppError(
        409,
        'LAST_OWNER_REQUIRED',
        'A restaurant must keep at least one active Owner.',
      );
    }

    m.isActive = isActive;
    let revokedSessions = 0;
    if (!isActive) {
      revokedSessions = await this.revokeAllUserSessions(m.userId, 'staff_deactivated', {
        tenantId: actor.tenantId,
      });
    }

    await this.appendAuditLog({
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: isActive ? 'STAFF_ACTIVATED' : 'STAFF_DEACTIVATED',
      entityType: 'tenant_membership',
      entityId: m.id,
      metadata: { revokedSessions },
      requestId: actor.requestId,
    });

    const u = this.users.get(m.userId);
    return {
      membershipId: m.id,
      userId: m.userId,
      email: u?.email ?? 'unknown',
      fullName: u?.fullName ?? 'Unknown',
      role: m.role,
      isActive: m.isActive,
      lastLoginAt: u?.lastLoginAt ?? null,
      lockedUntil:
        u?.lockedUntil && new Date(u.lockedUntil).getTime() > Date.now() ? u.lockedUntil : null,
      createdAt: m.createdAt,
    };
  }

  async createDevRoleMembership(
    tenantId: string,
    role: Exclude<RoleKey, 'SUPER_ADMIN'>,
  ): Promise<{ userId: string; email: string; fullName: string; membershipId: string }> {
    const tenant = this.assertTenant(tenantId);
    const email = `${role.toLowerCase()}@${tenant.slug}.local.dev`;
    let userId = this.userByEmail.get(email);
    let user = userId ? this.users.get(userId) : undefined;
    const now = this.nowIso();
    if (!user) {
      user = {
        id: crypto.randomUUID(),
        email,
        fullName: `${role.replaceAll('_', ' ')} (${tenant.displayName})`,
        passwordHash: 'DEV_PREVIEW_NO_PASSWORD',
        isActive: true,
        failedLoginAttempts: 0,
        lockedUntil: null,
        lastLoginAt: null,
        passwordChangedAt: null,
        createdAt: now,
      };
      this.users.set(user.id, user);
      this.userByEmail.set(email, user.id);
    }

    let membership = [...this.memberships.values()].find(
      (m) => m.tenantId === tenant.id && m.userId === user.id,
    );
    if (!membership) {
      membership = {
        id: crypto.randomUUID(),
        tenantId: tenant.id,
        userId: user.id,
        role,
        isActive: true,
        createdAt: now,
      };
      this.memberships.set(membership.id, membership);
    } else {
      membership.role = role;
      membership.isActive = true;
    }

    return {
      userId: user.id,
      email: user.email,
      fullName: user.fullName,
      membershipId: membership.id,
    };
  }

  async onboardRestaurant(input: OnboardRestaurantInput): Promise<OnboardRestaurantResult> {
    const normalizedSlug = input.slug.toLowerCase();
    if (this.tenantBySlug.has(normalizedSlug)) {
      throw new AppError(
        409,
        'DUPLICATE_SLUG',
        `Restaurant identifier "${normalizedSlug}" is already registered.`,
      );
    }

    const normalizedEmail = input.ownerEmail.toLowerCase();
    const now = this.nowIso();

    const taxRegistered = Boolean(input.taxRegistered ?? input.gstRegistered ?? false);
    const gstRegistered = Boolean(input.gstRegistered ?? (taxRegistered && input.countryCode === 'IN' && (input.taxName?.toUpperCase() === 'GST' || !input.taxName)));
    const resolvedTaxId = taxRegistered ? (input.taxId ?? input.gstin ?? null) : null;
    const resolvedGstin =
      gstRegistered && input.gstin
        ? input.gstin
        : gstRegistered && resolvedTaxId && /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/.test(resolvedTaxId.toUpperCase())
          ? resolvedTaxId.toUpperCase()
          : null;

    const restaurant: RestaurantProfileDto = {
      id: crypto.randomUUID(),
      slug: normalizedSlug,
      legalName: input.legalName,
      displayName: input.displayName,
      countryCode: input.countryCode ? input.countryCode.toUpperCase() : null,
      timeZone: input.timeZone ?? null,
      currencyCode: input.currencyCode ? input.currencyCode.toUpperCase() : null,
      taxRegistered,
      taxName: input.taxName ?? (gstRegistered ? 'GST' : null),
      taxId: resolvedTaxId,
      taxInclusive: Boolean(input.taxInclusive ?? false),
      gstin: resolvedGstin,
      gstRegistered,
      defaultTaxRateBps: input.defaultTaxRateBps,
      contactEmail: normalizedEmail,
      contactPhone: input.contactPhone ?? null,
      addressLine: input.addressLine ?? null,
      addressLine2: input.addressLine2 ?? null,
      city: input.city ?? null,
      state: input.state ?? null,
      postalCode: input.postalCode ?? null,
      isActive: true,
      settings: { ...DEFAULT_SETTINGS },
      createdAt: now,
      updatedAt: now,
    };

    if (this.userByEmail.has(normalizedEmail)) {
      throw new AppError(
        409,
        'EMAIL_ALREADY_REGISTERED',
        'An account with this email already exists. Sign in first to add another restaurant.',
      );
    }

    const user: InternalUser = {
      id: crypto.randomUUID(),
      email: normalizedEmail,
      fullName: input.ownerName,
      passwordHash: input.ownerPasswordHash,
      isActive: true,
      failedLoginAttempts: 0,
      lockedUntil: null,
      lastLoginAt: now,
      passwordChangedAt: now,
      createdAt: now,
    };
    this.users.set(user.id, user);
    this.userByEmail.set(normalizedEmail, user.id);

    const membership: InternalMembership = {
      id: crypto.randomUUID(),
      tenantId: restaurant.id,
      userId: user.id,
      role: 'OWNER',
      isActive: true,
      createdAt: now,
    };

    this.tenants.set(restaurant.id, restaurant);
    this.tenantBySlug.set(normalizedSlug, restaurant.id);
    this.memberships.set(membership.id, membership);

    await this.appendAuditLog({
      tenantId: restaurant.id,
      actorUserId: user.id,
      actorRole: 'OWNER',
      action: 'RESTAURANT_REGISTERED',
      entityType: 'tenant',
      entityId: restaurant.id,
      metadata: { slug: restaurant.slug, gstRegistered: restaurant.gstRegistered },
      requestId: input.requestId,
    });

    return {
      restaurant: structuredClone(restaurant),
      ownerUser: { id: user.id, email: user.email, fullName: user.fullName },
      membership: { id: membership.id, role: 'OWNER' },
    };
  }

  async getRestaurantProfile(actor: ActorContext): Promise<RestaurantProfileDto> {
    return structuredClone(this.assertTenant(actor.tenantId));
  }

  async updateRestaurantProfile(
    actor: ActorContext,
    input: UpdateRestaurantProfileInput,
  ): Promise<RestaurantProfileDto> {
    const tenant = this.assertTenant(actor.tenantId);

    if (input.legalName !== undefined) tenant.legalName = input.legalName;
    if (input.displayName !== undefined) tenant.displayName = input.displayName;
    if (input.countryCode !== undefined) tenant.countryCode = input.countryCode ? input.countryCode.toUpperCase() : null;
    if (input.currencyCode !== undefined) tenant.currencyCode = input.currencyCode ? input.currencyCode.toUpperCase() : null;
    if (input.timeZone !== undefined) tenant.timeZone = input.timeZone;
    if (input.contactEmail !== undefined) tenant.contactEmail = input.contactEmail;
    if (input.contactPhone !== undefined) tenant.contactPhone = input.contactPhone;
    if (input.addressLine !== undefined) tenant.addressLine = input.addressLine;
    if (input.addressLine2 !== undefined) tenant.addressLine2 = input.addressLine2;
    if (input.city !== undefined) tenant.city = input.city;
    if (input.state !== undefined) tenant.state = input.state;
    if (input.postalCode !== undefined) tenant.postalCode = input.postalCode;
    if (input.taxName !== undefined) tenant.taxName = input.taxName;
    if (input.taxInclusive !== undefined) tenant.taxInclusive = input.taxInclusive;
    if (input.taxRegistered !== undefined) tenant.taxRegistered = input.taxRegistered;
    if (input.taxId !== undefined) tenant.taxId = input.taxId;
    if (input.gstRegistered !== undefined) {
      tenant.gstRegistered = input.gstRegistered;
      if (input.taxRegistered === undefined) {
        tenant.taxRegistered = input.gstRegistered;
      }
    }
    if (input.gstin !== undefined) {
      tenant.gstin = input.gstin;
      if (input.taxId === undefined && input.gstin !== null) {
        tenant.taxId = input.gstin;
      }
    }
    if (!tenant.taxRegistered) {
      tenant.taxId = null;
      tenant.gstin = null;
      tenant.gstRegistered = false;
    } else if (!tenant.gstRegistered) {
      tenant.gstin = null;
    }
    if (input.defaultTaxRateBps !== undefined) tenant.defaultTaxRateBps = input.defaultTaxRateBps;
    if (input.settings) {
      tenant.settings = {
        ...tenant.settings,
        ...input.settings,
        prepaidOnly: true,
      };
    }
    tenant.updatedAt = this.nowIso();

    await this.appendAuditLog({
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'RESTAURANT_PROFILE_UPDATED',
      entityType: 'tenant',
      entityId: actor.tenantId,
      metadata: { updatedFields: Object.keys(input) },
      requestId: actor.requestId,
    });

    return structuredClone(tenant);
  }

  async setRestaurantActiveStatus(
    actor: ActorContext,
    isActive: boolean,
    reason?: string,
  ): Promise<RestaurantProfileDto> {
    const tenant = this.assertTenant(actor.tenantId);
    tenant.isActive = isActive;
    tenant.updatedAt = this.nowIso();

    await this.appendAuditLog({
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: isActive ? 'RESTAURANT_ACTIVATED' : 'RESTAURANT_DEACTIVATED',
      entityType: 'tenant',
      entityId: actor.tenantId,
      metadata: { reason: reason ?? null },
      requestId: actor.requestId,
    });

    return structuredClone(tenant);
  }

  async listCategories(actor: ActorContext, includeArchived = false): Promise<MenuCategoryDto[]> {
    return [...this.categories.values()]
      .filter(
        (c) => c.tenantId === actor.tenantId && (includeArchived || c.archivedAt === null),
      )
      .sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt.localeCompare(b.createdAt))
      .map((c) => structuredClone(c));
  }

  async createCategory(actor: ActorContext, input: CreateCategoryInput): Promise<MenuCategoryDto> {
    const normalizedName = input.name.toLowerCase();
    const duplicate = [...this.categories.values()].find(
      (c) =>
        c.tenantId === actor.tenantId &&
        c.archivedAt === null &&
        c.name.toLowerCase() === normalizedName,
    );
    if (duplicate) {
      throw new AppError(
        409,
        'DUPLICATE_CATEGORY',
        `Category "${input.name}" already exists for this restaurant.`,
      );
    }

    const now = this.nowIso();
    const category: MenuCategoryDto = {
      id: crypto.randomUUID(),
      tenantId: actor.tenantId,
      name: input.name,
      description: input.description ?? null,
      sortOrder: input.sortOrder,
      isActive: input.isActive,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.categories.set(category.id, category);

    await this.appendAuditLog({
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'CATEGORY_CREATED',
      entityType: 'menu_category',
      entityId: category.id,
      metadata: { name: category.name },
      requestId: actor.requestId,
    });

    return structuredClone(category);
  }

  async updateCategory(
    actor: ActorContext,
    categoryId: string,
    input: UpdateCategoryInput,
  ): Promise<MenuCategoryDto> {
    const category = this.categories.get(categoryId);
    if (!category || category.tenantId !== actor.tenantId || category.archivedAt !== null) {
      throw new AppError(404, 'CATEGORY_NOT_FOUND', 'Menu category not found.');
    }

    if (input.name !== undefined) {
      const normalized = input.name.toLowerCase();
      const dup = [...this.categories.values()].find(
        (c) =>
          c.tenantId === actor.tenantId &&
          c.id !== categoryId &&
          c.archivedAt === null &&
          c.name.toLowerCase() === normalized,
      );
      if (dup) {
        throw new AppError(
          409,
          'DUPLICATE_CATEGORY',
          `Category "${input.name}" already exists for this restaurant.`,
        );
      }
      category.name = input.name;
    }

    if (input.description !== undefined) category.description = input.description;
    if (input.sortOrder !== undefined) category.sortOrder = input.sortOrder;
    if (input.isActive !== undefined) category.isActive = input.isActive;
    category.updatedAt = this.nowIso();

    await this.appendAuditLog({
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'CATEGORY_UPDATED',
      entityType: 'menu_category',
      entityId: category.id,
      metadata: { updatedFields: Object.keys(input) },
      requestId: actor.requestId,
    });

    return structuredClone(category);
  }

  async reorderCategories(actor: ActorContext, orderedIds: string[]): Promise<MenuCategoryDto[]> {
    for (const id of orderedIds) {
      const cat = this.categories.get(id);
      if (!cat || cat.tenantId !== actor.tenantId || cat.archivedAt !== null) {
        throw new AppError(404, 'CATEGORY_NOT_FOUND', 'One or more categories were not found.');
      }
    }
    const now = this.nowIso();
    orderedIds.forEach((id, idx) => {
      const cat = this.categories.get(id)!;
      cat.sortOrder = idx;
      cat.updatedAt = now;
    });

    await this.appendAuditLog({
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'CATEGORIES_REORDERED',
      entityType: 'menu_category',
      entityId: null,
      metadata: { count: orderedIds.length },
      requestId: actor.requestId,
    });

    return this.listCategories(actor, false);
  }

  async deleteOrArchiveCategory(
    actor: ActorContext,
    categoryId: string,
  ): Promise<{ archived: true }> {
    const category = this.categories.get(categoryId);
    if (!category || category.tenantId !== actor.tenantId || category.archivedAt !== null) {
      throw new AppError(404, 'CATEGORY_NOT_FOUND', 'Menu category not found.');
    }

    const activeItemsCount = [...this.menuItems.values()].filter(
      (i) => i.tenantId === actor.tenantId && i.categoryId === categoryId && i.archivedAt === null,
    ).length;

    if (activeItemsCount > 0) {
      throw new AppError(
        409,
        'CATEGORY_NOT_EMPTY',
        'Archive or move active menu items before deleting this category.',
      );
    }

    category.archivedAt = this.nowIso();
    category.isActive = false;
    category.updatedAt = category.archivedAt;

    await this.appendAuditLog({
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'CATEGORY_ARCHIVED',
      entityType: 'menu_category',
      entityId: categoryId,
      metadata: { name: category.name },
      requestId: actor.requestId,
    });

    return { archived: true };
  }

  async listMenuItems(
    actor: ActorContext,
    options?: { categoryId?: string; includeArchived?: boolean },
  ): Promise<MenuItemDto[]> {
    return [...this.menuItems.values()]
      .filter((i) => {
        if (i.tenantId !== actor.tenantId) return false;
        if (!options?.includeArchived && i.archivedAt !== null) return false;
        if (options?.categoryId && i.categoryId !== options.categoryId) return false;
        return true;
      })
      .sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt.localeCompare(b.createdAt))
      .map((i) => structuredClone(i));
  }

  async createMenuItem(actor: ActorContext, input: CreateMenuItemInput): Promise<MenuItemDto> {
    const category = this.categories.get(input.categoryId);
    if (!category || category.tenantId !== actor.tenantId || category.archivedAt !== null) {
      throw new AppError(
        404,
        'CATEGORY_NOT_FOUND',
        'Target category does not exist for this restaurant.',
      );
    }

    const now = this.nowIso();
    const item: MenuItemDto = {
      id: crypto.randomUUID(),
      tenantId: actor.tenantId,
      categoryId: input.categoryId,
      name: input.name,
      description: input.description ?? null,
      pricePaise: input.pricePaise,
      taxRateBps: input.taxRateBps,
      imageUrl: input.imageUrl ?? null,
      isVeg: input.isVeg,
      isAvailable: input.isAvailable,
      isActive: true,
      sortOrder: input.sortOrder,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.menuItems.set(item.id, item);

    await this.appendAuditLog({
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'MENU_ITEM_CREATED',
      entityType: 'menu_item',
      entityId: item.id,
      metadata: { name: item.name, pricePaise: item.pricePaise, categoryId: item.categoryId },
      requestId: actor.requestId,
    });

    return structuredClone(item);
  }

  async updateMenuItem(
    actor: ActorContext,
    itemId: string,
    input: UpdateMenuItemInput,
  ): Promise<MenuItemDto> {
    const item = this.menuItems.get(itemId);
    if (!item || item.tenantId !== actor.tenantId || item.archivedAt !== null) {
      throw new AppError(404, 'MENU_ITEM_NOT_FOUND', 'Menu item not found.');
    }

    if (input.categoryId !== undefined) {
      const cat = this.categories.get(input.categoryId);
      if (!cat || cat.tenantId !== actor.tenantId || cat.archivedAt !== null) {
        throw new AppError(404, 'CATEGORY_NOT_FOUND', 'Target category not found.');
      }
      item.categoryId = input.categoryId;
    }

    const previousPrice = item.pricePaise;
    if (input.name !== undefined) item.name = input.name;
    if (input.description !== undefined) item.description = input.description;
    if (input.pricePaise !== undefined) item.pricePaise = input.pricePaise;
    if (input.taxRateBps !== undefined) item.taxRateBps = input.taxRateBps;
    if (input.imageUrl !== undefined) item.imageUrl = input.imageUrl;
    if (input.isVeg !== undefined) item.isVeg = input.isVeg;
    if (input.isAvailable !== undefined) item.isAvailable = input.isAvailable;
    if (input.sortOrder !== undefined) item.sortOrder = input.sortOrder;
    item.updatedAt = this.nowIso();

    await this.appendAuditLog({
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: previousPrice !== item.pricePaise ? 'MENU_ITEM_PRICE_CHANGED' : 'MENU_ITEM_UPDATED',
      entityType: 'menu_item',
      entityId: item.id,
      metadata: {
        updatedFields: Object.keys(input),
        ...(previousPrice !== item.pricePaise
          ? { previousPricePaise: previousPrice, newPricePaise: item.pricePaise }
          : {}),
      },
      requestId: actor.requestId,
    });

    return structuredClone(item);
  }

  async setMenuItemAvailability(
    actor: ActorContext,
    itemId: string,
    isAvailable: boolean,
  ): Promise<MenuItemDto> {
    const item = this.menuItems.get(itemId);
    if (!item || item.tenantId !== actor.tenantId || item.archivedAt !== null) {
      throw new AppError(404, 'MENU_ITEM_NOT_FOUND', 'Menu item not found.');
    }

    item.isAvailable = isAvailable;
    item.updatedAt = this.nowIso();

    await this.appendAuditLog({
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'MENU_ITEM_AVAILABILITY_TOGGLED',
      entityType: 'menu_item',
      entityId: item.id,
      metadata: { name: item.name, isAvailable },
      requestId: actor.requestId,
    });

    return structuredClone(item);
  }

  async archiveMenuItem(actor: ActorContext, itemId: string): Promise<MenuItemDto> {
    const item = this.menuItems.get(itemId);
    if (!item || item.tenantId !== actor.tenantId || item.archivedAt !== null) {
      throw new AppError(404, 'MENU_ITEM_NOT_FOUND', 'Menu item not found.');
    }

    const now = this.nowIso();
    item.archivedAt = now;
    item.isActive = false;
    item.isAvailable = false;
    item.updatedAt = now;

    await this.appendAuditLog({
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'MENU_ITEM_ARCHIVED',
      entityType: 'menu_item',
      entityId: item.id,
      metadata: { name: item.name },
      requestId: actor.requestId,
    });

    return structuredClone(item);
  }

  async reorderMenuItems(actor: ActorContext, orderedIds: string[]): Promise<MenuItemDto[]> {
    for (const id of orderedIds) {
      const item = this.menuItems.get(id);
      if (!item || item.tenantId !== actor.tenantId || item.archivedAt !== null) {
        throw new AppError(404, 'MENU_ITEM_NOT_FOUND', 'One or more menu items were not found.');
      }
    }
    const now = this.nowIso();
    orderedIds.forEach((id, idx) => {
      const item = this.menuItems.get(id)!;
      item.sortOrder = idx;
      item.updatedAt = now;
    });

    await this.appendAuditLog({
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'MENU_ITEMS_REORDERED',
      entityType: 'menu_item',
      entityId: null,
      metadata: { count: orderedIds.length },
      requestId: actor.requestId,
    });

    return this.listMenuItems(actor);
  }

  private assertActiveMenuItem(actor: ActorContext, itemId: string): MenuItemDto {
    const item = this.menuItems.get(itemId);
    if (!item || item.tenantId !== actor.tenantId || item.archivedAt !== null) {
      throw new AppError(404, 'MENU_ITEM_NOT_FOUND', 'Menu item not found.');
    }
    return item;
  }

  async listItemVariants(actor: ActorContext, itemId: string): Promise<MenuItemVariantDto[]> {
    this.assertActiveMenuItem(actor, itemId);
    return [...this.menuItemVariants.values()]
      .filter((v) => v.tenantId === actor.tenantId && v.menuItemId === itemId)
      .sort((a, b) => a.sortOrder - b.sortOrder || a.label.localeCompare(b.label))
      .map((v) => structuredClone(v));
  }

  async createItemVariant(
    actor: ActorContext,
    itemId: string,
    input: CreateVariantInput,
  ): Promise<MenuItemVariantDto> {
    const item = this.assertActiveMenuItem(actor, itemId);
    if (item.pricePaise + input.priceDeltaMinor < 0) {
      throw new AppError(
        400,
        'INVALID_VARIANT_PRICE',
        'Variant price adjustment cannot reduce the item price below zero.',
      );
    }
    const variant: ResolvedVariantRow = {
      id: crypto.randomUUID(),
      tenantId: actor.tenantId,
      menuItemId: item.id,
      optionGroup: input.optionGroup?.trim() || null,
      label: input.label.trim(),
      priceDeltaMinor: input.priceDeltaMinor,
      isAvailable: input.isAvailable,
      sortOrder: input.sortOrder,
    };
    this.menuItemVariants.set(variant.id, variant);
    await this.appendAuditLog({
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'MENU_VARIANT_CREATED',
      entityType: 'menu_item_variant',
      entityId: variant.id,
      metadata: {
        menuItemId: item.id,
        optionGroup: variant.optionGroup,
        label: variant.label,
        priceDeltaMinor: variant.priceDeltaMinor,
      },
      requestId: actor.requestId,
    });
    return structuredClone(variant);
  }

  async updateItemVariant(
    actor: ActorContext,
    itemId: string,
    variantId: string,
    input: UpdateVariantInput,
  ): Promise<MenuItemVariantDto> {
    const item = this.assertActiveMenuItem(actor, itemId);
    const variant = this.menuItemVariants.get(variantId);
    if (!variant || variant.tenantId !== actor.tenantId || variant.menuItemId !== item.id) {
      throw new AppError(404, 'VARIANT_NOT_FOUND', 'Menu item variant not found.');
    }
    const nextDelta = input.priceDeltaMinor ?? variant.priceDeltaMinor;
    if (item.pricePaise + nextDelta < 0) {
      throw new AppError(
        400,
        'INVALID_VARIANT_PRICE',
        'Variant price adjustment cannot reduce the item price below zero.',
      );
    }
    if (input.optionGroup !== undefined) variant.optionGroup = input.optionGroup?.trim() || null;
    if (input.label !== undefined) variant.label = input.label.trim();
    if (input.priceDeltaMinor !== undefined) variant.priceDeltaMinor = input.priceDeltaMinor;
    if (input.isAvailable !== undefined) variant.isAvailable = input.isAvailable;
    if (input.sortOrder !== undefined) variant.sortOrder = input.sortOrder;

    await this.appendAuditLog({
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'MENU_VARIANT_UPDATED',
      entityType: 'menu_item_variant',
      entityId: variant.id,
      metadata: { menuItemId: item.id, updatedFields: Object.keys(input) },
      requestId: actor.requestId,
    });
    return structuredClone(variant);
  }

  async deleteItemVariant(
    actor: ActorContext,
    itemId: string,
    variantId: string,
  ): Promise<{ deleted: true }> {
    const item = this.assertActiveMenuItem(actor, itemId);
    const variant = this.menuItemVariants.get(variantId);
    if (!variant || variant.tenantId !== actor.tenantId || variant.menuItemId !== item.id) {
      throw new AppError(404, 'VARIANT_NOT_FOUND', 'Menu item variant not found.');
    }
    this.menuItemVariants.delete(variant.id);
    await this.appendAuditLog({
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'MENU_VARIANT_DELETED',
      entityType: 'menu_item_variant',
      entityId: variant.id,
      metadata: { menuItemId: item.id, label: variant.label },
      requestId: actor.requestId,
    });
    return { deleted: true };
  }

  async listItemAddons(actor: ActorContext, itemId: string): Promise<MenuItemAddonDto[]> {
    this.assertActiveMenuItem(actor, itemId);
    return [...this.menuItemAddons.values()]
      .filter((a) => a.tenantId === actor.tenantId && a.menuItemId === itemId)
      .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name))
      .map((a) => structuredClone(a));
  }

  async createItemAddon(
    actor: ActorContext,
    itemId: string,
    input: CreateAddonInput,
  ): Promise<MenuItemAddonDto> {
    const item = this.assertActiveMenuItem(actor, itemId);
    const now = this.nowIso();
    const addon: ResolvedAddonRow = {
      id: crypto.randomUUID(),
      tenantId: actor.tenantId,
      menuItemId: item.id,
      name: input.name.trim(),
      priceMinor: input.priceMinor,
      isAvailable: input.isAvailable,
      sortOrder: input.sortOrder,
      createdAt: now,
      updatedAt: now,
    };
    this.menuItemAddons.set(addon.id, addon);
    await this.appendAuditLog({
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'MENU_ADDON_CREATED',
      entityType: 'menu_item_addon',
      entityId: addon.id,
      metadata: { menuItemId: item.id, name: addon.name, priceMinor: addon.priceMinor },
      requestId: actor.requestId,
    });
    return structuredClone(addon);
  }

  async updateItemAddon(
    actor: ActorContext,
    itemId: string,
    addonId: string,
    input: UpdateAddonInput,
  ): Promise<MenuItemAddonDto> {
    const item = this.assertActiveMenuItem(actor, itemId);
    const addon = this.menuItemAddons.get(addonId);
    if (!addon || addon.tenantId !== actor.tenantId || addon.menuItemId !== item.id) {
      throw new AppError(404, 'ADDON_NOT_FOUND', 'Menu item add-on not found.');
    }
    if (input.name !== undefined) addon.name = input.name.trim();
    if (input.priceMinor !== undefined) addon.priceMinor = input.priceMinor;
    if (input.isAvailable !== undefined) addon.isAvailable = input.isAvailable;
    if (input.sortOrder !== undefined) addon.sortOrder = input.sortOrder;
    addon.updatedAt = this.nowIso();

    await this.appendAuditLog({
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'MENU_ADDON_UPDATED',
      entityType: 'menu_item_addon',
      entityId: addon.id,
      metadata: { menuItemId: item.id, updatedFields: Object.keys(input) },
      requestId: actor.requestId,
    });
    return structuredClone(addon);
  }

  async deleteItemAddon(
    actor: ActorContext,
    itemId: string,
    addonId: string,
  ): Promise<{ deleted: true }> {
    const item = this.assertActiveMenuItem(actor, itemId);
    const addon = this.menuItemAddons.get(addonId);
    if (!addon || addon.tenantId !== actor.tenantId || addon.menuItemId !== item.id) {
      throw new AppError(404, 'ADDON_NOT_FOUND', 'Menu item add-on not found.');
    }
    this.menuItemAddons.delete(addon.id);
    await this.appendAuditLog({
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'MENU_ADDON_DELETED',
      entityType: 'menu_item_addon',
      entityId: addon.id,
      metadata: { menuItemId: item.id, name: addon.name },
      requestId: actor.requestId,
    });
    return { deleted: true };
  }

  async listTables(actor: ActorContext): Promise<DiningTableDto[]> {
    return [...this.tables.values()]
      .filter((t) => t.tenantId === actor.tenantId)
      .sort((a, b) => a.tableCode.localeCompare(b.tableCode, undefined, { numeric: true }))
      .map((t) => structuredClone(t));
  }

  async getTable(actor: ActorContext, tableId: string): Promise<DiningTableDto> {
    const table = this.tables.get(tableId);
    if (!table || table.tenantId !== actor.tenantId) {
      throw new AppError(404, 'TABLE_NOT_FOUND', 'Dining table not found.');
    }
    return structuredClone(table);
  }

  async createTable(actor: ActorContext, input: CreateTableInput): Promise<DiningTableDto> {
    const code = input.tableCode.toUpperCase();
    const dup = [...this.tables.values()].find(
      (t) => t.tenantId === actor.tenantId && t.tableCode.toUpperCase() === code,
    );
    if (dup) {
      throw new AppError(
        409,
        'DUPLICATE_TABLE_CODE',
        `Table code "${code}" already exists for this restaurant.`,
      );
    }

    const now = this.nowIso();
    const table: DiningTableDto = {
      id: crypto.randomUUID(),
      tenantId: actor.tenantId,
      tableCode: code,
      displayName: input.displayName,
      seatingCapacity: input.seatingCapacity,
      qrVersion: 1,
      qrRevokedAt: null,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    };
    this.tables.set(table.id, table);

    await this.appendAuditLog({
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'TABLE_CREATED',
      entityType: 'dining_table',
      entityId: table.id,
      metadata: { tableCode: table.tableCode, seatingCapacity: table.seatingCapacity },
      requestId: actor.requestId,
    });

    return structuredClone(table);
  }

  async updateTable(
    actor: ActorContext,
    tableId: string,
    input: UpdateTableInput,
  ): Promise<DiningTableDto> {
    const table = this.tables.get(tableId);
    if (!table || table.tenantId !== actor.tenantId) {
      throw new AppError(404, 'TABLE_NOT_FOUND', 'Dining table not found.');
    }
    if (input.displayName !== undefined) table.displayName = input.displayName;
    if (input.seatingCapacity !== undefined) table.seatingCapacity = input.seatingCapacity;
    if (input.isActive !== undefined) table.isActive = input.isActive;
    table.updatedAt = this.nowIso();

    await this.appendAuditLog({
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'TABLE_UPDATED',
      entityType: 'dining_table',
      entityId: table.id,
      metadata: { updatedFields: Object.keys(input) },
      requestId: actor.requestId,
    });

    return structuredClone(table);
  }

  async rotateTableQr(actor: ActorContext, tableId: string): Promise<DiningTableDto> {
    const table = this.tables.get(tableId);
    if (!table || table.tenantId !== actor.tenantId) {
      throw new AppError(404, 'TABLE_NOT_FOUND', 'Dining table not found.');
    }
    table.qrVersion += 1;
    table.qrRevokedAt = null;
    table.updatedAt = this.nowIso();

    await this.appendAuditLog({
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'TABLE_QR_ROTATED',
      entityType: 'dining_table',
      entityId: table.id,
      metadata: { tableCode: table.tableCode, newQrVersion: table.qrVersion },
      requestId: actor.requestId,
    });

    return structuredClone(table);
  }

  async revokeTableQr(actor: ActorContext, tableId: string): Promise<DiningTableDto> {
    const table = this.tables.get(tableId);
    if (!table || table.tenantId !== actor.tenantId) {
      throw new AppError(404, 'TABLE_NOT_FOUND', 'Dining table not found.');
    }
    const now = this.nowIso();
    table.qrRevokedAt = now;
    table.updatedAt = now;

    await this.appendAuditLog({
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'TABLE_QR_REVOKED',
      entityType: 'dining_table',
      entityId: table.id,
      metadata: { tableCode: table.tableCode, qrVersion: table.qrVersion },
      requestId: actor.requestId,
    });

    return structuredClone(table);
  }

  async getPublicMenuByVerifiedQr(verified: {
    tenantId: string;
    tableId: string;
    qrVersion: number;
  }): Promise<PublicCustomerMenuDto> {
    const tenant = this.tenants.get(verified.tenantId);
    if (!tenant || !tenant.isActive) {
      throw new AppError(403, 'RESTAURANT_INACTIVE', 'This restaurant is currently unavailable.');
    }

    const table = this.tables.get(verified.tableId);
    if (!table || table.tenantId !== tenant.id) {
      throw new AppError(404, 'TABLE_NOT_FOUND', 'Invalid table QR code.');
    }
    if (!table.isActive) {
      throw new AppError(403, 'TABLE_INACTIVE', 'This dining table is currently inactive.');
    }
    if (table.qrRevokedAt !== null) {
      throw new AppError(403, 'QR_REVOKED', 'This QR code has been revoked by the restaurant.');
    }
    if (table.qrVersion !== verified.qrVersion) {
      throw new AppError(403, 'QR_VERSION_EXPIRED', 'This QR code has been replaced. Scan the latest table QR.');
    }

    const categories = [...this.categories.values()]
      .filter((c) => c.tenantId === tenant.id && c.archivedAt === null && c.isActive)
      .sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt.localeCompare(b.createdAt));

    const items = [...this.menuItems.values()]
      .filter((i) => i.tenantId === tenant.id && i.archivedAt === null && i.isActive)
      .sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt.localeCompare(b.createdAt));

    return {
      restaurant: {
        id: tenant.id,
        slug: tenant.slug,
        displayName: tenant.displayName,
        city: tenant.city,
        countryCode: tenant.countryCode,
        contactPhone: tenant.contactPhone,
        currencyCode: tenant.currencyCode,
        timeZone: tenant.timeZone,
        taxName: tenant.taxName,
        taxInclusive: tenant.taxInclusive,
        showEstimatedPrepTime: tenant.settings.showEstimatedPrepTime,
        defaultPrepMinutes: tenant.settings.defaultPrepMinutes,
        allowOrderNotes: tenant.settings.allowOrderNotes,
        ...(tenant.settings.dineInTagline ? { dineInTagline: tenant.settings.dineInTagline } : {}),
      },
      table: {
        id: table.id,
        tableCode: table.tableCode,
        displayName: table.displayName,
        qrVersion: table.qrVersion,
      },
      categories: categories.map((c) => ({
        id: c.id,
        name: c.name,
        description: c.description,
        sortOrder: c.sortOrder,
        items: items
          .filter((i) => i.categoryId === c.id)
          .map((i) => ({
            id: i.id,
            name: i.name,
            description: i.description,
            pricePaise: i.pricePaise,
            taxRateBps: i.taxRateBps,
            imageUrl: i.imageUrl,
            isVeg: i.isVeg,
            isAvailable: i.isAvailable,
            variants: [...this.menuItemVariants.values()]
              .filter((v) => v.tenantId === tenant.id && v.menuItemId === i.id)
              .sort((a, b) => a.sortOrder - b.sortOrder || a.label.localeCompare(b.label))
              .map((v) => ({
                id: v.id,
                optionGroup: v.optionGroup,
                label: v.label,
                priceDeltaMinor: v.priceDeltaMinor,
                isAvailable: v.isAvailable,
                sortOrder: v.sortOrder,
              })),
            addons: [...this.menuItemAddons.values()]
              .filter((a) => a.tenantId === tenant.id && a.menuItemId === i.id)
              .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name))
              .map((a) => ({
                id: a.id,
                name: a.name,
                priceMinor: a.priceMinor,
                isAvailable: a.isAvailable,
                sortOrder: a.sortOrder,
              })),
          })),
      })),
    };
  }

  private assertVerifiedActiveTable(verified: VerifiedQrContext): {
    tenant: RestaurantProfileDto;
    table: DiningTableDto;
  } {
    const tenant = this.tenants.get(verified.tenantId);
    if (!tenant || !tenant.isActive) {
      throw new AppError(403, 'RESTAURANT_INACTIVE', 'This restaurant is currently unavailable.');
    }
    const table = this.tables.get(verified.tableId);
    if (!table || table.tenantId !== tenant.id) {
      throw new AppError(404, 'TABLE_NOT_FOUND', 'Invalid table QR code.');
    }
    if (!table.isActive) {
      throw new AppError(403, 'TABLE_INACTIVE', 'This dining table is currently inactive.');
    }
    if (table.qrRevokedAt !== null) {
      throw new AppError(403, 'QR_REVOKED', 'This QR code has been revoked by the restaurant.');
    }
    if (table.qrVersion !== verified.qrVersion) {
      throw new AppError(403, 'QR_VERSION_EXPIRED', 'This QR code has been replaced. Scan the latest table QR.');
    }
    return { tenant, table };
  }

  async quotePublicQrOrder(
    verified: VerifiedQrContext,
    items: readonly CartLineInput[],
  ): Promise<CustomerCartQuoteDto> {
    const { tenant, table } = this.assertVerifiedActiveTable(verified);
    const { quote } = buildAuthoritativeOrderQuote({
      tenant,
      table,
      items,
      menuItemMap: this.menuItems,
      variantMap: this.menuItemVariants,
      addonMap: this.menuItemAddons,
      nowIso: this.nowIso(),
    });
    return quote;
  }

  async createPublicQrOrder(
    verified: VerifiedQrContext,
    input: CreatePublicQrOrderInput,
  ): Promise<PublicOrderCreatedDto> {
    const { tenant, table } = this.assertVerifiedActiveTable(verified);
    const idemKey = `${tenant.id}:${input.idempotencyKey}`;
    const existingId = this.orderIdByTenantIdempotency.get(idemKey);
    if (existingId) {
      const existing = this.orders.get(existingId);
      if (existing && existing.tenantId === tenant.id) {
        if (existing.tableId !== table.id) {
          throw new AppError(
            409,
            'IDEMPOTENCY_KEY_CONFLICT',
            'This order reference has already been used for another table.',
          );
        }
        return {
          order: structuredClone(existing),
          idempotentReplay: true,
          paymentRequired: true,
          paymentMode: 'prepaid_only',
          paymentProviderStatus: 'PHASE_5_NOT_CONFIGURED',
        };
      }
    }

    const now = this.nowIso();
    const { quote } = buildAuthoritativeOrderQuote({
      tenant,
      table,
      items: input.items,
      menuItemMap: this.menuItems,
      variantMap: this.menuItemVariants,
      addonMap: this.menuItemAddons,
      nowIso: now,
    });

    const tenantOrderCount = [...this.orders.values()].filter((o) => o.tenantId === tenant.id).length;
    const suffix = crypto.randomBytes(2).toString('hex').toUpperCase();
    const orderNumber = `ORD-${String(tenantOrderCount + 1).padStart(4, '0')}-${suffix}`;
    const orderId = crypto.randomUUID();

    const order: OrderDetailDto = {
      id: orderId,
      tenantId: tenant.id,
      tableId: table.id,
      tableCode: table.tableCode,
      tableDisplayName: table.displayName,
      orderNumber,
      status: 'PAYMENT_PENDING',
      itemCount: quote.lines.reduce((sum, l) => sum + l.quantity, 0),
      subtotalPaise: quote.netSubtotalMinor,
      cgstPaise: quote.primaryTaxMinor,
      sgstPaise: quote.secondaryTaxMinor,
      totalPaise: quote.totalMinor,
      currency: quote.currencyCode,
      taxName: quote.taxName,
      taxInclusive: quote.taxInclusive,
      timeZone: quote.timeZone,
      customerName: input.customerName?.trim() || null,
      customerPhone: input.customerPhone?.trim() || null,
      idempotencyKey: input.idempotencyKey,
      paymentStatus: 'NOT_INITIATED',
      createdAt: now,
      updatedAt: now,
      items: quote.lines.map((line) => ({
        id: crypto.randomUUID(),
        menuItemId: line.menuItemId,
        itemName: line.itemName,
        variantLabel: line.variantLabel,
        addons: line.addons,
        unitPriceMinor: line.unitPriceMinor,
        taxRateBps: line.taxRateBps,
        quantity: line.quantity,
        lineNetMinor: line.lineNetMinor,
        lineTaxMinor: line.lineTaxMinor,
        lineTotalMinor: line.lineTotalMinor,
        notes: line.notes,
      })),
      statusHistory: [
        {
          id: crypto.randomUUID(),
          orderId,
          fromStatus: null,
          toStatus: 'PAYMENT_PENDING',
          actorMembershipId: null,
          actorType: 'CUSTOMER',
          reason: 'Prepaid order created via signed QR',
          createdAt: now,
        },
      ],
    };

    this.orders.set(order.id, order);
    this.orderIdByTenantIdempotency.set(idemKey, order.id);

    await this.appendAuditLog({
      tenantId: tenant.id,
      actorUserId: null,
      actorRole: 'CUSTOMER',
      action: 'ORDER_CREATED_PREPAID_PENDING',
      entityType: 'order',
      entityId: order.id,
      metadata: {
        orderNumber: order.orderNumber,
        tableId: table.id,
        tableCode: table.tableCode,
        currencyCode: order.currency,
        totalMinor: order.totalPaise,
        itemCount: order.items.length,
      },
      requestId: input.requestId,
    });

    return {
      order: structuredClone(order),
      idempotentReplay: false,
      paymentRequired: true,
      paymentMode: 'prepaid_only',
      paymentProviderStatus: 'PHASE_5_NOT_CONFIGURED',
    };
  }

  async getPublicQrOrderStatus(
    verified: VerifiedQrContext,
    orderId: string,
  ): Promise<OrderDetailDto> {
    const { tenant, table } = this.assertVerifiedActiveTable(verified);
    const order = this.orders.get(orderId);
    if (!order || order.tenantId !== tenant.id || order.tableId !== table.id) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found for this table.');
    }
    return structuredClone(order);
  }

  async listOrders(actor: ActorContext, options?: OrderListOptions): Promise<OrderSummaryDto[]> {
    const limit = Math.min(Math.max(options?.limit ?? 50, 1), 100);
    const searchLower = options?.search?.trim().toLowerCase() || null;
    const fromMs = options?.fromDate ? Date.parse(options.fromDate) : null;
    const toMs = options?.toDate ? Date.parse(options.toDate) : null;

    return [...this.orders.values()]
      .filter((o) => {
        if (o.tenantId !== actor.tenantId) return false;
        if (options?.status && o.status !== options.status) return false;
        if (options?.tableId && o.tableId !== options.tableId) return false;
        if (searchLower && !o.orderNumber.toLowerCase().includes(searchLower)) return false;
        const createdMs = Date.parse(o.createdAt);
        if (fromMs !== null && !Number.isNaN(fromMs) && createdMs < fromMs) return false;
        if (toMs !== null && !Number.isNaN(toMs) && createdMs > toMs) return false;
        return true;
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit)
      .map((o) => ({
        id: o.id,
        tenantId: o.tenantId,
        tableId: o.tableId,
        tableCode: o.tableCode,
        tableDisplayName: o.tableDisplayName,
        orderNumber: o.orderNumber,
        status: o.status,
        paymentStatus: o.paymentStatus,
        itemCount: o.itemCount,
        subtotalPaise: o.subtotalPaise,
        cgstPaise: o.cgstPaise,
        sgstPaise: o.sgstPaise,
        totalPaise: o.totalPaise,
        currency: o.currency,
        createdAt: o.createdAt,
      }));
  }

  async getOrderById(actor: ActorContext, orderId: string): Promise<OrderDetailDto> {
    const order = this.orders.get(orderId);
    if (!order || order.tenantId !== actor.tenantId) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found.');
    }
    return structuredClone(order);
  }

  async transitionOrderStatus(
    actor: ActorContext,
    orderId: string,
    input: TransitionOrderStatusInput,
  ): Promise<OrderDetailDto> {
    const order = this.orders.get(orderId);
    if (!order || order.tenantId !== actor.tenantId) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found.');
    }

    if (isServerOnlyPaymentTargetStatus(input.nextStatus)) {
      throw new AppError(
        403,
        'PAYMENT_STATUS_SERVER_ONLY',
        'Payment statuses can only be changed by verified server-side payment confirmation (Phase 5).',
      );
    }

    if (!canTransitionOrderStatus(order.status, input.nextStatus)) {
      throw new AppError(
        409,
        'INVALID_ORDER_TRANSITION',
        `Cannot transition order from ${order.status} to ${input.nextStatus}.`,
      );
    }

    if (!canRolePerformOrderTransition(actor.role, order.status, input.nextStatus)) {
      throw new AppError(
        403,
        'INSUFFICIENT_PERMISSION',
        `Role ${actor.role} is not permitted to transition orders from ${order.status} to ${input.nextStatus}.`,
      );
    }

    const fromStatus = order.status;
    const now = this.nowIso();
    order.status = input.nextStatus;
    order.updatedAt = now;
    const reason = input.reason?.trim() || null;

    order.statusHistory.push({
      id: crypto.randomUUID(),
      orderId: order.id,
      fromStatus,
      toStatus: input.nextStatus,
      actorMembershipId: actor.membershipId,
      actorType: 'STAFF',
      reason,
      createdAt: now,
    });

    if (
      isKdsEligibleOrderStatus(input.nextStatus) ||
      this.kitchenTickets.has(order.id)
    ) {
      const ticket = this.ensureKitchenTicketForOrder(order, now);
      ticket.status = mapOrderStatusToTicketDbStatus(input.nextStatus);
      if (input.nextStatus === 'ACCEPTED' && !ticket.acceptedAt) {
        ticket.acceptedAt = now;
        ticket.acceptedByMembershipId = actor.membershipId;
      } else if (input.nextStatus === 'PREPARING' && !ticket.preparingStartedAt) {
        ticket.preparingStartedAt = now;
      } else if (input.nextStatus === 'READY' && !ticket.readyAt) {
        ticket.readyAt = now;
      }
      ticket.version += 1;
      ticket.updatedAt = now;
    }

    await this.appendAuditLog({
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'ORDER_STATUS_CHANGED',
      entityType: 'order',
      entityId: order.id,
      metadata: {
        orderNumber: order.orderNumber,
        fromStatus,
        toStatus: input.nextStatus,
        reason,
      },
      requestId: actor.requestId,
    });

    return structuredClone(order);
  }

  private toPublicPaymentDto(row: PaymentRecordDto & { paymentSessionId: string }): PaymentRecordDto {
    const { paymentSessionId: _session, ...rest } = row;
    return structuredClone(rest);
  }

  private assertScopedOrder(scope: PaymentOrderScope): OrderDetailDto {
    const order = this.orders.get(scope.orderId);
    if (!order || order.tenantId !== scope.tenantId) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found.');
    }
    if (scope.tableId && order.tableId !== scope.tableId) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found for this table.');
    }
    return order;
  }

  async preparePaymentAttempt(scope: PaymentOrderScope): Promise<{
    order: OrderDetailDto;
    reusablePayment: { payment: PaymentRecordDto; paymentSessionId: string } | null;
    nextAttemptNumber: number;
  }> {
    const order = this.assertScopedOrder(scope);
    if (
      order.status === 'PAID' ||
      order.status === 'ACCEPTED' ||
      order.status === 'PREPARING' ||
      order.status === 'READY' ||
      order.status === 'SERVED' ||
      order.status === 'COMPLETED'
    ) {
      throw new AppError(409, 'ORDER_ALREADY_PAID', 'This order has already been paid.');
    }
    if (order.status !== 'PAYMENT_PENDING') {
      throw new AppError(
        409,
        'ORDER_NOT_PAYABLE',
        `Cannot initiate payment while order is ${order.status}.`,
      );
    }

    const orderPayments = [...this.payments.values()]
      .filter((p) => p.tenantId === scope.tenantId && p.orderId === scope.orderId)
      .sort((a, b) => b.attemptNumber - a.attemptNumber || b.createdAt.localeCompare(a.createdAt));

    const nowMs = Date.now();
    const activePending = orderPayments.find(
      (p) =>
        p.status === 'PENDING' &&
        p.paymentSessionId &&
        (!p.expiresAt || Date.parse(p.expiresAt) > nowMs + 30_000),
    );
    if (activePending) {
      return {
        order: structuredClone(order),
        reusablePayment: {
          payment: this.toPublicPaymentDto(activePending),
          paymentSessionId: activePending.paymentSessionId,
        },
        nextAttemptNumber: activePending.attemptNumber,
      };
    }

    // Expire any stale PENDING attempts cleanly before allowing a retry attempt.
    for (const stale of orderPayments) {
      if (stale.status === 'PENDING') {
        stale.status = 'EXPIRED';
        stale.failureReason = stale.failureReason ?? 'Session expired before confirmation';
        stale.updatedAt = this.nowIso();
      }
    }

    const maxAttempt = orderPayments.reduce((max, p) => Math.max(max, p.attemptNumber), 0);
    return {
      order: structuredClone(order),
      reusablePayment: null,
      nextAttemptNumber: maxAttempt + 1,
    };
  }

  async recordCreatedPaymentSession(input: UpsertPaymentSessionInput): Promise<PaymentRecordDto> {
    const order = this.assertScopedOrder(input.scope);
    if (order.status !== 'PAYMENT_PENDING') {
      throw new AppError(
        409,
        'ORDER_NOT_PAYABLE',
        `Cannot record payment session while order is ${order.status}.`,
      );
    }
    const normalizedProvider = input.provider.trim().toUpperCase();
    const providerOrderKey = `${normalizedProvider}:${input.providerOrderId}`;
    if (this.paymentIdByProviderOrderId.has(providerOrderKey)) {
      throw new AppError(409, 'DUPLICATE_PROVIDER_ORDER_ID', 'Duplicate payment reference detected.');
    }

    const now = this.nowIso();
    const record: PaymentRecordDto & { paymentSessionId: string } = {
      id: crypto.randomUUID(),
      tenantId: order.tenantId,
      orderId: order.id,
      orderNumber: order.orderNumber,
      provider: input.provider.trim().toUpperCase(),
      providerOrderId: input.providerOrderId,
      providerPaymentId: null,
      paymentSessionId: input.paymentSessionId,
      amountMinor: order.totalPaise,
      currencyCode: order.currency.toUpperCase(),
      status: 'PENDING',
      paymentMethodSummary: null,
      failureReason: null,
      attemptNumber: input.attemptNumber,
      expiresAt: input.expiresAt,
      s2sVerifiedAt: null,
      lastVerifiedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    this.payments.set(record.id, record);
    this.paymentIdByProviderOrderId.set(`${record.provider}:${record.providerOrderId}`, record.id);
    order.paymentStatus = 'PENDING';
    order.updatedAt = now;

    await this.appendAuditLog({
      tenantId: order.tenantId,
      actorUserId: null,
      actorRole: 'CUSTOMER',
      action: 'PAYMENT_SESSION_CREATED',
      entityType: 'payment',
      entityId: record.id,
      metadata: sanitizePaymentAuditMetadata({
        orderId: order.id,
        orderNumber: order.orderNumber,
        provider: record.provider,
        providerOrderId: record.providerOrderId,
        amountMinor: record.amountMinor,
        currencyCode: record.currencyCode,
        attemptNumber: record.attemptNumber,
      }),
      requestId: input.requestId,
    });

    return this.toPublicPaymentDto(record);
  }

  async processVerifiedPaymentWebhook(
    input: ProcessVerifiedPaymentWebhookInput,
  ): Promise<PaymentWebhookResultDto> {
    const provider = input.provider.trim().toUpperCase();
    const eventKey = `${provider}:${input.eventId}`;
    const existingEvent = this.webhookEvents.get(eventKey);
    if (existingEvent) {
      return {
        eventId: input.eventId,
        processingStatus: 'IGNORED_DUPLICATE',
        duplicate: true,
        orderId: existingEvent.orderId,
        paymentId: existingEvent.orderId
          ? [...this.payments.values()].find((p) => p.orderId === existingEvent.orderId)?.id ?? null
          : null,
        orderStatus: existingEvent.orderId ? this.orders.get(existingEvent.orderId)?.status ?? null : null,
        paymentStatus: null,
        reason: 'Webhook event already processed.',
      };
    }

    const now = this.nowIso();
    const paymentId = input.providerOrderId
      ? this.paymentIdByProviderOrderId.get(`${provider}:${input.providerOrderId}`)
      : undefined;
    const payment = paymentId ? this.payments.get(paymentId) : undefined;
    const order = payment ? this.orders.get(payment.orderId) : undefined;

    if (!payment || !order || payment.tenantId !== order.tenantId || payment.provider !== provider) {
      this.webhookEvents.set(eventKey, {
        eventId: input.eventId,
        provider,
        tenantId: null,
        orderId: null,
        processingStatus: 'UNMATCHED',
        payloadSha256: input.payloadSha256,
        processedAt: now,
      });
      return {
        eventId: input.eventId,
        processingStatus: 'UNMATCHED',
        duplicate: false,
        orderId: null,
        paymentId: null,
        orderStatus: null,
        paymentStatus: null,
        reason: 'No matching payment order found.',
      };
    }

    // Strict amount & currency parity check before any state mutation.
    // Fail closed for PAID if either currency or amount is missing.
    const missingPaidParity =
      input.incomingPaymentStatus === 'PAID' &&
      (!input.reportedCurrencyCode ||
        input.reportedAmountMinor === null ||
        input.reportedAmountMinor === undefined);
    if (
      missingPaidParity ||
      (input.reportedCurrencyCode &&
        input.reportedCurrencyCode.trim().toUpperCase() !== order.currency.toUpperCase()) ||
      (input.reportedAmountMinor !== null &&
        input.reportedAmountMinor !== undefined &&
        input.reportedAmountMinor !== order.totalPaise)
    ) {
      this.webhookEvents.set(eventKey, {
        eventId: input.eventId,
        provider,
        tenantId: order.tenantId,
        orderId: order.id,
        processingStatus: 'FAILED',
        payloadSha256: input.payloadSha256,
        processedAt: now,
      });
      await this.appendAuditLog({
        tenantId: order.tenantId,
        actorUserId: null,
        actorRole: 'SYSTEM_WEBHOOK',
        action: 'PAYMENT_WEBHOOK_AMOUNT_MISMATCH',
        entityType: 'payment',
        entityId: payment.id,
        metadata: sanitizePaymentAuditMetadata({
          orderId: order.id,
          orderNumber: order.orderNumber,
          expectedAmountMinor: order.totalPaise,
          reportedAmountMinor: input.reportedAmountMinor ?? null,
          expectedCurrency: order.currency,
          reportedCurrency: input.reportedCurrencyCode ?? null,
          eventType: input.eventType,
        }),
        requestId: input.requestId,
      });
      return {
        eventId: input.eventId,
        processingStatus: 'FAILED',
        duplicate: false,
        orderId: order.id,
        paymentId: payment.id,
        orderStatus: order.status,
        paymentStatus: payment.status,
        reason: 'Reported amount or currency does not match server order total.',
      };
    }

    // Prevent duplicate providerPaymentId linked to a different payment record within the same provider.
    if (input.providerPaymentId) {
      const existingPaymentForPid = this.paymentIdByProviderPaymentId.get(`${provider}:${input.providerPaymentId}`);
      if (existingPaymentForPid && existingPaymentForPid !== payment.id) {
        this.webhookEvents.set(eventKey, {
          eventId: input.eventId,
          provider,
          tenantId: order.tenantId,
          orderId: order.id,
          processingStatus: 'FAILED',
          payloadSha256: input.payloadSha256,
          processedAt: now,
        });
        return {
          eventId: input.eventId,
          processingStatus: 'FAILED',
          duplicate: false,
          orderId: order.id,
          paymentId: payment.id,
          orderStatus: order.status,
          paymentStatus: payment.status,
          reason: 'Duplicate gateway payment ID attached to another order.',
        };
      }
    }

    const decision = evaluatePaymentWebhookTransition({
      currentPaymentStatus: payment.status as PersistedPaymentStatus,
      currentOrderStatus: order.status,
      incomingPaymentStatus: input.incomingPaymentStatus,
      incomingEventKind: input.incomingEventKind,
    });

    if (decision.action === 'IGNORE_DUPLICATE') {
      this.webhookEvents.set(eventKey, {
        eventId: input.eventId,
        provider,
        tenantId: order.tenantId,
        orderId: order.id,
        processingStatus: 'IGNORED_DUPLICATE',
        payloadSha256: input.payloadSha256,
        processedAt: now,
      });
      return {
        eventId: input.eventId,
        processingStatus: 'IGNORED_DUPLICATE',
        duplicate: true,
        orderId: order.id,
        paymentId: payment.id,
        orderStatus: order.status,
        paymentStatus: payment.status,
      };
    }

    if (decision.action === 'IGNORE_OUT_OF_ORDER') {
      this.webhookEvents.set(eventKey, {
        eventId: input.eventId,
        provider,
        tenantId: order.tenantId,
        orderId: order.id,
        processingStatus: 'IGNORED_OUT_OF_ORDER',
        payloadSha256: input.payloadSha256,
        processedAt: now,
      });
      return {
        eventId: input.eventId,
        processingStatus: 'IGNORED_OUT_OF_ORDER',
        duplicate: false,
        orderId: order.id,
        paymentId: payment.id,
        orderStatus: order.status,
        paymentStatus: payment.status,
        reason: decision.reason,
      };
    }

    // Apply verified transition atomically (ZERO Phase 6 kitchen tickets / print jobs).
    payment.status = input.incomingPaymentStatus;
    if (input.providerPaymentId) {
      payment.providerPaymentId = input.providerPaymentId;
      this.paymentIdByProviderPaymentId.set(`${provider}:${input.providerPaymentId}`, payment.id);
    }
    const methodSummary = sanitizePaymentMethodSummary(input.paymentMethodSummary);
    if (methodSummary) payment.paymentMethodSummary = methodSummary;
    const failureReason = sanitizeFailureReason(input.failureReason);
    if (failureReason) payment.failureReason = failureReason;
    if (input.s2sVerified || input.incomingPaymentStatus === 'PAID') {
      payment.s2sVerifiedAt = now;
    }
    payment.lastVerifiedAt = now;
    payment.updatedAt = now;

    order.paymentStatus = input.incomingPaymentStatus;
    const prevOrderStatus = order.status;
    if (decision.targetOrderStatus && decision.targetOrderStatus !== order.status) {
      order.status = decision.targetOrderStatus;
      order.statusHistory.push({
        id: crypto.randomUUID(),
        orderId: order.id,
        fromStatus: prevOrderStatus,
        toStatus: decision.targetOrderStatus,
        actorMembershipId: null,
        actorType: 'SYSTEM_WEBHOOK',
        reason: `Verified ${provider} webhook (${input.eventType})`,
        createdAt: now,
      });
      if (decision.targetOrderStatus === 'PAID') {
        this.ensureKitchenTicketForOrder(order, now);
      }
    }
    order.updatedAt = now;

    this.webhookEvents.set(eventKey, {
      eventId: input.eventId,
      provider,
      tenantId: order.tenantId,
      orderId: order.id,
      processingStatus: 'PROCESSED',
      payloadSha256: input.payloadSha256,
      processedAt: now,
    });

    await this.appendAuditLog({
      tenantId: order.tenantId,
      actorUserId: null,
      actorRole: 'SYSTEM_WEBHOOK',
      action:
        input.incomingPaymentStatus === 'PAID'
          ? 'PAYMENT_CONFIRMED_PAID'
          : `PAYMENT_${input.incomingPaymentStatus}`,
      entityType: 'payment',
      entityId: payment.id,
      metadata: sanitizePaymentAuditMetadata({
        orderId: order.id,
        orderNumber: order.orderNumber,
        provider,
        providerOrderId: payment.providerOrderId,
        providerPaymentId: payment.providerPaymentId,
        paymentMethodSummary: payment.paymentMethodSummary,
        amountMinor: payment.amountMinor,
        currencyCode: payment.currencyCode,
        fromOrderStatus: prevOrderStatus,
        toOrderStatus: order.status,
        s2sVerified: input.s2sVerified,
        eventType: input.eventType,
      }),
      requestId: input.requestId,
    });

    return {
      eventId: input.eventId,
      processingStatus: 'PROCESSED',
      duplicate: false,
      orderId: order.id,
      paymentId: payment.id,
      orderStatus: order.status,
      paymentStatus: payment.status,
    };
  }

  async getLatestPaymentForOrderScope(scope: PaymentOrderScope): Promise<{
    order: OrderDetailDto;
    payment: PaymentRecordDto | null;
    paymentSessionId?: string | null;
  }> {
    const order = this.assertScopedOrder(scope);
    const latest = [...this.payments.values()]
      .filter((p) => p.tenantId === scope.tenantId && p.orderId === scope.orderId)
      .sort((a, b) => b.attemptNumber - a.attemptNumber || b.createdAt.localeCompare(a.createdAt))[0];
    return {
      order: structuredClone(order),
      payment: latest ? this.toPublicPaymentDto(latest) : null,
      paymentSessionId: latest?.paymentSessionId ?? null,
    };
  }

  async applyVerifiedPaymentVerification(
    input: ApplyVerifiedPaymentVerificationInput,
  ): Promise<PaymentReconcileResultDto> {
    const order = this.assertScopedOrder(input.scope);
    const payment = this.payments.get(input.paymentId);
    if (!payment || payment.tenantId !== order.tenantId || payment.orderId !== order.id) {
      throw new AppError(404, 'PAYMENT_NOT_FOUND', 'Payment attempt not found for this order.');
    }

    const now = this.nowIso();
    payment.lastVerifiedAt = input.verifiedAt;
    payment.updatedAt = now;

    if (input.verifiedStatus === 'NOT_INITIATED') {
      return {
        order: structuredClone(order),
        payment: this.toPublicPaymentDto(payment),
        verifiedStatus: payment.status,
        changed: false,
        message: 'No payment update reported by gateway.',
      };
    }

    // Never confirm PAID if verified amount/currency is missing or mismatches server order totals.
    if (
      input.verifiedStatus === 'PAID' &&
      (!input.currencyCodeVerified ||
        input.amountMinorVerified === undefined ||
        input.amountMinorVerified === null ||
        input.currencyCodeVerified.toUpperCase() !== order.currency.toUpperCase() ||
        input.amountMinorVerified !== order.totalPaise)
    ) {
      return {
        order: structuredClone(order),
        payment: this.toPublicPaymentDto(payment),
        verifiedStatus: payment.status,
        changed: false,
        message: 'Payment amount or currency mismatch detected; order remains unpaid.',
      };
    }

    const decision = evaluatePaymentWebhookTransition({
      currentPaymentStatus: payment.status as PersistedPaymentStatus,
      currentOrderStatus: order.status,
      incomingPaymentStatus: input.verifiedStatus as PersistedPaymentStatus,
    });

    if (decision.action !== 'APPLY') {
      return {
        order: structuredClone(order),
        payment: this.toPublicPaymentDto(payment),
        verifiedStatus: payment.status,
        changed: false,
        message:
          decision.action === 'IGNORE_DUPLICATE'
            ? `Payment status confirmed as ${payment.status}.`
            : decision.reason,
      };
    }

    if (input.providerPaymentId) {
      const existingPaymentForPid = this.paymentIdByProviderPaymentId.get(
        `${payment.provider}:${input.providerPaymentId}`,
      );
      if (existingPaymentForPid && existingPaymentForPid !== payment.id) {
        throw new AppError(
          409,
          'DUPLICATE_PROVIDER_PAYMENT_ID',
          'Gateway payment ID is already linked to another order.',
        );
      }
    }

    const prevOrderStatus = order.status;
    payment.status = input.verifiedStatus;
    if (input.providerPaymentId) {
      payment.providerPaymentId = input.providerPaymentId;
      this.paymentIdByProviderPaymentId.set(`${payment.provider}:${input.providerPaymentId}`, payment.id);
    }
    const methodSummary = sanitizePaymentMethodSummary(input.paymentMethodSummary);
    if (methodSummary) payment.paymentMethodSummary = methodSummary;
    const failureReason = sanitizeFailureReason(input.failureReason);
    if (failureReason) payment.failureReason = failureReason;
    if (input.verifiedStatus === 'PAID') {
      payment.s2sVerifiedAt = input.verifiedAt;
    }

    order.paymentStatus = input.verifiedStatus;
    if (decision.targetOrderStatus && decision.targetOrderStatus !== order.status) {
      order.status = decision.targetOrderStatus;
      order.statusHistory.push({
        id: crypto.randomUUID(),
        orderId: order.id,
        fromStatus: prevOrderStatus,
        toStatus: decision.targetOrderStatus,
        actorMembershipId: input.actorMembershipId ?? null,
        actorType: 'SYSTEM_WEBHOOK',
        reason: `Verified via ${payment.provider} server-to-server reconciliation`,
        createdAt: now,
      });
      if (decision.targetOrderStatus === 'PAID') {
        this.ensureKitchenTicketForOrder(order, now);
      }
    }
    order.updatedAt = now;

    await this.appendAuditLog({
      tenantId: order.tenantId,
      actorUserId: input.actorUserId ?? null,
      actorRole: input.actorRole ?? input.actorType,
      action:
        input.verifiedStatus === 'PAID'
          ? 'PAYMENT_RECONCILED_PAID'
          : `PAYMENT_RECONCILED_${input.verifiedStatus}`,
      entityType: 'payment',
      entityId: payment.id,
      metadata: sanitizePaymentAuditMetadata({
        orderId: order.id,
        orderNumber: order.orderNumber,
        provider: payment.provider,
        providerOrderId: payment.providerOrderId,
        providerPaymentId: payment.providerPaymentId,
        paymentMethodSummary: payment.paymentMethodSummary,
        amountMinor: payment.amountMinor,
        currencyCode: payment.currencyCode,
        fromOrderStatus: prevOrderStatus,
        toOrderStatus: order.status,
      }),
      requestId: input.requestId,
    });

    return {
      order: structuredClone(order),
      payment: this.toPublicPaymentDto(payment),
      verifiedStatus: payment.status,
      changed: true,
      message: `Payment status updated to ${payment.status}.`,
    };
  }

  async listOrderPayments(actor: ActorContext, orderId: string): Promise<PaymentRecordDto[]> {
    this.assertScopedOrder({ tenantId: actor.tenantId, orderId });
    return [...this.payments.values()]
      .filter((p) => p.tenantId === actor.tenantId && p.orderId === orderId)
      .sort((a, b) => b.attemptNumber - a.attemptNumber || b.createdAt.localeCompare(a.createdAt))
      .map((p) => this.toPublicPaymentDto(p));
  }

  async listPayments(
    actor: ActorContext,
    options?: PaymentListOptions,
  ): Promise<PaymentRecordDto[]> {
    const limit = Math.min(Math.max(options?.limit ?? 50, 1), 100);
    return [...this.payments.values()]
      .filter((p) => {
        if (p.tenantId !== actor.tenantId) return false;
        if (options?.status && p.status !== options.status) return false;
        if (options?.orderId && p.orderId !== options.orderId) return false;
        return true;
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit)
      .map((p) => this.toPublicPaymentDto(p));
  }

  async getTenantPaymentSettings(actor: ActorContext): Promise<TenantPaymentSettingsDto> {
    this.assertTenant(actor.tenantId);
    return this.getTenantPaymentSettingsByTenantId(actor.tenantId);
  }

  async getTenantPaymentSettingsByTenantId(tenantId: string): Promise<TenantPaymentSettingsDto> {
    const existing = this.tenantPaymentSettings.get(tenantId);
    if (existing) return structuredClone(existing);
    return {
      tenantId,
      preferredProvider: null,
      enabledProviders: [],
      updatedAt: null,
    };
  }

  async getTenantPaymentRegionByTenantId(tenantId: string): Promise<{
    tenantId: string;
    countryCode: string | null;
    currencyCode: string | null;
  }> {
    const tenant = this.assertTenant(tenantId);
    return {
      tenantId: tenant.id,
      countryCode: tenant.countryCode ?? null,
      currencyCode: tenant.currencyCode ?? null,
    };
  }

  async updateTenantPaymentSettings(
    actor: ActorContext,
    input: UpdateTenantPaymentSettingsInput,
  ): Promise<TenantPaymentSettingsDto> {
    this.assertTenant(actor.tenantId);
    const existing = await this.getTenantPaymentSettingsByTenantId(actor.tenantId);
    const nextEnabled =
      input.enabledProviders !== undefined
        ? [...new Set(input.enabledProviders.map((c) => c.trim().toUpperCase()))]
        : existing.enabledProviders;
    const nextPreferred =
      input.preferredProvider !== undefined
        ? input.preferredProvider
          ? input.preferredProvider.trim().toUpperCase()
          : null
        : existing.preferredProvider;

    const updated: TenantPaymentSettingsDto = {
      tenantId: actor.tenantId,
      preferredProvider: nextPreferred,
      enabledProviders: nextEnabled,
      updatedAt: this.nowIso(),
    };
    this.tenantPaymentSettings.set(actor.tenantId, updated);

    await this.appendAuditLog({
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'PAYMENT_SETTINGS_UPDATED',
      entityType: 'tenant_payment_settings',
      entityId: actor.tenantId,
      metadata: sanitizePaymentAuditMetadata({
        preferredProvider: updated.preferredProvider,
        enabledProvidersCount: updated.enabledProviders.length,
      }),
      requestId: actor.requestId,
    });

    return structuredClone(updated);
  }

  private ensureKitchenTicketForOrder(order: OrderDetailDto, nowIso: string) {
    const existing = this.kitchenTickets.get(order.id);
    if (existing) return existing;
    const created = {
      id: crypto.randomUUID(),
      tenantId: order.tenantId,
      orderId: order.id,
      kotNumber: buildKotNumber(order.orderNumber),
      status: mapOrderStatusToTicketDbStatus(order.status),
      acceptedAt: null as string | null,
      preparingStartedAt: null as string | null,
      readyAt: null as string | null,
      acceptedByMembershipId: null as string | null,
      version: 1,
      createdAt: order.createdAt || nowIso,
      updatedAt: nowIso,
    };
    this.kitchenTickets.set(order.id, created);
    return created;
  }

  private toKdsTicketDto(
    order: OrderDetailDto,
    tenant: RestaurantProfileDto,
    nowMs: number,
  ): KdsTicketDto {
    if (!isKdsEligibleOrderStatus(order.status)) {
      throw new AppError(
        409,
        'ORDER_NOT_KDS_ELIGIBLE',
        'Only verified PAID orders are eligible for kitchen preparation.',
      );
    }
    const ticket = this.ensureKitchenTicketForOrder(order, new Date(nowMs).toISOString());
    const defaultPrepMinutes = tenant.settings?.defaultPrepMinutes ?? 15;
    const { elapsedSeconds, isDelayed } = computeKdsTiming({
      createdAtIso: ticket.createdAt,
      readyAtIso: ticket.readyAt,
      defaultPrepMinutes,
      nowMs,
      orderStatus: order.status,
    });
    return {
      id: ticket.id,
      orderId: order.id,
      kotNumber: ticket.kotNumber,
      orderNumber: order.orderNumber,
      tableId: order.tableId,
      tableCode: order.tableCode,
      tableDisplayName: order.tableDisplayName,
      orderStatus: order.status,
      stage: mapOrderStatusToKdsStage(order.status),
      ticketStatus: ticket.status,
      timeZone: order.timeZone ?? tenant.timeZone ?? null,
      defaultPrepMinutes,
      elapsedSeconds,
      isDelayed,
      itemCount: order.itemCount,
      items: order.items.map((item) => ({
        id: item.id,
        menuItemId: item.menuItemId,
        itemName: item.itemName,
        variantLabel: item.variantLabel,
        addonNames: (item.addons ?? []).map((a) => a.name),
        quantity: item.quantity,
        notes: item.notes,
      })),
      version: ticket.version,
      acceptedByMembershipId: ticket.acceptedByMembershipId,
      createdAt: ticket.createdAt,
      acceptedAt: ticket.acceptedAt,
      preparingStartedAt: ticket.preparingStartedAt,
      readyAt: ticket.readyAt,
      updatedAt: ticket.updatedAt,
    };
  }

  async listKdsTickets(actor: ActorContext, options?: KdsListOptions): Promise<KdsBoardResponseDto> {
    const tenant = this.assertTenant(actor.tenantId);
    const nowMs = Date.now();
    const limit = Math.min(Math.max(options?.limit ?? 60, 1), 100);

    const eligible = [...this.orders.values()]
      .filter((o) => o.tenantId === actor.tenantId && isKdsEligibleOrderStatus(o.status))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((o) => this.toKdsTicketDto(o, tenant, nowMs));

    const summary = {
      newCount: eligible.filter((t) => t.stage === 'NEW').length,
      acceptedCount: eligible.filter((t) => t.stage === 'ACCEPTED').length,
      preparingCount: eligible.filter((t) => t.stage === 'PREPARING').length,
      readyCount: eligible.filter((t) => t.stage === 'READY').length,
      delayedCount: eligible.filter((t) => t.isDelayed).length,
    };

    const filtered = eligible
      .filter((t) => {
        if (options?.stage && options.stage !== 'ALL') return t.stage === options.stage;
        if (options?.includeReady === false && t.stage === 'READY') return false;
        return true;
      })
      .slice(0, limit);

    return {
      restaurant: {
        id: tenant.id,
        displayName: tenant.displayName,
        timeZone: tenant.timeZone ?? null,
        defaultPrepMinutes: tenant.settings?.defaultPrepMinutes ?? 15,
      },
      serverTime: new Date(nowMs).toISOString(),
      summary,
      tickets: filtered,
    };
  }

  async getKdsTicketByOrderId(actor: ActorContext, orderId: string): Promise<KdsTicketDto> {
    const tenant = this.assertTenant(actor.tenantId);
    const order = this.orders.get(orderId);
    if (!order || order.tenantId !== actor.tenantId) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Kitchen ticket not found.');
    }
    if (!isKdsEligibleOrderStatus(order.status)) {
      throw new AppError(
        409,
        'ORDER_NOT_KDS_ELIGIBLE',
        'Only verified PAID orders are eligible for kitchen preparation.',
      );
    }
    return this.toKdsTicketDto(order, tenant, Date.now());
  }

  async transitionKdsTicket(
    actor: ActorContext,
    orderId: string,
    input: TransitionKdsTicketInput,
  ): Promise<KdsTicketDto> {
    const tenant = this.assertTenant(actor.tenantId);
    const order = this.orders.get(orderId);
    if (!order || order.tenantId !== actor.tenantId) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Kitchen ticket not found.');
    }
    if (!isKdsEligibleOrderStatus(order.status)) {
      throw new AppError(
        409,
        'ORDER_NOT_KDS_ELIGIBLE',
        'Only verified PAID orders can be processed in the kitchen.',
      );
    }

    const rule = getKdsActionRule(input.action);
    const now = this.nowIso();
    const ticket = this.ensureKitchenTicketForOrder(order, now);

    if (input.expectedVersion !== undefined && ticket.version !== input.expectedVersion) {
      throw new AppError(
        409,
        'KDS_VERSION_CONFLICT',
        'This kitchen ticket was updated by another team member. Refresh and try again.',
      );
    }

    if (order.status !== rule.requiredFromStatus) {
      throw new AppError(
        409,
        'INVALID_KDS_TRANSITION',
        `Action ${input.action} requires order status ${rule.requiredFromStatus}, current status is ${order.status}.`,
      );
    }

    if (!canRolePerformOrderTransition(actor.role, order.status, rule.targetOrderStatus)) {
      throw new AppError(
        403,
        'INSUFFICIENT_PERMISSION',
        `Role ${actor.role} is not permitted to perform ${input.action} on kitchen tickets.`,
      );
    }

    const fromStatus = order.status;
    const reason = input.reason?.trim() || rule.defaultReason;

    order.status = rule.targetOrderStatus;
    order.updatedAt = now;
    order.statusHistory.push({
      id: crypto.randomUUID(),
      orderId: order.id,
      fromStatus,
      toStatus: rule.targetOrderStatus,
      actorMembershipId: actor.membershipId,
      actorType: 'STAFF',
      reason,
      createdAt: now,
    });

    ticket.status = rule.targetTicketStatus;
    if (input.action === 'ACCEPT') {
      ticket.acceptedAt = now;
      ticket.acceptedByMembershipId = actor.membershipId;
    } else if (input.action === 'START_PREPARING') {
      ticket.preparingStartedAt = now;
    } else if (input.action === 'MARK_READY') {
      ticket.readyAt = now;
    }
    ticket.version += 1;
    ticket.updatedAt = now;

    await this.appendAuditLog({
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: rule.auditAction,
      entityType: 'kitchen_ticket',
      entityId: ticket.id,
      metadata: {
        orderId: order.id,
        orderNumber: order.orderNumber,
        kotNumber: ticket.kotNumber,
        action: input.action,
        fromStatus,
        toStatus: rule.targetOrderStatus,
        version: ticket.version,
        reason,
      },
      requestId: actor.requestId,
    });

    return this.toKdsTicketDto(order, tenant, Date.now());
  }

  // ---------------------------------------------------------------------------
  // Phase 6B — Local Print Bridge, Printers & Print Jobs
  // ---------------------------------------------------------------------------
  private mintBridgeToken(ttlDays: number): {
    rawToken: string;
    tokenHash: string;
    tokenPrefix: string;
    expiresAt: string;
  } {
    const rawToken = `bfb_${crypto.randomBytes(24).toString('base64url')}`;
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const tokenPrefix = rawToken.slice(0, 10);
    const clampedDays = Math.min(Math.max(Math.trunc(ttlDays || 90), 1), 365);
    const expiresAt = new Date(Date.now() + clampedDays * 86_400_000).toISOString();
    return { rawToken, tokenHash, tokenPrefix, expiresAt };
  }

  private toBridgeDto(
    row: PrintBridgeDeviceDto & { deviceTokenHash: string },
  ): PrintBridgeDeviceDto {
    const { deviceTokenHash: _drop, ...safe } = row;
    return structuredClone(safe);
  }

  private toPrinterDto(row: Omit<PrinterDto, 'bridgeDeviceName'>): PrinterDto {
    const device = this.printBridgeDevices.get(row.bridgeDeviceId);
    return {
      ...structuredClone(row),
      bridgeDeviceName: device?.deviceName ?? 'Unknown Bridge',
    };
  }

  private toPrintJobDto(
    row: Omit<PrintJobDto, 'printerName' | 'printerTransport' | 'bridgeDeviceId'>,
  ): PrintJobDto {
    const printer = this.printers.get(row.printerId);
    return {
      ...structuredClone(row),
      printerName: printer?.name ?? 'Unknown Printer',
      printerTransport: printer?.transport ?? 'USB',
      bridgeDeviceId: printer?.bridgeDeviceId ?? '',
    };
  }

  async listPrintBridgeDevices(actor: ActorContext): Promise<PrintBridgeDeviceDto[]> {
    return [...this.printBridgeDevices.values()]
      .filter((d) => d.tenantId === actor.tenantId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((d) => this.toBridgeDto(d));
  }

  async registerPrintBridgeDevice(
    actor: ActorContext,
    input: RegisterPrintBridgeDeviceInput,
  ): Promise<PrintBridgeProvisionedDto> {
    this.assertTenant(actor.tenantId);
    const now = this.nowIso();
    const { rawToken, tokenHash, tokenPrefix, expiresAt } = this.mintBridgeToken(input.tokenTtlDays);
    const record: PrintBridgeDeviceDto & { deviceTokenHash: string } = {
      id: crypto.randomUUID(),
      tenantId: actor.tenantId,
      deviceName: input.deviceName,
      osPlatform: input.osPlatform,
      tokenPrefix,
      tokenExpiresAt: expiresAt,
      tokenRotatedAt: null,
      agentVersion: input.agentVersion ?? null,
      healthStatus: 'UNKNOWN',
      healthDetails: {},
      lastSeenAt: null,
      revokedAt: null,
      createdAt: now,
      updatedAt: now,
      deviceTokenHash: tokenHash,
    };
    this.printBridgeDevices.set(record.id, record);
    this.printBridgeIdByTokenHash.set(tokenHash, record.id);

    await this.appendAuditLog({
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'PRINT_BRIDGE_REGISTERED',
      entityType: 'print_bridge_device',
      entityId: record.id,
      metadata: {
        deviceName: record.deviceName,
        osPlatform: record.osPlatform,
        tokenPrefix,
        tokenExpiresAt: expiresAt,
      },
      requestId: actor.requestId,
    });

    return {
      device: this.toBridgeDto(record),
      deviceToken: rawToken,
      tokenWarning:
        'Copy this bridge device token now. It is stored as a SHA-256 hash and cannot be viewed again.',
    };
  }

  async rotatePrintBridgeToken(
    actor: ActorContext,
    deviceId: string,
    tokenTtlDays = 90,
  ): Promise<PrintBridgeProvisionedDto> {
    const record = this.printBridgeDevices.get(deviceId);
    if (!record || record.tenantId !== actor.tenantId) {
      throw new AppError(404, 'BRIDGE_DEVICE_NOT_FOUND', 'Print bridge device not found.');
    }
    if (record.revokedAt) {
      throw new AppError(
        409,
        'BRIDGE_DEVICE_REVOKED',
        'Revoked print bridge devices cannot rotate credentials. Register a new device instead.',
      );
    }

    const now = this.nowIso();
    const { rawToken, tokenHash, tokenPrefix, expiresAt } = this.mintBridgeToken(tokenTtlDays);
    this.printBridgeIdByTokenHash.delete(record.deviceTokenHash);
    record.deviceTokenHash = tokenHash;
    record.tokenPrefix = tokenPrefix;
    record.tokenExpiresAt = expiresAt;
    record.tokenRotatedAt = now;
    record.updatedAt = now;
    this.printBridgeIdByTokenHash.set(tokenHash, record.id);

    await this.appendAuditLog({
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'PRINT_BRIDGE_TOKEN_ROTATED',
      entityType: 'print_bridge_device',
      entityId: record.id,
      metadata: { tokenPrefix, tokenExpiresAt: expiresAt },
      requestId: actor.requestId,
    });

    return {
      device: this.toBridgeDto(record),
      deviceToken: rawToken,
      tokenWarning:
        'Previous bridge token was invalidated immediately. Update the restaurant bridge host with this new token.',
    };
  }

  async revokePrintBridgeDevice(
    actor: ActorContext,
    deviceId: string,
  ): Promise<PrintBridgeDeviceDto> {
    const record = this.printBridgeDevices.get(deviceId);
    if (!record || record.tenantId !== actor.tenantId) {
      throw new AppError(404, 'BRIDGE_DEVICE_NOT_FOUND', 'Print bridge device not found.');
    }
    if (!record.revokedAt) {
      const now = this.nowIso();
      record.revokedAt = now;
      record.healthStatus = 'OFFLINE';
      record.updatedAt = now;
      await this.appendAuditLog({
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'PRINT_BRIDGE_REVOKED',
        entityType: 'print_bridge_device',
        entityId: record.id,
        metadata: { deviceName: record.deviceName },
        requestId: actor.requestId,
      });
    }
    return this.toBridgeDto(record);
  }

  async authenticatePrintBridgeToken(
    rawTokenHash: string,
  ): Promise<AuthenticatedPrintBridgeContext | null> {
    if (!/^[a-f0-9]{64}$/.test(rawTokenHash)) return null;
    const deviceId = this.printBridgeIdByTokenHash.get(rawTokenHash);
    if (!deviceId) return null;
    const record = this.printBridgeDevices.get(deviceId);
    if (!record || record.revokedAt) return null;
    if (record.tokenExpiresAt && Date.parse(record.tokenExpiresAt) <= Date.now()) return null;
    return {
      deviceId: record.id,
      tenantId: record.tenantId,
      requestId: '',
    };
  }

  async listPrinters(actor: ActorContext): Promise<PrinterDto[]> {
    return [...this.printers.values()]
      .filter((p) => p.tenantId === actor.tenantId)
      .sort((a, b) => Number(b.isDefaultKitchen) - Number(a.isDefaultKitchen) || a.name.localeCompare(b.name))
      .map((p) => this.toPrinterDto(p));
  }

  async createPrinter(actor: ActorContext, input: CreatePrinterInput): Promise<PrinterDto> {
    const device = this.printBridgeDevices.get(input.bridgeDeviceId);
    if (!device || device.tenantId !== actor.tenantId) {
      throw new AppError(404, 'BRIDGE_DEVICE_NOT_FOUND', 'Selected print bridge device not found.');
    }
    if (!isTransportCompatibleWithProtocol(input.transport, input.driverProtocol)) {
      throw new AppError(
        400,
        'INCOMPATIBLE_PRINTER_DRIVER',
        `Driver protocol ${input.driverProtocol} is not compatible with transport ${input.transport}.`,
      );
    }

    const now = this.nowIso();
    if (input.isDefaultKitchen && input.isActive) {
      for (const existing of this.printers.values()) {
        if (existing.tenantId === actor.tenantId && existing.isDefaultKitchen) {
          existing.isDefaultKitchen = false;
          existing.updatedAt = now;
        }
      }
    }

    const printer: Omit<PrinterDto, 'bridgeDeviceName'> = {
      id: crypto.randomUUID(),
      tenantId: actor.tenantId,
      bridgeDeviceId: input.bridgeDeviceId,
      name: input.name,
      transport: input.transport,
      driverProtocol: input.driverProtocol,
      endpointHint: input.endpointHint,
      paperWidthMm: input.paperWidthMm,
      locale: input.locale ?? null,
      copies: input.copies,
      isDefaultKitchen: input.isDefaultKitchen && input.isActive,
      isActive: input.isActive,
      healthStatus: 'UNKNOWN',
      lastHealthAt: null,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    };
    this.printers.set(printer.id, printer);

    await this.appendAuditLog({
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'PRINTER_CREATED',
      entityType: 'printer',
      entityId: printer.id,
      metadata: {
        name: printer.name,
        transport: printer.transport,
        driverProtocol: printer.driverProtocol,
        paperWidthMm: printer.paperWidthMm,
        isDefaultKitchen: printer.isDefaultKitchen,
      },
      requestId: actor.requestId,
    });

    return this.toPrinterDto(printer);
  }

  async updatePrinter(
    actor: ActorContext,
    printerId: string,
    input: UpdatePrinterInput,
  ): Promise<PrinterDto> {
    const printer = this.printers.get(printerId);
    if (!printer || printer.tenantId !== actor.tenantId) {
      throw new AppError(404, 'PRINTER_NOT_FOUND', 'Printer not found.');
    }

    if (input.bridgeDeviceId !== undefined) {
      const device = this.printBridgeDevices.get(input.bridgeDeviceId);
      if (!device || device.tenantId !== actor.tenantId) {
        throw new AppError(404, 'BRIDGE_DEVICE_NOT_FOUND', 'Selected print bridge device not found.');
      }
    }

    const nextTransport = input.transport ?? printer.transport;
    const nextProtocol = input.driverProtocol ?? printer.driverProtocol;
    if (!isTransportCompatibleWithProtocol(nextTransport, nextProtocol)) {
      throw new AppError(
        400,
        'INCOMPATIBLE_PRINTER_DRIVER',
        `Driver protocol ${nextProtocol} is not compatible with transport ${nextTransport}.`,
      );
    }

    const now = this.nowIso();
    const nextActive = input.isActive ?? printer.isActive;
    const nextDefault = nextActive ? (input.isDefaultKitchen ?? printer.isDefaultKitchen) : false;

    if (nextDefault) {
      for (const existing of this.printers.values()) {
        if (existing.tenantId === actor.tenantId && existing.id !== printer.id && existing.isDefaultKitchen) {
          existing.isDefaultKitchen = false;
          existing.updatedAt = now;
        }
      }
    }

    if (input.bridgeDeviceId !== undefined) printer.bridgeDeviceId = input.bridgeDeviceId;
    if (input.name !== undefined) printer.name = input.name;
    printer.transport = nextTransport;
    printer.driverProtocol = nextProtocol;
    if (input.endpointHint !== undefined) printer.endpointHint = input.endpointHint;
    if (input.paperWidthMm !== undefined) printer.paperWidthMm = input.paperWidthMm;
    if (input.locale !== undefined) printer.locale = input.locale;
    if (input.copies !== undefined) printer.copies = input.copies;
    printer.isActive = nextActive;
    printer.isDefaultKitchen = nextDefault;
    printer.updatedAt = now;

    await this.appendAuditLog({
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'PRINTER_UPDATED',
      entityType: 'printer',
      entityId: printer.id,
      metadata: { updatedFields: Object.keys(input), isDefaultKitchen: printer.isDefaultKitchen },
      requestId: actor.requestId,
    });

    return this.toPrinterDto(printer);
  }

  async createPrinterTestSlipJob(actor: ActorContext, printerId: string): Promise<PrintJobDto> {
    const tenant = this.assertTenant(actor.tenantId);
    const printer = this.printers.get(printerId);
    if (!printer || printer.tenantId !== actor.tenantId) {
      throw new AppError(404, 'PRINTER_NOT_FOUND', 'Printer not found.');
    }
    if (!printer.isActive) {
      throw new AppError(409, 'PRINTER_INACTIVE', 'Cannot send a test slip to an inactive printer.');
    }

    const slip = buildTestSlipPrintData({
      restaurantName: tenant.displayName,
      printerName: printer.name,
      transport: printer.transport,
      driverProtocol: printer.driverProtocol,
      timeZone: tenant.timeZone,
      locale: printer.locale,
      paperWidthMm: printer.paperWidthMm,
    });
    const encoded = getPrinterDriverAdapter(printer.driverProtocol).encode(slip);
    const now = this.nowIso();
    const idempotencyKey = `test:${printer.id}:${crypto.randomUUID()}`;
    const job: Omit<PrintJobDto, 'printerName' | 'printerTransport' | 'bridgeDeviceId'> = {
      id: crypto.randomUUID(),
      tenantId: actor.tenantId,
      printerId: printer.id,
      kitchenTicketId: null,
      orderId: null,
      idempotencyKey,
      jobType: 'TEST_SLIP',
      driverProtocol: encoded.driverProtocol,
      paperWidthMm: printer.paperWidthMm,
      status: 'QUEUED',
      attempts: 0,
      maxAttempts: 3,
      lastError: null,
      ticketText: encoded.ticketText,
      ticketPayload: slip,
      payloadEscposBase64: encoded.payloadEscposBase64,
      requestedByMembershipId: actor.membershipId,
      claimedAt: null,
      processingStartedAt: null,
      printedAt: null,
      failedAt: null,
      cancelledAt: null,
      acknowledgedByDeviceId: null,
      nextRetryAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.printJobs.set(job.id, job);
    this.printJobIdByTenantIdempotency.set(`${actor.tenantId}:${idempotencyKey}`, job.id);

    await this.appendAuditLog({
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'PRINT_TEST_SLIP_QUEUED',
      entityType: 'print_job',
      entityId: job.id,
      metadata: { printerId: printer.id, printerName: printer.name },
      requestId: actor.requestId,
    });

    return this.toPrintJobDto(job);
  }

  private resolveTargetPrinterForKitchenJob(tenantId: string, printerId?: string) {
    if (printerId) {
      const explicit = this.printers.get(printerId);
      if (!explicit || explicit.tenantId !== tenantId) {
        throw new AppError(404, 'PRINTER_NOT_FOUND', 'Target printer not found.');
      }
      if (!explicit.isActive) {
        throw new AppError(409, 'PRINTER_INACTIVE', 'Target printer is inactive.');
      }
      return explicit;
    }
    const defaultPrinter = [...this.printers.values()].find(
      (p) => p.tenantId === tenantId && p.isActive && p.isDefaultKitchen,
    );
    if (defaultPrinter) return defaultPrinter;
    const firstActive = [...this.printers.values()].find(
      (p) => p.tenantId === tenantId && p.isActive,
    );
    if (!firstActive) {
      throw new AppError(
        409,
        'NO_ACTIVE_PRINTER',
        'Configure an active kitchen printer before queueing print jobs.',
      );
    }
    return firstActive;
  }

  async enqueueKitchenPrintJob(
    actor: ActorContext,
    input: EnqueueKitchenPrintJobInput,
  ): Promise<{ job: PrintJobDto; idempotentReplay: boolean }> {
    const tenant = this.assertTenant(actor.tenantId);
    const idempotencyKey =
      input.idempotencyKey ??
      (input.reprint
        ? `reprint:${input.orderId}:${crypto.randomUUID()}`
        : `kot-auto:${input.orderId}`);
    const existingId = this.printJobIdByTenantIdempotency.get(`${actor.tenantId}:${idempotencyKey}`);
    if (existingId) {
      const existing = this.printJobs.get(existingId);
      if (existing) {
        return { job: this.toPrintJobDto(existing), idempotentReplay: true };
      }
    }

    const order = this.orders.get(input.orderId);
    if (!order || order.tenantId !== actor.tenantId) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found.');
    }
    if (!isKdsEligibleOrderStatus(order.status)) {
      throw new AppError(
        409,
        'ORDER_NOT_PRINT_ELIGIBLE',
        'Only verified PAID orders can generate kitchen print tickets.',
      );
    }

    const printer = this.resolveTargetPrinterForKitchenJob(actor.tenantId, input.printerId);
    const now = this.nowIso();
    const ticket = this.ensureKitchenTicketForOrder(order, now);

    const printData: KitchenTicketPrintData = buildKitchenTicketPrintData({
      jobType: input.reprint ? 'KOT_REPRINT' : 'KOT',
      restaurantName: tenant.displayName,
      orderNumber: order.orderNumber,
      kotNumber: ticket.kotNumber,
      tableCode: order.tableCode,
      tableDisplayName: order.tableDisplayName,
      timeZone: order.timeZone ?? tenant.timeZone,
      locale: printer.locale,
      paperWidthMm: printer.paperWidthMm,
      copies: printer.copies,
      reprint: Boolean(input.reprint),
      timestampIso: now,
      items: order.items.map((item) => ({
        quantity: item.quantity,
        itemName: item.itemName,
        variantLabel: item.variantLabel,
        addonNames: (item.addons ?? []).map((a) => a.name),
        notes: item.notes,
      })),
    });

    const encoded = getPrinterDriverAdapter(printer.driverProtocol).encode(printData);
    const job: Omit<PrintJobDto, 'printerName' | 'printerTransport' | 'bridgeDeviceId'> = {
      id: crypto.randomUUID(),
      tenantId: actor.tenantId,
      printerId: printer.id,
      kitchenTicketId: ticket.id,
      orderId: order.id,
      idempotencyKey,
      jobType: input.reprint ? 'KOT_REPRINT' : 'KOT',
      driverProtocol: encoded.driverProtocol,
      paperWidthMm: printer.paperWidthMm,
      status: 'QUEUED',
      attempts: 0,
      maxAttempts: 3,
      lastError: null,
      ticketText: encoded.ticketText,
      ticketPayload: printData,
      payloadEscposBase64: encoded.payloadEscposBase64,
      requestedByMembershipId: actor.membershipId,
      claimedAt: null,
      processingStartedAt: null,
      printedAt: null,
      failedAt: null,
      cancelledAt: null,
      acknowledgedByDeviceId: null,
      nextRetryAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.printJobs.set(job.id, job);
    this.printJobIdByTenantIdempotency.set(`${actor.tenantId}:${idempotencyKey}`, job.id);

    await this.appendAuditLog({
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: input.reprint ? 'PRINT_JOB_REPRINTED' : 'PRINT_JOB_ENQUEUED',
      entityType: 'print_job',
      entityId: job.id,
      metadata: {
        orderId: order.id,
        orderNumber: order.orderNumber,
        printerId: printer.id,
        jobType: job.jobType,
        idempotencyKey,
        reason: input.reason ?? null,
      },
      requestId: actor.requestId,
    });

    return { job: this.toPrintJobDto(job), idempotentReplay: false };
  }

  async tryAutoEnqueueKitchenPrintJobOnAccept(
    actor: ActorContext,
    orderId: string,
  ): Promise<PrintJobDto | null> {
    const defaultPrinter = [...this.printers.values()].find(
      (p) => p.tenantId === actor.tenantId && p.isActive && p.isDefaultKitchen,
    );
    if (!defaultPrinter) return null;
    const { job } = await this.enqueueKitchenPrintJob(actor, {
      orderId,
      printerId: defaultPrinter.id,
      idempotencyKey: `kot-auto:${orderId}`,
      reprint: false,
      reason: 'Auto-queued on KDS ACCEPT',
    });
    return job;
  }

  async listPrintJobs(actor: ActorContext, options?: PrintJobListOptions): Promise<PrintJobDto[]> {
    const limit = Math.min(Math.max(options?.limit ?? 50, 1), 100);
    return [...this.printJobs.values()]
      .filter((j) => {
        if (j.tenantId !== actor.tenantId) return false;
        if (options?.status && j.status !== options.status) return false;
        if (options?.printerId && j.printerId !== options.printerId) return false;
        if (options?.orderId && j.orderId !== options.orderId) return false;
        return true;
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit)
      .map((j) => this.toPrintJobDto(j));
  }

  async getPrintJobById(actor: ActorContext, jobId: string): Promise<PrintJobDto> {
    const job = this.printJobs.get(jobId);
    if (!job || job.tenantId !== actor.tenantId) {
      throw new AppError(404, 'PRINT_JOB_NOT_FOUND', 'Print job not found.');
    }
    return this.toPrintJobDto(job);
  }

  async retryPrintJob(actor: ActorContext, jobId: string): Promise<PrintJobDto> {
    const job = this.printJobs.get(jobId);
    if (!job || job.tenantId !== actor.tenantId) {
      throw new AppError(404, 'PRINT_JOB_NOT_FOUND', 'Print job not found.');
    }
    if (job.status !== 'FAILED') {
      throw new AppError(
        409,
        'PRINT_JOB_NOT_RETRYABLE',
        `Only FAILED print jobs can be retried (current status: ${job.status}).`,
      );
    }
    if (job.attempts >= job.maxAttempts) {
      throw new AppError(
        409,
        'PRINT_MAX_ATTEMPTS_EXCEEDED',
        'Maximum automatic/manual retry attempts reached. Use Reprint to issue a new ticket.',
      );
    }
    job.status = 'QUEUED';
    job.nextRetryAt = null;
    job.updatedAt = this.nowIso();

    await this.appendAuditLog({
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'PRINT_JOB_RETRY_QUEUED',
      entityType: 'print_job',
      entityId: job.id,
      metadata: { attempts: job.attempts, maxAttempts: job.maxAttempts },
      requestId: actor.requestId,
    });

    return this.toPrintJobDto(job);
  }

  async cancelPrintJob(actor: ActorContext, jobId: string, reason?: string): Promise<PrintJobDto> {
    const job = this.printJobs.get(jobId);
    if (!job || job.tenantId !== actor.tenantId) {
      throw new AppError(404, 'PRINT_JOB_NOT_FOUND', 'Print job not found.');
    }
    if (job.status !== 'QUEUED' && job.status !== 'FAILED') {
      throw new AppError(
        409,
        'PRINT_JOB_NOT_CANCELLABLE',
        `Print job in status ${job.status} cannot be cancelled.`,
      );
    }
    const now = this.nowIso();
    job.status = 'CANCELLED';
    job.cancelledAt = now;
    job.nextRetryAt = null;
    job.updatedAt = now;

    await this.appendAuditLog({
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      actorRole: actor.role,
      action: 'PRINT_JOB_CANCELLED',
      entityType: 'print_job',
      entityId: job.id,
      metadata: { reason: reason ?? null },
      requestId: actor.requestId,
    });

    return this.toPrintJobDto(job);
  }

  async reportBridgeHealth(
    bridge: AuthenticatedPrintBridgeContext,
    report: BridgeHealthReportInput,
  ): Promise<PrintBridgeDeviceDto> {
    const device = this.printBridgeDevices.get(bridge.deviceId);
    if (!device || device.tenantId !== bridge.tenantId || device.revokedAt) {
      throw new AppError(401, 'BRIDGE_TOKEN_INVALID', 'Print bridge device is not active.');
    }
    const now = this.nowIso();
    device.lastSeenAt = now;
    device.healthStatus = report.status;
    if (report.agentVersion) device.agentVersion = report.agentVersion;
    if (report.details) device.healthDetails = { ...report.details };
    device.updatedAt = now;

    if (report.printers) {
      for (const pHealth of report.printers) {
        const printer = this.printers.get(pHealth.printerId);
        if (!printer || printer.tenantId !== bridge.tenantId || printer.bridgeDeviceId !== bridge.deviceId) {
          continue;
        }
        printer.healthStatus = pHealth.status;
        printer.lastHealthAt = now;
        printer.lastError = pHealth.errorMessage ? sanitizePrintErrorMessage(pHealth.errorMessage) : null;
        printer.updatedAt = now;
      }
    }

    return this.toBridgeDto(device);
  }

  async claimPrintJobsForDevice(
    bridge: AuthenticatedPrintBridgeContext,
    maxJobs: number,
  ): Promise<ClaimedPrintJobDto[]> {
    const device = this.printBridgeDevices.get(bridge.deviceId);
    if (!device || device.tenantId !== bridge.tenantId || device.revokedAt) {
      throw new AppError(401, 'BRIDGE_TOKEN_INVALID', 'Print bridge device is not active.');
    }
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    device.lastSeenAt = nowIso;
    if (device.healthStatus === 'UNKNOWN' || device.healthStatus === 'OFFLINE') {
      device.healthStatus = 'ONLINE';
    }
    device.updatedAt = nowIso;

    const boundPrinterIds = new Set(
      [...this.printers.values()]
        .filter((p) => p.tenantId === bridge.tenantId && p.bridgeDeviceId === bridge.deviceId && p.isActive)
        .map((p) => p.id),
    );
    if (boundPrinterIds.size === 0) return [];

    const limit = Math.min(Math.max(Math.trunc(maxJobs || 5), 1), 10);
    const candidates = [...this.printJobs.values()]
      .filter((j) => {
        if (j.tenantId !== bridge.tenantId) return false;
        if (!boundPrinterIds.has(j.printerId)) return false;
        if (j.status !== 'QUEUED') return false;
        if (j.attempts >= j.maxAttempts) return false;
        if (j.nextRetryAt && Date.parse(j.nextRetryAt) > nowMs) return false;
        return true;
      })
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .slice(0, limit);

    const claimed: ClaimedPrintJobDto[] = [];
    for (const job of candidates) {
      const printer = this.printers.get(job.printerId);
      if (!printer) continue;
      job.status = 'PROCESSING';
      job.attempts += 1;
      job.claimedAt = nowIso;
      job.processingStartedAt = nowIso;
      job.nextRetryAt = null;
      job.updatedAt = nowIso;
      claimed.push({
        id: job.id,
        printerId: printer.id,
        printerName: printer.name,
        transport: printer.transport,
        endpointHint: printer.endpointHint,
        driverProtocol: job.driverProtocol,
        paperWidthMm: job.paperWidthMm,
        copies: printer.copies,
        jobType: job.jobType,
        idempotencyKey: job.idempotencyKey,
        attempts: job.attempts,
        maxAttempts: job.maxAttempts,
        payloadEscposBase64: job.payloadEscposBase64,
        ticketText: job.ticketText,
        ticketPayload: structuredClone(job.ticketPayload),
        processingStartedAt: nowIso,
      });
    }
    return claimed;
  }

  async acknowledgePrintJob(
    bridge: AuthenticatedPrintBridgeContext,
    jobId: string,
    ack: PrintJobAckInput,
  ): Promise<PrintJobDto> {
    const job = this.printJobs.get(jobId);
    if (!job || job.tenantId !== bridge.tenantId) {
      throw new AppError(404, 'PRINT_JOB_NOT_FOUND', 'Print job not found.');
    }
    const printer = this.printers.get(job.printerId);
    if (!printer || printer.bridgeDeviceId !== bridge.deviceId) {
      throw new AppError(404, 'PRINT_JOB_NOT_FOUND', 'Print job not assigned to this bridge device.');
    }
    if (job.status === 'CANCELLED') {
      throw new AppError(409, 'PRINT_JOB_CANCELLED', 'Cancelled print jobs cannot be acknowledged.');
    }
    // Idempotent duplicate ack protection
    if (job.status === 'PRINTED' && ack.outcome === 'PRINTED') {
      return this.toPrintJobDto(job);
    }

    const now = this.nowIso();
    if (ack.outcome === 'PRINTED') {
      job.status = 'PRINTED';
      job.printedAt = now;
      job.lastError = null;
      job.nextRetryAt = null;
      job.acknowledgedByDeviceId = bridge.deviceId;
      job.updatedAt = now;

      await this.appendAuditLog({
        tenantId: bridge.tenantId,
        actorUserId: null,
        actorRole: 'PRINT_BRIDGE',
        action: 'PRINT_JOB_PRINTED',
        entityType: 'print_job',
        entityId: job.id,
        metadata: {
          printerId: printer.id,
          deviceId: bridge.deviceId,
          attempts: job.attempts,
          driverStatus: ack.driverStatus ?? null,
        },
        requestId: bridge.requestId,
      });
    } else {
      const sanitized = sanitizePrintErrorMessage(ack.errorMessage);
      const canRetry = ack.retryable !== false && job.attempts < job.maxAttempts;
      const backoffSec = Math.min(300, 15 * 2 ** Math.max(0, job.attempts - 1));
      job.status = 'FAILED';
      job.failedAt = now;
      job.lastError = sanitized;
      job.nextRetryAt = canRetry ? new Date(Date.now() + backoffSec * 1000).toISOString() : null;
      job.acknowledgedByDeviceId = bridge.deviceId;
      job.updatedAt = now;

      await this.appendAuditLog({
        tenantId: bridge.tenantId,
        actorUserId: null,
        actorRole: 'PRINT_BRIDGE',
        action: 'PRINT_JOB_FAILED',
        entityType: 'print_job',
        entityId: job.id,
        metadata: {
          printerId: printer.id,
          deviceId: bridge.deviceId,
          attempts: job.attempts,
          maxAttempts: job.maxAttempts,
          errorMessage: sanitized,
          retryable: canRetry,
        },
        requestId: bridge.requestId,
      });
    }

    return this.toPrintJobDto(job);
  }

  async listAuditLogs(actor: ActorContext, limit = 50): Promise<AuditLogDto[]> {
    return this.auditLogs
      .filter((entry) => entry.tenantId === actor.tenantId)
      .slice(-Math.min(limit, 200))
      .reverse()
      .map((entry) => structuredClone(entry));
  }
}
