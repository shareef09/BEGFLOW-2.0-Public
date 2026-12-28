import crypto from 'node:crypto';
import type { PoolClient } from 'pg';
import { getAppPool, withTenantTx } from '../../db/tenantContext.ts';
import { AppError } from '../../middleware/errorHandler.ts';
import {
  canRolePerformOrderTransition,
  canTransitionOrderStatus,
  isServerOnlyPaymentTargetStatus,
  type OrderStatus,
  type RoleKey,
} from '../../../shared/constants/domain.ts';
import { uuidSchema } from '../../../shared/validation/schemas.ts';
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
  OrderAddonSnapshotDto,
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

function isPgCode(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && (err as { code?: string }).code === code;
}

function mapTenant(row: Record<string, unknown>): RestaurantProfileDto {
  const s = (row.settings as Record<string, unknown>) ?? {};
  return {
    id: String(row.id),
    slug: String(row.slug),
    legalName: String(row.legal_name),
    displayName: String(row.display_name),
    countryCode: row.country_code ? String(row.country_code).trim().toUpperCase() : null,
    timeZone: row.time_zone ? String(row.time_zone) : null,
    currencyCode: row.currency_code ? String(row.currency_code).trim().toUpperCase() : null,
    taxRegistered: Boolean(row.tax_registered ?? row.gst_registered ?? false),
    taxName: row.tax_name ? String(row.tax_name) : row.gst_registered ? 'GST' : null,
    taxId: row.tax_id ? String(row.tax_id) : row.gstin ? String(row.gstin) : null,
    taxInclusive: Boolean(row.tax_inclusive ?? false),
    gstin: row.gstin ? String(row.gstin) : null,
    gstRegistered: Boolean(row.gst_registered),
    defaultTaxRateBps: Number(row.default_tax_rate_bps ?? 0),
    contactEmail: row.contact_email ? String(row.contact_email) : null,
    contactPhone: row.contact_phone ? String(row.contact_phone) : null,
    addressLine: row.address_line ? String(row.address_line) : null,
    addressLine2: row.address_line_2 ? String(row.address_line_2) : null,
    city: row.city ? String(row.city) : null,
    state: row.state ? String(row.state) : null,
    postalCode: row.postal_code ? String(row.postal_code) : null,
    isActive: Boolean(row.is_active),
    settings: {
      allowOrderNotes: typeof s.allowOrderNotes === 'boolean' ? s.allowOrderNotes : true,
      showEstimatedPrepTime:
        typeof s.showEstimatedPrepTime === 'boolean' ? s.showEstimatedPrepTime : true,
      defaultPrepMinutes: typeof s.defaultPrepMinutes === 'number' ? s.defaultPrepMinutes : 20,
      prepaidOnly: true,
      ...(typeof s.dineInTagline === 'string' ? { dineInTagline: s.dineInTagline } : {}),
    },
    createdAt: new Date(row.created_at as string).toISOString(),
    updatedAt: new Date(row.updated_at as string).toISOString(),
  };
}

function mapCategory(row: Record<string, unknown>): MenuCategoryDto {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    name: String(row.name),
    description: row.description ? String(row.description) : null,
    sortOrder: Number(row.sort_order),
    isActive: Boolean(row.is_active),
    archivedAt: row.archived_at ? new Date(row.archived_at as string).toISOString() : null,
    createdAt: new Date(row.created_at as string).toISOString(),
    updatedAt: new Date(row.updated_at as string).toISOString(),
  };
}

function mapItem(row: Record<string, unknown>): MenuItemDto {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    categoryId: String(row.category_id),
    name: String(row.name),
    description: row.description ? String(row.description) : null,
    pricePaise: Number(row.price_paise),
    taxRateBps: Number(row.tax_rate_bps),
    imageUrl: row.image_url ? String(row.image_url) : null,
    isVeg: Boolean(row.is_veg),
    isAvailable: Boolean(row.is_available),
    isActive: Boolean(row.is_active),
    sortOrder: Number(row.sort_order ?? 0),
    archivedAt: row.archived_at ? new Date(row.archived_at as string).toISOString() : null,
    createdAt: new Date(row.created_at as string).toISOString(),
    updatedAt: new Date(row.updated_at as string).toISOString(),
  };
}

function mapTable(row: Record<string, unknown>): DiningTableDto {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    tableCode: String(row.table_code),
    displayName: String(row.display_name),
    seatingCapacity: Number(row.seating_capacity),
    qrVersion: Number(row.qr_version),
    qrRevokedAt: row.qr_revoked_at ? new Date(row.qr_revoked_at as string).toISOString() : null,
    isActive: Boolean(row.is_active),
    createdAt: new Date(row.created_at as string).toISOString(),
    updatedAt: new Date(row.updated_at as string).toISOString(),
  };
}

async function insertAuditTx(client: PoolClient, input: AuditWriteInput): Promise<AuditLogDto> {
  const res = await client.query(
    `INSERT INTO audit_logs
       (tenant_id, actor_user_id, actor_role, action, entity_type, entity_id, metadata, request_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
     RETURNING *`,
    [
      input.tenantId,
      input.actorUserId,
      input.actorRole,
      input.action,
      input.entityType,
      input.entityId,
      JSON.stringify(input.metadata ?? {}),
      input.requestId,
    ],
  );
  const r = res.rows[0];
  return {
    id: String(r.id),
    tenantId: r.tenant_id ? String(r.tenant_id) : null,
    actorUserId: r.actor_user_id ? String(r.actor_user_id) : null,
    actorRole: r.actor_role ? String(r.actor_role) : null,
    action: String(r.action),
    entityType: String(r.entity_type),
    entityId: r.entity_id ? String(r.entity_id) : null,
    metadata: (r.metadata as Record<string, unknown>) ?? {},
    requestId: r.request_id ? String(r.request_id) : null,
    createdAt: new Date(r.created_at as string).toISOString(),
  };
}

/**
 * Production PostgreSQL repository (Option A: Local Docker PostgreSQL in dev).
 * Every tenant-scoped operation executes inside withTenantTx() with
 * transaction-local set_config('app.tenant_id', $1, true) and parameterized SQL.
 */
export class PostgresCatalogStore implements CatalogStore {
  readonly mode = 'postgresql' as const;

  async appendAuditLog(input: AuditWriteInput): Promise<AuditLogDto> {
    if (!input.tenantId) {
      // Fail closed: runtime role begflow_app has NO RLS bypass on audit_logs (NULL = NULL is falsy).
      // Platform-level null-tenant audit writes require a dedicated privileged path in a future phase.
      throw new AppError(
        403,
        'AUDIT_TENANT_REQUIRED',
        'Tenant-scoped runtime connections cannot write null-tenant audit logs.',
      );
    }
    return withTenantTx(input.tenantId, (client) => insertAuditTx(client, input));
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
    return withTenantTx(input.tenantId, async (client) => {
      const res = await client.query(
        `INSERT INTO sessions (user_id, tenant_id, token_hash, csrf_token_hash, user_agent, ip_address, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id, expires_at`,
        [
          input.userId,
          input.tenantId,
          input.tokenHash,
          input.csrfTokenHash,
          input.userAgent ?? null,
          input.ipAddress ?? null,
          input.expiresAt.toISOString(),
        ],
      );
      const sessionId = String(res.rows[0].id);

      if (input.refreshTokenHash && input.refreshExpiresAt) {
        await client.query(
          `INSERT INTO refresh_tokens (session_id, family_id, token_hash, expires_at)
           VALUES ($1, $2, $3, $4)`,
          [sessionId, crypto.randomUUID(), input.refreshTokenHash, input.refreshExpiresAt.toISOString()],
        );
      }

      const info = await client.query(
        `SELECT u.email, u.full_name, m.id AS membership_id, m.role_key, t.slug
         FROM users u
         JOIN tenant_memberships m ON m.user_id = u.id AND m.tenant_id = $2
         JOIN tenants t ON t.id = $2
         WHERE u.id = $1 AND m.is_active = true AND u.is_active = true`,
        [input.userId, input.tenantId],
      );
      if (info.rowCount === 0) {
        throw new AppError(403, 'MEMBERSHIP_NOT_ACTIVE', 'Active membership required.');
      }
      const row = info.rows[0];
      return {
        id: sessionId,
        userId: input.userId,
        userEmail: String(row.email),
        userName: String(row.full_name),
        membershipId: String(row.membership_id),
        tenantId: input.tenantId,
        tenantSlug: String(row.slug),
        role: String(row.role_key) as RoleKey,
        csrfTokenHash: input.csrfTokenHash,
        expiresAt: new Date(res.rows[0].expires_at as string).toISOString(),
        revokedAt: null,
      };
    });
  }

  async findActiveSessionByTokenHash(tokenHash: string): Promise<SessionRecord | null> {
    // Step 1: Look up session row alone (sessions table does not use tenant RLS) to discover tenant_id.
    const sessRes = await getAppPool().query(
      `SELECT id, user_id, tenant_id, csrf_token_hash, expires_at
       FROM sessions
       WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()`,
      [tokenHash],
    );
    if (sessRes.rowCount === 0) return null;
    const s = sessRes.rows[0];
    if (!s.tenant_id) return null;

    // Step 2: Set transaction-local app.tenant_id BEFORE joining FORCE-RLS tables (tenants, tenant_memberships).
    return withTenantTx(String(s.tenant_id), async (client) => {
      const info = await client.query(
        `SELECT u.email, u.full_name, m.id AS membership_id, m.role_key, t.slug
         FROM users u
         JOIN tenant_memberships m
           ON m.user_id = u.id AND m.tenant_id = $2 AND m.is_active = true
         JOIN tenants t ON t.id = $2
         WHERE u.id = $1 AND u.is_active = true`,
        [s.user_id, s.tenant_id],
      );
      if (info.rowCount === 0) return null;
      const r = info.rows[0];
      return {
        id: String(s.id),
        userId: String(s.user_id),
        userEmail: String(r.email),
        userName: String(r.full_name),
        membershipId: String(r.membership_id),
        tenantId: String(s.tenant_id),
        tenantSlug: String(r.slug),
        role: String(r.role_key) as RoleKey,
        csrfTokenHash: String(s.csrf_token_hash),
        expiresAt: new Date(s.expires_at as string).toISOString(),
        revokedAt: null,
      };
    });
  }

  async revokeSessionByTokenHash(tokenHash: string, reason = 'logout'): Promise<void> {
    const client = await getAppPool().connect();
    try {
      await client.query('BEGIN');
      const res = await client.query(
        `UPDATE sessions
         SET revoked_at = now(), revoked_reason = $2
         WHERE token_hash = $1 AND revoked_at IS NULL
         RETURNING id`,
        [tokenHash, reason],
      );
      if (res.rowCount && res.rowCount > 0) {
        await client.query(
          `UPDATE refresh_tokens SET revoked_at = now()
           WHERE session_id = $1 AND revoked_at IS NULL`,
          [res.rows[0].id],
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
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
    const client = await getAppPool().connect();
    try {
      await client.query('BEGIN');
      const rtRes = await client.query(
        `SELECT id, session_id, family_id, expires_at, rotated_at, revoked_at
         FROM refresh_tokens
         WHERE token_hash = $1
         FOR UPDATE`,
        [input.presentedRefreshHash],
      );
      if (rtRes.rowCount === 0) {
        await client.query('COMMIT');
        return { status: 'invalid' };
      }
      const rt = rtRes.rows[0];
      const sessRes = await client.query(
        `SELECT id, user_id, tenant_id, revoked_at
         FROM sessions
         WHERE id = $1
         FOR UPDATE`,
        [rt.session_id],
      );
      const sess = sessRes.rows[0];

      // Reuse detection: revoked or already-rotated token revokes entire family & session immediately.
      if (rt.rotated_at !== null || rt.revoked_at !== null) {
        await client.query(
          `UPDATE refresh_tokens SET revoked_at = now()
           WHERE family_id = $1 AND revoked_at IS NULL`,
          [rt.family_id],
        );
        if (sess && sess.revoked_at === null) {
          await client.query(
            `UPDATE sessions SET revoked_at = now(), revoked_reason = 'refresh_reuse_detected'
             WHERE id = $1`,
            [sess.id],
          );
        }
        if (sess?.tenant_id) {
          await client.query("SELECT set_config('app.tenant_id', $1, true)", [String(sess.tenant_id)]);
          await insertAuditTx(client, {
            tenantId: String(sess.tenant_id),
            actorUserId: String(sess.user_id),
            actorRole: null,
            action: 'REFRESH_TOKEN_REUSE_DETECTED',
            entityType: 'session',
            entityId: String(sess.id),
            metadata: { familyId: String(rt.family_id) },
            requestId: input.requestId,
          });
        }
        await client.query('COMMIT');
        return {
          status: 'reused',
          tenantId: sess?.tenant_id ? String(sess.tenant_id) : undefined,
          userId: sess?.user_id ? String(sess.user_id) : undefined,
          familyId: String(rt.family_id),
        };
      }

      if (!sess || sess.revoked_at !== null || !sess.tenant_id || new Date(rt.expires_at as string).getTime() <= Date.now()) {
        await client.query(`UPDATE refresh_tokens SET revoked_at = now() WHERE id = $1`, [rt.id]);
        await client.query('COMMIT');
        return { status: 'invalid' };
      }

      await client.query("SELECT set_config('app.tenant_id', $1, true)", [String(sess.tenant_id)]);
      const info = await client.query(
        `SELECT u.email, u.full_name, m.id AS membership_id, m.role_key, t.slug
         FROM users u
         JOIN tenant_memberships m
           ON m.user_id = u.id AND m.tenant_id = $2 AND m.is_active = true
         JOIN tenants t ON t.id = $2
         WHERE u.id = $1 AND u.is_active = true`,
        [sess.user_id, sess.tenant_id],
      );
      if (info.rowCount === 0) {
        await client.query(`UPDATE refresh_tokens SET revoked_at = now() WHERE family_id = $1`, [rt.family_id]);
        await client.query(
          `UPDATE sessions SET revoked_at = now(), revoked_reason = 'membership_inactive' WHERE id = $1`,
          [sess.id],
        );
        await client.query('COMMIT');
        return { status: 'invalid' };
      }

      await client.query(`UPDATE refresh_tokens SET rotated_at = now() WHERE id = $1`, [rt.id]);
      await client.query(
        `INSERT INTO refresh_tokens (session_id, family_id, token_hash, expires_at)
         VALUES ($1, $2, $3, $4)`,
        [sess.id, rt.family_id, input.newRefreshHash, input.newRefreshExpiresAt.toISOString()],
      );
      await client.query(
        `UPDATE sessions
         SET token_hash = $2, csrf_token_hash = $3, expires_at = $4
         WHERE id = $1`,
        [sess.id, input.newAccessTokenHash, input.newCsrfTokenHash, input.newAccessExpiresAt.toISOString()],
      );

      await client.query('COMMIT');
      const r = info.rows[0];
      return {
        status: 'rotated',
        session: {
          id: String(sess.id),
          userId: String(sess.user_id),
          userEmail: String(r.email),
          userName: String(r.full_name),
          membershipId: String(r.membership_id),
          tenantId: String(sess.tenant_id),
          tenantSlug: String(r.slug),
          role: String(r.role_key) as RoleKey,
          csrfTokenHash: input.newCsrfTokenHash,
          expiresAt: input.newAccessExpiresAt.toISOString(),
          revokedAt: null,
        },
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async listUserSessions(actor: ActorContext, currentSessionId: string): Promise<SessionInfoDto[]> {
    const res = await getAppPool().query(
      `SELECT id, user_agent, ip_address, created_at, expires_at
       FROM sessions
       WHERE tenant_id = $1 AND user_id = $2 AND revoked_at IS NULL AND expires_at > now()
       ORDER BY created_at DESC`,
      [actor.tenantId, actor.userId],
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      userAgent: r.user_agent ? String(r.user_agent) : null,
      ipAddress: r.ip_address ? String(r.ip_address) : null,
      createdAt: new Date(r.created_at as string).toISOString(),
      expiresAt: new Date(r.expires_at as string).toISOString(),
      isCurrent: String(r.id) === currentSessionId,
    }));
  }

  async revokeSessionById(
    actor: ActorContext,
    sessionId: string,
    reason = 'manual_revoke',
  ): Promise<boolean> {
    return withTenantTx(actor.tenantId, async (client) => {
      const res = await client.query(
        `UPDATE sessions
         SET revoked_at = now(), revoked_reason = $4
         WHERE id = $1 AND tenant_id = $2 AND user_id = $3 AND revoked_at IS NULL
         RETURNING id`,
        [sessionId, actor.tenantId, actor.userId, reason],
      );
      if (res.rowCount === 0) return false;
      await client.query(
        `UPDATE refresh_tokens SET revoked_at = now() WHERE session_id = $1 AND revoked_at IS NULL`,
        [sessionId],
      );
      await insertAuditTx(client, {
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'SESSION_REVOKED',
        entityType: 'session',
        entityId: sessionId,
        metadata: { reason },
        requestId: actor.requestId,
      });
      return true;
    });
  }

  async revokeAllUserSessions(
    userId: string,
    reason: string,
    options: { tenantId?: string; exceptSessionId?: string } = {},
  ): Promise<number> {
    const client = await getAppPool().connect();
    try {
      await client.query('BEGIN');
      const params: unknown[] = [userId, reason];
      let where = `user_id = $1 AND revoked_at IS NULL`;
      if (options.tenantId) {
        params.push(options.tenantId);
        where += ` AND tenant_id = $${params.length}`;
      }
      if (options.exceptSessionId) {
        params.push(options.exceptSessionId);
        where += ` AND id <> $${params.length}`;
      }
      const res = await client.query(
        `UPDATE sessions SET revoked_at = now(), revoked_reason = $2 WHERE ${where} RETURNING id`,
        params,
      );
      const ids = res.rows.map((r) => String(r.id));
      if (ids.length > 0) {
        await client.query(
          `UPDATE refresh_tokens SET revoked_at = now()
           WHERE session_id = ANY($1::uuid[]) AND revoked_at IS NULL`,
          [ids],
        );
      }
      await client.query('COMMIT');
      return ids.length;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async findAuthUserByEmail(email: string): Promise<AuthUserRecord | null> {
    const res = await getAppPool().query(
      `SELECT id, email, full_name, password_hash, is_active, failed_login_attempts, locked_until
       FROM users WHERE lower(email) = lower($1)`,
      [email],
    );
    if (res.rowCount === 0) return null;
    const r = res.rows[0];
    return {
      id: String(r.id),
      email: String(r.email),
      fullName: String(r.full_name),
      passwordHash: String(r.password_hash),
      isActive: Boolean(r.is_active),
      failedLoginAttempts: Number(r.failed_login_attempts ?? 0),
      lockedUntil: r.locked_until ? new Date(r.locked_until as string).toISOString() : null,
    };
  }

  async findAuthUserById(userId: string): Promise<AuthUserRecord | null> {
    const res = await getAppPool().query(
      `SELECT id, email, full_name, password_hash, is_active, failed_login_attempts, locked_until
       FROM users WHERE id = $1`,
      [userId],
    );
    if (res.rowCount === 0) return null;
    const r = res.rows[0];
    return {
      id: String(r.id),
      email: String(r.email),
      fullName: String(r.full_name),
      passwordHash: String(r.password_hash),
      isActive: Boolean(r.is_active),
      failedLoginAttempts: Number(r.failed_login_attempts ?? 0),
      lockedUntil: r.locked_until ? new Date(r.locked_until as string).toISOString() : null,
    };
  }

  async findActiveMembershipForLogin(
    userId: string,
    tenantSlug?: string,
  ): Promise<{ tenantId: string; tenantSlug: string; membershipId: string; role: RoleKey } | null> {
    // Fail closed on non-UUID identity strings before invoking the helper function.
    if (!uuidSchema.safeParse(userId).success) return null;
    const normalizedSlug = tenantSlug ? tenantSlug.trim().toLowerCase() : null;
    // Uses narrowly scoped SECURITY DEFINER helper (migration 0010) because app.tenant_id is not
    // yet bound during pre-authentication login. Returns at most 1 active non-SUPER_ADMIN membership.
    const res = await getAppPool().query(
      `SELECT membership_id, tenant_id, role_key, tenant_slug
       FROM public.bf_lookup_active_membership_for_login($1::uuid, $2::text)`,
      [userId, normalizedSlug || null],
    );
    if (res.rowCount === 0) return null;
    const r = res.rows[0];
    return {
      tenantId: String(r.tenant_id),
      tenantSlug: String(r.tenant_slug),
      membershipId: String(r.membership_id),
      role: String(r.role_key) as RoleKey,
    };
  }

  async recordLoginFailure(
    userId: string,
    maxAttempts: number,
    lockDurationMs: number,
  ): Promise<{ lockedUntil: string | null }> {
    const lockUntilIso = new Date(Date.now() + lockDurationMs).toISOString();
    const res = await getAppPool().query(
      `UPDATE users
       SET failed_login_attempts = CASE
             WHEN locked_until IS NOT NULL AND locked_until <= now() THEN 1
             ELSE failed_login_attempts + 1
           END,
           locked_until = CASE
             WHEN locked_until IS NOT NULL AND locked_until <= now() THEN NULL
             WHEN failed_login_attempts + 1 >= $2 THEN $3::timestamptz
             ELSE locked_until
           END,
           updated_at = now()
       WHERE id = $1
       RETURNING locked_until`,
      [userId, maxAttempts, lockUntilIso],
    );
    const lu = res.rows[0]?.locked_until;
    return { lockedUntil: lu ? new Date(lu as string).toISOString() : null };
  }

  async recordLoginSuccess(userId: string): Promise<void> {
    await getAppPool().query(
      `UPDATE users
       SET failed_login_attempts = 0, locked_until = NULL, last_login_at = now(), updated_at = now()
       WHERE id = $1`,
      [userId],
    );
  }

  async createPasswordResetToken(input: {
    userId: string;
    tokenHash: string;
    expiresAt: Date;
  }): Promise<void> {
    const client = await getAppPool().connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE password_reset_tokens SET used_at = now() WHERE user_id = $1 AND used_at IS NULL`,
        [input.userId],
      );
      await client.query(
        `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at)
         VALUES ($1, $2, $3)`,
        [input.userId, input.tokenHash, input.expiresAt.toISOString()],
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async consumePasswordResetAndUpdateHash(input: {
    tokenHash: string;
    newPasswordHash: string;
    requestId: string;
  }): Promise<{ userId: string; email: string } | null> {
    const client = await getAppPool().connect();
    try {
      await client.query('BEGIN');
      const res = await client.query(
        `SELECT id, user_id
         FROM password_reset_tokens
         WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()
         FOR UPDATE`,
        [input.tokenHash],
      );
      if (res.rowCount === 0) {
        await client.query('COMMIT');
        return null;
      }
      const userId = String(res.rows[0].user_id);
      await client.query(
        `UPDATE password_reset_tokens SET used_at = now() WHERE user_id = $1 AND used_at IS NULL`,
        [userId],
      );
      const uRes = await client.query(
        `UPDATE users
         SET password_hash = $2,
             failed_login_attempts = 0,
             locked_until = NULL,
             password_changed_at = now(),
             updated_at = now()
         WHERE id = $1 AND is_active = true
         RETURNING email`,
        [userId, input.newPasswordHash],
      );
      if (uRes.rowCount === 0) {
        await client.query('ROLLBACK');
        return null;
      }
      const revoked = await client.query(
        `UPDATE sessions SET revoked_at = now(), revoked_reason = 'password_reset'
         WHERE user_id = $1 AND revoked_at IS NULL
         RETURNING id`,
        [userId],
      );
      const ids = revoked.rows.map((r) => String(r.id));
      if (ids.length > 0) {
        await client.query(
          `UPDATE refresh_tokens SET revoked_at = now()
           WHERE session_id = ANY($1::uuid[]) AND revoked_at IS NULL`,
          [ids],
        );
      }
      // Best-effort tenant-scoped audit log using the first active membership discovered on sessions or memberships.
      const memRes = await client.query(
        `SELECT tenant_id FROM sessions WHERE user_id = $1 AND tenant_id IS NOT NULL ORDER BY created_at DESC LIMIT 1`,
        [userId],
      );
      if (memRes.rowCount && memRes.rowCount > 0 && memRes.rows[0].tenant_id) {
        const auditTenantId = String(memRes.rows[0].tenant_id);
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [auditTenantId]);
        await insertAuditTx(client, {
          tenantId: auditTenantId,
          actorUserId: userId,
          actorRole: null,
          action: 'PASSWORD_RESET_COMPLETED',
          entityType: 'user',
          entityId: userId,
          metadata: { revokedSessions: ids.length },
          requestId: input.requestId,
        });
      }
      await client.query('COMMIT');
      return { userId, email: String(uRes.rows[0].email) };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async updateUserPassword(input: {
    actor: ActorContext;
    newPasswordHash: string;
    currentSessionId: string;
  }): Promise<void> {
    await withTenantTx(input.actor.tenantId, async (client) => {
      await client.query(
        `UPDATE users
         SET password_hash = $2,
             failed_login_attempts = 0,
             locked_until = NULL,
             password_changed_at = now(),
             updated_at = now()
         WHERE id = $1`,
        [input.actor.userId, input.newPasswordHash],
      );
      const rev = await client.query(
        `UPDATE sessions
         SET revoked_at = now(), revoked_reason = 'password_changed'
         WHERE user_id = $1 AND id <> $2 AND revoked_at IS NULL
         RETURNING id`,
        [input.actor.userId, input.currentSessionId],
      );
      const revIds = rev.rows.map((r) => String(r.id));
      if (revIds.length > 0) {
        await client.query(
          `UPDATE refresh_tokens SET revoked_at = now()
           WHERE session_id = ANY($1::uuid[]) AND revoked_at IS NULL`,
          [revIds],
        );
      }
      await insertAuditTx(client, {
        tenantId: input.actor.tenantId,
        actorUserId: input.actor.userId,
        actorRole: input.actor.role,
        action: 'PASSWORD_CHANGED',
        entityType: 'user',
        entityId: input.actor.userId,
        metadata: { revokedSessions: revIds.length },
        requestId: input.actor.requestId,
      });
    });
  }

  async listStaffMembers(actor: ActorContext): Promise<StaffMemberDto[]> {
    return withTenantTx(actor.tenantId, async (client) => {
      const res = await client.query(
        `SELECT m.id AS membership_id, m.user_id, m.role_key, m.is_active, m.created_at,
                u.email, u.full_name, u.last_login_at, u.locked_until
         FROM tenant_memberships m
         JOIN users u ON u.id = m.user_id
         WHERE m.tenant_id = $1 AND m.role_key <> 'SUPER_ADMIN'
         ORDER BY m.created_at ASC`,
        [actor.tenantId],
      );
      return res.rows.map((r) => ({
        membershipId: String(r.membership_id),
        userId: String(r.user_id),
        email: String(r.email),
        fullName: String(r.full_name),
        role: String(r.role_key) as Exclude<RoleKey, 'SUPER_ADMIN'>,
        isActive: Boolean(r.is_active),
        lastLoginAt: r.last_login_at ? new Date(r.last_login_at as string).toISOString() : null,
        lockedUntil:
          r.locked_until && new Date(r.locked_until as string).getTime() > Date.now()
            ? new Date(r.locked_until as string).toISOString()
            : null,
        createdAt: new Date(r.created_at as string).toISOString(),
      }));
    });
  }

  async listStaffInvites(actor: ActorContext): Promise<StaffInviteDto[]> {
    return withTenantTx(actor.tenantId, async (client) => {
      const res = await client.query(
        `SELECT id, tenant_id, email, full_name, role_key, expires_at, accepted_at, revoked_at, created_at
         FROM staff_invites
         WHERE tenant_id = $1
         ORDER BY created_at DESC`,
        [actor.tenantId],
      );
      return res.rows.map((r) => {
        const acceptedAt = r.accepted_at ? new Date(r.accepted_at as string).toISOString() : null;
        const revokedAt = r.revoked_at ? new Date(r.revoked_at as string).toISOString() : null;
        const expiresAt = new Date(r.expires_at as string).toISOString();
        const status: StaffInviteDto['status'] = acceptedAt
          ? 'ACCEPTED'
          : revokedAt
            ? 'REVOKED'
            : new Date(expiresAt).getTime() <= Date.now()
              ? 'EXPIRED'
              : 'PENDING';
        return {
          id: String(r.id),
          tenantId: String(r.tenant_id),
          email: String(r.email),
          fullName: String(r.full_name),
          role: String(r.role_key) as Exclude<RoleKey, 'SUPER_ADMIN'>,
          expiresAt,
          acceptedAt,
          revokedAt,
          createdAt: new Date(r.created_at as string).toISOString(),
          status,
        };
      });
    });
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
    if (actor.role !== 'OWNER' && (input.role === 'OWNER' || input.role === 'ADMIN')) {
      throw new AppError(
        403,
        'ROLE_HIERARCHY_FORBIDDEN',
        'Only a restaurant Owner can assign or manage Owner and Admin roles.',
      );
    }
    const normalizedEmail = input.email.toLowerCase();
    return withTenantTx(actor.tenantId, async (client) => {
      const existing = await client.query(
        `SELECT 1 FROM tenant_memberships m
         JOIN users u ON u.id = m.user_id
         WHERE m.tenant_id = $1 AND lower(u.email) = $2 AND m.is_active = true`,
        [actor.tenantId, normalizedEmail],
      );
      if (existing.rowCount && existing.rowCount > 0) {
        throw new AppError(409, 'MEMBER_ALREADY_EXISTS', 'A staff member with this email is already active.');
      }
      const pending = await client.query(
        `SELECT 1 FROM staff_invites
         WHERE tenant_id = $1 AND lower(email) = $2 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now()`,
        [actor.tenantId, normalizedEmail],
      );
      if (pending.rowCount && pending.rowCount > 0) {
        throw new AppError(409, 'INVITE_ALREADY_PENDING', 'A pending invitation already exists for this email.');
      }
      const res = await client.query(
        `INSERT INTO staff_invites
           (tenant_id, email, full_name, role_key, invite_token_hash, invited_by_membership_id, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id, tenant_id, email, full_name, role_key, expires_at, accepted_at, revoked_at, created_at`,
        [
          actor.tenantId,
          normalizedEmail,
          input.fullName,
          input.role,
          input.tokenHash,
          actor.membershipId,
          input.expiresAt.toISOString(),
        ],
      );
      const r = res.rows[0];
      await insertAuditTx(client, {
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'STAFF_INVITED',
        entityType: 'staff_invite',
        entityId: String(r.id),
        metadata: { email: normalizedEmail, role: input.role },
        requestId: actor.requestId,
      });
      return {
        id: String(r.id),
        tenantId: String(r.tenant_id),
        email: String(r.email),
        fullName: String(r.full_name),
        role: String(r.role_key) as Exclude<RoleKey, 'SUPER_ADMIN'>,
        expiresAt: new Date(r.expires_at as string).toISOString(),
        acceptedAt: null,
        revokedAt: null,
        createdAt: new Date(r.created_at as string).toISOString(),
        status: 'PENDING',
      };
    });
  }

  async revokeStaffInvite(actor: ActorContext, inviteId: string): Promise<StaffInviteDto> {
    return withTenantTx(actor.tenantId, async (client) => {
      const cur = await client.query(
        `SELECT * FROM staff_invites WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
        [inviteId, actor.tenantId],
      );
      if (cur.rowCount === 0) throw new AppError(404, 'INVITE_NOT_FOUND', 'Invitation not found.');
      const row = cur.rows[0];
      const invRole = String(row.role_key) as Exclude<RoleKey, 'SUPER_ADMIN'>;
      if (actor.role !== 'OWNER' && (invRole === 'OWNER' || invRole === 'ADMIN')) {
        throw new AppError(
          403,
          'ROLE_HIERARCHY_FORBIDDEN',
          'Only a restaurant Owner can revoke Owner or Admin invitations.',
        );
      }
      if (row.accepted_at) {
        throw new AppError(409, 'INVITE_ALREADY_ACCEPTED', 'Accepted invitations cannot be revoked.');
      }
      const updated = row.revoked_at
        ? row
        : (
            await client.query(
              `UPDATE staff_invites SET revoked_at = now() WHERE id = $1 RETURNING *`,
              [inviteId],
            )
          ).rows[0];
      if (!row.revoked_at) {
        await insertAuditTx(client, {
          tenantId: actor.tenantId,
          actorUserId: actor.userId,
          actorRole: actor.role,
          action: 'STAFF_INVITE_REVOKED',
          entityType: 'staff_invite',
          entityId: inviteId,
          metadata: { email: String(row.email), role: String(row.role_key) },
          requestId: actor.requestId,
        });
      }
      return {
        id: String(updated.id),
        tenantId: String(updated.tenant_id),
        email: String(updated.email),
        fullName: String(updated.full_name),
        role: String(updated.role_key) as Exclude<RoleKey, 'SUPER_ADMIN'>,
        expiresAt: new Date(updated.expires_at as string).toISOString(),
        acceptedAt: null,
        revokedAt: new Date(updated.revoked_at as string).toISOString(),
        createdAt: new Date(updated.created_at as string).toISOString(),
        status: 'REVOKED',
      };
    });
  }

  async getPublicInvitePreview(tokenHash: string): Promise<PublicInvitePreviewDto | null> {
    if (!/^[a-f0-9]{64}$/.test(tokenHash)) return null;
    // Scoped SECURITY DEFINER helper (migration 0010) enforces unaccepted, unrevoked, unexpired status
    // and never returns token hashes, tenant_id, or internal ids.
    const res = await getAppPool().query(
      `SELECT tenant_slug, display_name, email, full_name, role_key, expires_at
       FROM public.bf_lookup_public_invite_preview($1::text)`,
      [tokenHash],
    );
    if (res.rowCount === 0) return null;
    const r = res.rows[0];
    return {
      tenantSlug: String(r.tenant_slug),
      restaurantName: String(r.display_name),
      email: String(r.email),
      fullName: String(r.full_name),
      role: String(r.role_key) as Exclude<RoleKey, 'SUPER_ADMIN'>,
      expiresAt: new Date(r.expires_at as string).toISOString(),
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
    if (!/^[a-f0-9]{64}$/.test(input.tokenHash)) {
      throw new AppError(404, 'INVITE_INVALID', 'This invitation link is invalid or expired.');
    }
    const client = await getAppPool().connect();
    try {
      await client.query('BEGIN');
      // Step 1: Resolve ONLY (invite_id, tenant_id) via scoped SECURITY DEFINER helper (migration 0010).
      const resolved = await client.query(
        `SELECT invite_id, tenant_id FROM public.bf_resolve_invite_tenant($1::text)`,
        [input.tokenHash],
      );
      if (resolved.rowCount === 0) {
        throw new AppError(404, 'INVITE_INVALID', 'This invitation link is invalid or expired.');
      }
      const inviteId = String(resolved.rows[0].invite_id);
      const tenantId = String(resolved.rows[0].tenant_id);
      if (!uuidSchema.safeParse(inviteId).success || !uuidSchema.safeParse(tenantId).success) {
        throw new AppError(404, 'INVITE_INVALID', 'This invitation link is invalid or expired.');
      }

      // Step 2: Bind transaction-local tenant context BEFORE any tenant-scoped reads or writes.
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      await client.query("SELECT set_config('app.is_super_admin', 'false', true)");

      // Step 3: Lock the exact invite row strictly under normal FORCE RLS.
      const invRes = await client.query(
        `SELECT * FROM staff_invites WHERE id = $1 AND tenant_id = $2 AND invite_token_hash = $3 FOR UPDATE`,
        [inviteId, tenantId, input.tokenHash],
      );
      if (invRes.rowCount === 0) {
        throw new AppError(404, 'INVITE_INVALID', 'This invitation link is invalid or expired.');
      }
      const inv = invRes.rows[0];
      if (inv.accepted_at || inv.revoked_at || new Date(inv.expires_at as string).getTime() <= Date.now()) {
        throw new AppError(410, 'INVITE_EXPIRED_OR_USED', 'This invitation link is no longer valid.');
      }
      const roleRaw = String(inv.role_key);
      if (roleRaw === 'SUPER_ADMIN') {
        throw new AppError(
          403,
          'ROLE_HIERARCHY_FORBIDDEN',
          'Super Admin accounts cannot be created via staff invitations.',
        );
      }

      const tRes = await client.query(`SELECT slug FROM tenants WHERE id = $1`, [tenantId]);
      if (tRes.rowCount === 0) throw new AppError(404, 'TENANT_NOT_FOUND', 'Restaurant not found.');

      const userRes = await client.query(
        `INSERT INTO users (email, full_name, password_hash, password_changed_at)
         VALUES ($1, $2, $3, now())
         ON CONFLICT (email) DO NOTHING
         RETURNING id`,
        [String(inv.email).toLowerCase(), input.fullName?.trim() || String(inv.full_name), input.passwordHash],
      );
      if (userRes.rowCount === 0) {
        throw new AppError(
          409,
          'EMAIL_ALREADY_REGISTERED',
          'An account with this email already exists. Ask your administrator for a different email.',
        );
      }
      const userId = String(userRes.rows[0].id);
      const role = roleRaw as Exclude<RoleKey, 'SUPER_ADMIN'>;
      const memRes = await client.query(
        `INSERT INTO tenant_memberships (tenant_id, user_id, role_key)
         VALUES ($1, $2, $3)
         RETURNING id`,
        [tenantId, userId, role],
      );
      const membershipId = String(memRes.rows[0].id);
      const invUpd = await client.query(
        `UPDATE staff_invites
         SET accepted_at = now()
         WHERE id = $1 AND tenant_id = $2 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now()
         RETURNING id`,
        [inviteId, tenantId],
      );
      if (invUpd.rowCount !== 1) {
        throw new AppError(410, 'INVITE_EXPIRED_OR_USED', 'This invitation link is no longer valid.');
      }
      await insertAuditTx(client, {
        tenantId,
        actorUserId: userId,
        actorRole: role,
        action: 'STAFF_INVITE_ACCEPTED',
        entityType: 'tenant_membership',
        entityId: membershipId,
        metadata: { email: String(inv.email), role, inviteId },
        requestId: input.requestId,
      });
      await client.query('COMMIT');
      return {
        userId,
        tenantId,
        tenantSlug: String(tRes.rows[0].slug),
        membershipId,
        role,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async updateStaffRole(
    actor: ActorContext,
    membershipId: string,
    newRole: Exclude<RoleKey, 'SUPER_ADMIN'>,
  ): Promise<StaffMemberDto> {
    return withTenantTx(actor.tenantId, async (client) => {
      const cur = await client.query(
        `SELECT m.*, u.email, u.full_name, u.last_login_at, u.locked_until
         FROM tenant_memberships m JOIN users u ON u.id = m.user_id
         WHERE m.id = $1 AND m.tenant_id = $2 AND m.role_key <> 'SUPER_ADMIN'
         FOR UPDATE`,
        [membershipId, actor.tenantId],
      );
      if (cur.rowCount === 0) throw new AppError(404, 'STAFF_MEMBER_NOT_FOUND', 'Staff member not found.');
      const row = cur.rows[0];
      const oldRole = String(row.role_key) as Exclude<RoleKey, 'SUPER_ADMIN'>;
      if (actor.role !== 'OWNER' && (oldRole === 'OWNER' || oldRole === 'ADMIN' || newRole === 'OWNER' || newRole === 'ADMIN')) {
        throw new AppError(403, 'ROLE_HIERARCHY_FORBIDDEN', 'Only a restaurant Owner can assign or manage Owner and Admin roles.');
      }
      if (oldRole === 'OWNER' && newRole !== 'OWNER' && row.is_active) {
        const owners = await client.query(
          `SELECT count(*)::int AS cnt FROM tenant_memberships
           WHERE tenant_id = $1 AND role_key = 'OWNER' AND is_active = true`,
          [actor.tenantId],
        );
        if ((owners.rows[0]?.cnt ?? 0) <= 1) {
          throw new AppError(409, 'LAST_OWNER_REQUIRED', 'A restaurant must keep at least one active Owner.');
        }
      }
      await client.query(`UPDATE tenant_memberships SET role_key = $2 WHERE id = $1`, [membershipId, newRole]);
      const rev = await client.query(
        `UPDATE sessions SET revoked_at = now(), revoked_reason = 'role_changed'
         WHERE tenant_id = $1 AND user_id = $2 AND revoked_at IS NULL
         RETURNING id`,
        [actor.tenantId, row.user_id],
      );
      const revIds = rev.rows.map((r) => String(r.id));
      if (revIds.length > 0) {
        await client.query(
          `UPDATE refresh_tokens SET revoked_at = now()
           WHERE session_id = ANY($1::uuid[]) AND revoked_at IS NULL`,
          [revIds],
        );
      }
      await insertAuditTx(client, {
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'STAFF_ROLE_CHANGED',
        entityType: 'tenant_membership',
        entityId: membershipId,
        metadata: { oldRole, newRole, revokedSessions: revIds.length },
        requestId: actor.requestId,
      });
      return {
        membershipId: String(row.id),
        userId: String(row.user_id),
        email: String(row.email),
        fullName: String(row.full_name),
        role: newRole,
        isActive: Boolean(row.is_active),
        lastLoginAt: row.last_login_at ? new Date(row.last_login_at as string).toISOString() : null,
        lockedUntil:
          row.locked_until && new Date(row.locked_until as string).getTime() > Date.now()
            ? new Date(row.locked_until as string).toISOString()
            : null,
        createdAt: new Date(row.created_at as string).toISOString(),
      };
    });
  }

  async setStaffActiveStatus(
    actor: ActorContext,
    membershipId: string,
    isActive: boolean,
  ): Promise<StaffMemberDto> {
    return withTenantTx(actor.tenantId, async (client) => {
      const cur = await client.query(
        `SELECT m.*, u.email, u.full_name, u.last_login_at, u.locked_until
         FROM tenant_memberships m JOIN users u ON u.id = m.user_id
         WHERE m.id = $1 AND m.tenant_id = $2 AND m.role_key <> 'SUPER_ADMIN'
         FOR UPDATE`,
        [membershipId, actor.tenantId],
      );
      if (cur.rowCount === 0) throw new AppError(404, 'STAFF_MEMBER_NOT_FOUND', 'Staff member not found.');
      const row = cur.rows[0];
      const role = String(row.role_key) as Exclude<RoleKey, 'SUPER_ADMIN'>;
      if (actor.role !== 'OWNER' && (role === 'OWNER' || role === 'ADMIN')) {
        throw new AppError(403, 'ROLE_HIERARCHY_FORBIDDEN', 'Only a restaurant Owner can manage Owner and Admin accounts.');
      }
      if (!isActive && String(row.id) === actor.membershipId) {
        throw new AppError(409, 'CANNOT_DEACTIVATE_SELF', 'You cannot deactivate your own account.');
      }
      if (!isActive && role === 'OWNER' && row.is_active) {
        const owners = await client.query(
          `SELECT count(*)::int AS cnt FROM tenant_memberships
           WHERE tenant_id = $1 AND role_key = 'OWNER' AND is_active = true`,
          [actor.tenantId],
        );
        if ((owners.rows[0]?.cnt ?? 0) <= 1) {
          throw new AppError(409, 'LAST_OWNER_REQUIRED', 'A restaurant must keep at least one active Owner.');
        }
      }
      await client.query(`UPDATE tenant_memberships SET is_active = $2 WHERE id = $1`, [membershipId, isActive]);
      let revokedCount = 0;
      if (!isActive) {
        const rev = await client.query(
          `UPDATE sessions SET revoked_at = now(), revoked_reason = 'staff_deactivated'
           WHERE tenant_id = $1 AND user_id = $2 AND revoked_at IS NULL
           RETURNING id`,
          [actor.tenantId, row.user_id],
        );
        const revIds = rev.rows.map((r) => String(r.id));
        revokedCount = revIds.length;
        if (revIds.length > 0) {
          await client.query(
            `UPDATE refresh_tokens SET revoked_at = now()
             WHERE session_id = ANY($1::uuid[]) AND revoked_at IS NULL`,
            [revIds],
          );
        }
      }
      await insertAuditTx(client, {
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: isActive ? 'STAFF_ACTIVATED' : 'STAFF_DEACTIVATED',
        entityType: 'tenant_membership',
        entityId: membershipId,
        metadata: { revokedSessions: revokedCount },
        requestId: actor.requestId,
      });
      return {
        membershipId: String(row.id),
        userId: String(row.user_id),
        email: String(row.email),
        fullName: String(row.full_name),
        role,
        isActive,
        lastLoginAt: row.last_login_at ? new Date(row.last_login_at as string).toISOString() : null,
        lockedUntil:
          row.locked_until && new Date(row.locked_until as string).getTime() > Date.now()
            ? new Date(row.locked_until as string).toISOString()
            : null,
        createdAt: new Date(row.created_at as string).toISOString(),
      };
    });
  }

  async createDevRoleMembership(): Promise<never> {
    throw new AppError(
      403,
      'DEV_ROLE_SWITCH_DISABLED',
      'Dev role switching is disabled when connected to PostgreSQL. Use authenticated staff invites.',
    );
  }

  async onboardRestaurant(input: OnboardRestaurantInput): Promise<OnboardRestaurantResult> {
    const client = await getAppPool().connect();
    try {
      await client.query('BEGIN');
      // Pre-generate tenant UUID and bind transaction-local app.tenant_id BEFORE INSERT INTO tenants
      // so FORCE ROW LEVEL SECURITY WITH CHECK (id = app.tenant_id) succeeds for begflow_app.
      const tenantId = crypto.randomUUID();
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);

      const taxRegistered = Boolean(input.taxRegistered ?? input.gstRegistered ?? false);
      const gstRegistered = Boolean(
        input.gstRegistered ??
          (taxRegistered && input.countryCode === 'IN' && (input.taxName?.toUpperCase() === 'GST' || !input.taxName)),
      );
      const resolvedTaxId = taxRegistered ? (input.taxId ?? input.gstin ?? null) : null;
      const gstinRegex = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;
      const resolvedGstin =
        gstRegistered && input.gstin
          ? input.gstin.toUpperCase()
          : gstRegistered && resolvedTaxId && gstinRegex.test(resolvedTaxId.toUpperCase())
            ? resolvedTaxId.toUpperCase()
            : null;

      const tenantRes = await client.query(
        `INSERT INTO tenants
           (id, slug, legal_name, display_name, country_code, currency_code, time_zone,
            tax_registered, tax_name, tax_id, tax_inclusive,
            gstin, gst_registered, default_tax_rate_bps,
            contact_email, contact_phone, address_line, address_line_2, city, state, postal_code)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
         RETURNING *`,
        [
          tenantId,
          input.slug.toLowerCase(),
          input.legalName,
          input.displayName,
          input.countryCode ? input.countryCode.toUpperCase() : null,
          input.currencyCode ? input.currencyCode.toUpperCase() : null,
          input.timeZone ?? null,
          taxRegistered,
          input.taxName ?? (gstRegistered ? 'GST' : null),
          resolvedTaxId,
          Boolean(input.taxInclusive ?? false),
          resolvedGstin,
          gstRegistered,
          input.defaultTaxRateBps,
          input.ownerEmail.toLowerCase(),
          input.contactPhone ?? null,
          input.addressLine ?? null,
          input.addressLine2 ?? null,
          input.city ?? null,
          input.state ?? null,
          input.postalCode ?? null,
        ],
      );
      const tenant = mapTenant(tenantRes.rows[0]);

      // Reject existing email instead of overwriting full_name or binding unverified ownership.
      const userRes = await client.query(
        `INSERT INTO users (email, full_name, password_hash, password_changed_at)
         VALUES ($1, $2, $3, now())
         ON CONFLICT (email) DO NOTHING
         RETURNING id, email, full_name`,
        [input.ownerEmail.toLowerCase(), input.ownerName, input.ownerPasswordHash],
      );
      if (userRes.rowCount === 0) {
        throw new AppError(
          409,
          'EMAIL_ALREADY_REGISTERED',
          'An account with this email already exists. Sign in first to add another restaurant.',
        );
      }
      const ownerRow = userRes.rows[0];

      const memRes = await client.query(
        `INSERT INTO tenant_memberships (tenant_id, user_id, role_key)
         VALUES ($1, $2, 'OWNER')
         RETURNING id, role_key`,
        [tenant.id, ownerRow.id],
      );

      await insertAuditTx(client, {
        tenantId: tenant.id,
        actorUserId: String(ownerRow.id),
        actorRole: 'OWNER',
        action: 'RESTAURANT_REGISTERED',
        entityType: 'tenant',
        entityId: tenant.id,
        metadata: { slug: tenant.slug, gstRegistered: tenant.gstRegistered },
        requestId: input.requestId,
      });

      await client.query('COMMIT');
      return {
        restaurant: tenant,
        ownerUser: {
          id: String(ownerRow.id),
          email: String(ownerRow.email),
          fullName: String(ownerRow.full_name),
        },
        membership: { id: String(memRes.rows[0].id), role: 'OWNER' },
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (err instanceof AppError) {
        throw err;
      }
      if (isPgCode(err, '23505')) {
        throw new AppError(409, 'DUPLICATE_SLUG', `Restaurant identifier "${input.slug}" already exists.`);
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async getRestaurantProfile(actor: ActorContext): Promise<RestaurantProfileDto> {
    return withTenantTx(actor.tenantId, async (client) => {
      const res = await client.query('SELECT * FROM tenants WHERE id = $1', [actor.tenantId]);
      if (res.rowCount === 0) throw new AppError(404, 'TENANT_NOT_FOUND', 'Restaurant not found.');
      return mapTenant(res.rows[0]);
    });
  }

  async updateRestaurantProfile(
    actor: ActorContext,
    input: UpdateRestaurantProfileInput,
  ): Promise<RestaurantProfileDto> {
    return withTenantTx(actor.tenantId, async (client) => {
      const current = await client.query('SELECT * FROM tenants WHERE id = $1 FOR UPDATE', [
        actor.tenantId,
      ]);
      if (current.rowCount === 0) throw new AppError(404, 'TENANT_NOT_FOUND', 'Restaurant not found.');
      const existing = current.rows[0];
      const mergedSettings = {
        ...((existing.settings as Record<string, unknown>) ?? {}),
        ...(input.settings ?? {}),
        prepaidOnly: true,
      };

      const nextTaxRegistered =
        input.taxRegistered !== undefined
          ? input.taxRegistered
          : input.gstRegistered !== undefined
            ? input.gstRegistered
            : Boolean(existing.tax_registered ?? existing.gst_registered);
      const nextGstRegistered =
        input.gstRegistered !== undefined
          ? input.gstRegistered
          : nextTaxRegistered
            ? Boolean(existing.gst_registered)
            : false;
      const nextTaxId = nextTaxRegistered
        ? input.taxId !== undefined
          ? input.taxId
          : input.gstin !== undefined && input.gstin !== null
            ? input.gstin
            : existing.tax_id
        : null;
      const nextGstin = nextGstRegistered
        ? input.gstin === undefined
          ? existing.gstin
          : input.gstin
        : null;

      const res = await client.query(
        `UPDATE tenants SET
           legal_name = COALESCE($2, legal_name),
           display_name = COALESCE($3, display_name),
           country_code = $4,
           currency_code = $5,
           time_zone = $6,
           contact_email = $7,
           contact_phone = $8,
           address_line = $9,
           address_line_2 = $10,
           city = $11,
           state = $12,
           postal_code = $13,
           tax_registered = $14,
           tax_name = $15,
           tax_id = $16,
           tax_inclusive = $17,
           gst_registered = $18,
           gstin = $19,
           default_tax_rate_bps = COALESCE($20, default_tax_rate_bps),
           settings = $21::jsonb,
           updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [
          actor.tenantId,
          input.legalName ?? null,
          input.displayName ?? null,
          input.countryCode === undefined ? existing.country_code : input.countryCode ? input.countryCode.toUpperCase() : null,
          input.currencyCode === undefined ? existing.currency_code : input.currencyCode ? input.currencyCode.toUpperCase() : null,
          input.timeZone === undefined ? existing.time_zone : input.timeZone,
          input.contactEmail === undefined ? existing.contact_email : input.contactEmail,
          input.contactPhone === undefined ? existing.contact_phone : input.contactPhone,
          input.addressLine === undefined ? existing.address_line : input.addressLine,
          input.addressLine2 === undefined ? existing.address_line_2 : input.addressLine2,
          input.city === undefined ? existing.city : input.city,
          input.state === undefined ? existing.state : input.state,
          input.postalCode === undefined ? existing.postal_code : input.postalCode,
          nextTaxRegistered,
          input.taxName === undefined ? existing.tax_name : input.taxName,
          nextTaxId,
          input.taxInclusive === undefined ? Boolean(existing.tax_inclusive ?? false) : input.taxInclusive,
          nextGstRegistered,
          nextGstin,
          input.defaultTaxRateBps ?? null,
          JSON.stringify(mergedSettings),
        ],
      );

      await insertAuditTx(client, {
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'RESTAURANT_PROFILE_UPDATED',
        entityType: 'tenant',
        entityId: actor.tenantId,
        metadata: { updatedFields: Object.keys(input) },
        requestId: actor.requestId,
      });

      return mapTenant(res.rows[0]);
    });
  }

  async setRestaurantActiveStatus(
    actor: ActorContext,
    isActive: boolean,
    reason?: string,
  ): Promise<RestaurantProfileDto> {
    return withTenantTx(actor.tenantId, async (client) => {
      const res = await client.query(
        `UPDATE tenants SET is_active = $2, updated_at = now() WHERE id = $1 RETURNING *`,
        [actor.tenantId, isActive],
      );
      if (res.rowCount === 0) throw new AppError(404, 'TENANT_NOT_FOUND', 'Restaurant not found.');
      await insertAuditTx(client, {
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: isActive ? 'RESTAURANT_ACTIVATED' : 'RESTAURANT_DEACTIVATED',
        entityType: 'tenant',
        entityId: actor.tenantId,
        metadata: { reason: reason ?? null },
        requestId: actor.requestId,
      });
      return mapTenant(res.rows[0]);
    });
  }

  async listCategories(actor: ActorContext, includeArchived = false): Promise<MenuCategoryDto[]> {
    return withTenantTx(actor.tenantId, async (client) => {
      const res = await client.query(
        `SELECT * FROM menu_categories
         WHERE ($1::boolean OR archived_at IS NULL)
         ORDER BY sort_order ASC, created_at ASC`,
        [includeArchived],
      );
      return res.rows.map(mapCategory);
    });
  }

  async createCategory(actor: ActorContext, input: CreateCategoryInput): Promise<MenuCategoryDto> {
    try {
      return await withTenantTx(actor.tenantId, async (client) => {
        const res = await client.query(
          `INSERT INTO menu_categories (tenant_id, name, description, sort_order, is_active)
           VALUES ($1, $2, $3, $4, $5)
           RETURNING *`,
          [actor.tenantId, input.name, input.description ?? null, input.sortOrder, input.isActive],
        );
        const cat = mapCategory(res.rows[0]);
        await insertAuditTx(client, {
          tenantId: actor.tenantId,
          actorUserId: actor.userId,
          actorRole: actor.role,
          action: 'CATEGORY_CREATED',
          entityType: 'menu_category',
          entityId: cat.id,
          metadata: { name: cat.name },
          requestId: actor.requestId,
        });
        return cat;
      });
    } catch (err) {
      if (isPgCode(err, '23505')) {
        throw new AppError(409, 'DUPLICATE_CATEGORY', `Category "${input.name}" already exists.`);
      }
      throw err;
    }
  }

  async updateCategory(
    actor: ActorContext,
    categoryId: string,
    input: UpdateCategoryInput,
  ): Promise<MenuCategoryDto> {
    try {
      return await withTenantTx(actor.tenantId, async (client) => {
        const cur = await client.query(
          `SELECT * FROM menu_categories WHERE id = $1 AND archived_at IS NULL FOR UPDATE`,
          [categoryId],
        );
        if (cur.rowCount === 0) throw new AppError(404, 'CATEGORY_NOT_FOUND', 'Menu category not found.');
        const existing = cur.rows[0];
        const res = await client.query(
          `UPDATE menu_categories SET
             name = COALESCE($2, name),
             description = $3,
             sort_order = COALESCE($4, sort_order),
             is_active = COALESCE($5, is_active),
             updated_at = now()
           WHERE id = $1
           RETURNING *`,
          [
            categoryId,
            input.name ?? null,
            input.description === undefined ? existing.description : input.description,
            input.sortOrder ?? null,
            input.isActive ?? null,
          ],
        );
        await insertAuditTx(client, {
          tenantId: actor.tenantId,
          actorUserId: actor.userId,
          actorRole: actor.role,
          action: 'CATEGORY_UPDATED',
          entityType: 'menu_category',
          entityId: categoryId,
          metadata: { updatedFields: Object.keys(input) },
          requestId: actor.requestId,
        });
        return mapCategory(res.rows[0]);
      });
    } catch (err) {
      if (isPgCode(err, '23505')) {
        throw new AppError(409, 'DUPLICATE_CATEGORY', 'Category name already exists.');
      }
      throw err;
    }
  }

  async reorderCategories(actor: ActorContext, orderedIds: string[]): Promise<MenuCategoryDto[]> {
    return withTenantTx(actor.tenantId, async (client) => {
      for (let i = 0; i < orderedIds.length; i += 1) {
        const res = await client.query(
          `UPDATE menu_categories SET sort_order = $2, updated_at = now()
           WHERE id = $1 AND archived_at IS NULL`,
          [orderedIds[i], i],
        );
        if (res.rowCount === 0) {
          throw new AppError(404, 'CATEGORY_NOT_FOUND', 'One or more categories not found.');
        }
      }
      await insertAuditTx(client, {
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'CATEGORIES_REORDERED',
        entityType: 'menu_category',
        entityId: null,
        metadata: { count: orderedIds.length },
        requestId: actor.requestId,
      });
      const list = await client.query(
        `SELECT * FROM menu_categories WHERE archived_at IS NULL ORDER BY sort_order ASC, created_at ASC`,
      );
      return list.rows.map(mapCategory);
    });
  }

  async deleteOrArchiveCategory(
    actor: ActorContext,
    categoryId: string,
  ): Promise<{ archived: true }> {
    return withTenantTx(actor.tenantId, async (client) => {
      const countRes = await client.query(
        `SELECT count(*)::int AS cnt FROM menu_items WHERE category_id = $1 AND archived_at IS NULL`,
        [categoryId],
      );
      if (Number(countRes.rows[0]?.cnt ?? 0) > 0) {
        throw new AppError(
          409,
          'CATEGORY_NOT_EMPTY',
          'Archive or move active menu items before deleting this category.',
        );
      }
      const res = await client.query(
        `UPDATE menu_categories SET archived_at = now(), is_active = false, updated_at = now()
         WHERE id = $1 AND archived_at IS NULL RETURNING name`,
        [categoryId],
      );
      if (res.rowCount === 0) throw new AppError(404, 'CATEGORY_NOT_FOUND', 'Menu category not found.');
      await insertAuditTx(client, {
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'CATEGORY_ARCHIVED',
        entityType: 'menu_category',
        entityId: categoryId,
        metadata: { name: String(res.rows[0].name) },
        requestId: actor.requestId,
      });
      return { archived: true };
    });
  }

  async listMenuItems(
    actor: ActorContext,
    options?: { categoryId?: string; includeArchived?: boolean },
  ): Promise<MenuItemDto[]> {
    return withTenantTx(actor.tenantId, async (client) => {
      const res = await client.query(
        `SELECT * FROM menu_items
         WHERE ($1::boolean OR archived_at IS NULL)
           AND ($2::uuid IS NULL OR category_id = $2::uuid)
         ORDER BY sort_order ASC, created_at ASC`,
        [Boolean(options?.includeArchived), options?.categoryId ?? null],
      );
      return res.rows.map(mapItem);
    });
  }

  async createMenuItem(actor: ActorContext, input: CreateMenuItemInput): Promise<MenuItemDto> {
    try {
      return await withTenantTx(actor.tenantId, async (client) => {
        const res = await client.query(
          `INSERT INTO menu_items
             (tenant_id, category_id, name, description, price_paise, tax_rate_bps,
              image_url, is_veg, is_available, sort_order)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
           RETURNING *`,
          [
            actor.tenantId,
            input.categoryId,
            input.name,
            input.description ?? null,
            input.pricePaise,
            input.taxRateBps,
            input.imageUrl ?? null,
            input.isVeg,
            input.isAvailable,
            input.sortOrder,
          ],
        );
        const item = mapItem(res.rows[0]);
        await insertAuditTx(client, {
          tenantId: actor.tenantId,
          actorUserId: actor.userId,
          actorRole: actor.role,
          action: 'MENU_ITEM_CREATED',
          entityType: 'menu_item',
          entityId: item.id,
          metadata: { name: item.name, pricePaise: item.pricePaise, categoryId: item.categoryId },
          requestId: actor.requestId,
        });
        return item;
      });
    } catch (err) {
      if (isPgCode(err, '23503')) {
        throw new AppError(404, 'CATEGORY_NOT_FOUND', 'Target category not found for this restaurant.');
      }
      throw err;
    }
  }

  async updateMenuItem(
    actor: ActorContext,
    itemId: string,
    input: UpdateMenuItemInput,
  ): Promise<MenuItemDto> {
    try {
      return await withTenantTx(actor.tenantId, async (client) => {
        const cur = await client.query(
          `SELECT * FROM menu_items WHERE id = $1 AND archived_at IS NULL FOR UPDATE`,
          [itemId],
        );
        if (cur.rowCount === 0) throw new AppError(404, 'MENU_ITEM_NOT_FOUND', 'Menu item not found.');
        const existing = cur.rows[0];
        const res = await client.query(
          `UPDATE menu_items SET
             category_id = COALESCE($2, category_id),
             name = COALESCE($3, name),
             description = $4,
             price_paise = COALESCE($5, price_paise),
             tax_rate_bps = COALESCE($6, tax_rate_bps),
             image_url = $7,
             is_veg = COALESCE($8, is_veg),
             is_available = COALESCE($9, is_available),
             sort_order = COALESCE($10, sort_order),
             updated_at = now()
           WHERE id = $1
           RETURNING *`,
          [
            itemId,
            input.categoryId ?? null,
            input.name ?? null,
            input.description === undefined ? existing.description : input.description,
            input.pricePaise ?? null,
            input.taxRateBps ?? null,
            input.imageUrl === undefined ? existing.image_url : input.imageUrl,
            input.isVeg ?? null,
            input.isAvailable ?? null,
            input.sortOrder ?? null,
          ],
        );
        const item = mapItem(res.rows[0]);
        await insertAuditTx(client, {
          tenantId: actor.tenantId,
          actorUserId: actor.userId,
          actorRole: actor.role,
          action:
            Number(existing.price_paise) !== item.pricePaise
              ? 'MENU_ITEM_PRICE_CHANGED'
              : 'MENU_ITEM_UPDATED',
          entityType: 'menu_item',
          entityId: item.id,
          metadata: { updatedFields: Object.keys(input) },
          requestId: actor.requestId,
        });
        return item;
      });
    } catch (err) {
      if (isPgCode(err, '23503')) {
        throw new AppError(404, 'CATEGORY_NOT_FOUND', 'Target category not found.');
      }
      throw err;
    }
  }

  async setMenuItemAvailability(
    actor: ActorContext,
    itemId: string,
    isAvailable: boolean,
  ): Promise<MenuItemDto> {
    return withTenantTx(actor.tenantId, async (client) => {
      const res = await client.query(
        `UPDATE menu_items SET is_available = $2, updated_at = now()
         WHERE id = $1 AND archived_at IS NULL RETURNING *`,
        [itemId, isAvailable],
      );
      if (res.rowCount === 0) throw new AppError(404, 'MENU_ITEM_NOT_FOUND', 'Menu item not found.');
      const item = mapItem(res.rows[0]);
      await insertAuditTx(client, {
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'MENU_ITEM_AVAILABILITY_TOGGLED',
        entityType: 'menu_item',
        entityId: item.id,
        metadata: { name: item.name, isAvailable },
        requestId: actor.requestId,
      });
      return item;
    });
  }

  async archiveMenuItem(actor: ActorContext, itemId: string): Promise<MenuItemDto> {
    return withTenantTx(actor.tenantId, async (client) => {
      const res = await client.query(
        `UPDATE menu_items
         SET archived_at = now(), is_active = false, is_available = false, updated_at = now()
         WHERE id = $1 AND archived_at IS NULL RETURNING *`,
        [itemId],
      );
      if (res.rowCount === 0) throw new AppError(404, 'MENU_ITEM_NOT_FOUND', 'Menu item not found.');
      const item = mapItem(res.rows[0]);
      await insertAuditTx(client, {
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'MENU_ITEM_ARCHIVED',
        entityType: 'menu_item',
        entityId: item.id,
        metadata: { name: item.name },
        requestId: actor.requestId,
      });
      return item;
    });
  }

  async reorderMenuItems(actor: ActorContext, orderedIds: string[]): Promise<MenuItemDto[]> {
    return withTenantTx(actor.tenantId, async (client) => {
      for (let i = 0; i < orderedIds.length; i += 1) {
        const res = await client.query(
          `UPDATE menu_items SET sort_order = $2, updated_at = now()
           WHERE id = $1 AND archived_at IS NULL`,
          [orderedIds[i], i],
        );
        if (res.rowCount === 0) {
          throw new AppError(404, 'MENU_ITEM_NOT_FOUND', 'One or more menu items not found.');
        }
      }
      await insertAuditTx(client, {
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'MENU_ITEMS_REORDERED',
        entityType: 'menu_item',
        entityId: null,
        metadata: { count: orderedIds.length },
        requestId: actor.requestId,
      });
      const list = await client.query(
        `SELECT * FROM menu_items WHERE archived_at IS NULL ORDER BY sort_order ASC, created_at ASC`,
      );
      return list.rows.map(mapItem);
    });
  }

  async listTables(actor: ActorContext): Promise<DiningTableDto[]> {
    return withTenantTx(actor.tenantId, async (client) => {
      const res = await client.query(`SELECT * FROM dining_tables ORDER BY table_code ASC`);
      return res.rows.map(mapTable);
    });
  }

  async getTable(actor: ActorContext, tableId: string): Promise<DiningTableDto> {
    return withTenantTx(actor.tenantId, async (client) => {
      const res = await client.query(`SELECT * FROM dining_tables WHERE id = $1`, [tableId]);
      if (res.rowCount === 0) throw new AppError(404, 'TABLE_NOT_FOUND', 'Dining table not found.');
      return mapTable(res.rows[0]);
    });
  }

  async createTable(actor: ActorContext, input: CreateTableInput): Promise<DiningTableDto> {
    try {
      return await withTenantTx(actor.tenantId, async (client) => {
        const code = input.tableCode.toUpperCase();
        const res = await client.query(
          `INSERT INTO dining_tables (tenant_id, table_code, display_name, seating_capacity)
           VALUES ($1, $2, $3, $4)
           RETURNING *`,
          [actor.tenantId, code, input.displayName, input.seatingCapacity],
        );
        const table = mapTable(res.rows[0]);
        await insertAuditTx(client, {
          tenantId: actor.tenantId,
          actorUserId: actor.userId,
          actorRole: actor.role,
          action: 'TABLE_CREATED',
          entityType: 'dining_table',
          entityId: table.id,
          metadata: { tableCode: table.tableCode },
          requestId: actor.requestId,
        });
        return table;
      });
    } catch (err) {
      if (isPgCode(err, '23505')) {
        throw new AppError(409, 'DUPLICATE_TABLE_CODE', `Table code "${input.tableCode}" already exists.`);
      }
      throw err;
    }
  }

  async updateTable(
    actor: ActorContext,
    tableId: string,
    input: UpdateTableInput,
  ): Promise<DiningTableDto> {
    return withTenantTx(actor.tenantId, async (client) => {
      const res = await client.query(
        `UPDATE dining_tables SET
           display_name = COALESCE($2, display_name),
           seating_capacity = COALESCE($3, seating_capacity),
           is_active = COALESCE($4, is_active),
           updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [tableId, input.displayName ?? null, input.seatingCapacity ?? null, input.isActive ?? null],
      );
      if (res.rowCount === 0) throw new AppError(404, 'TABLE_NOT_FOUND', 'Dining table not found.');
      await insertAuditTx(client, {
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'TABLE_UPDATED',
        entityType: 'dining_table',
        entityId: tableId,
        metadata: { updatedFields: Object.keys(input) },
        requestId: actor.requestId,
      });
      return mapTable(res.rows[0]);
    });
  }

  async rotateTableQr(actor: ActorContext, tableId: string): Promise<DiningTableDto> {
    return withTenantTx(actor.tenantId, async (client) => {
      const res = await client.query(
        `UPDATE dining_tables
         SET qr_version = qr_version + 1, qr_revoked_at = NULL, updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [tableId],
      );
      if (res.rowCount === 0) throw new AppError(404, 'TABLE_NOT_FOUND', 'Dining table not found.');
      const table = mapTable(res.rows[0]);
      await insertAuditTx(client, {
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'TABLE_QR_ROTATED',
        entityType: 'dining_table',
        entityId: table.id,
        metadata: { newQrVersion: table.qrVersion },
        requestId: actor.requestId,
      });
      return table;
    });
  }

  async revokeTableQr(actor: ActorContext, tableId: string): Promise<DiningTableDto> {
    return withTenantTx(actor.tenantId, async (client) => {
      const res = await client.query(
        `UPDATE dining_tables SET qr_revoked_at = now(), updated_at = now()
         WHERE id = $1 RETURNING *`,
        [tableId],
      );
      if (res.rowCount === 0) throw new AppError(404, 'TABLE_NOT_FOUND', 'Dining table not found.');
      const table = mapTable(res.rows[0]);
      await insertAuditTx(client, {
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'TABLE_QR_REVOKED',
        entityType: 'dining_table',
        entityId: table.id,
        metadata: { qrVersion: table.qrVersion },
        requestId: actor.requestId,
      });
      return table;
    });
  }

  async getPublicMenuByVerifiedQr(verified: {
    tenantId: string;
    tableId: string;
    qrVersion: number;
  }): Promise<PublicCustomerMenuDto> {
    return withTenantTx(verified.tenantId, async (client) => {
      const tRes = await client.query(`SELECT * FROM tenants WHERE id = $1`, [verified.tenantId]);
      if (tRes.rowCount === 0 || !tRes.rows[0].is_active) {
        throw new AppError(403, 'RESTAURANT_INACTIVE', 'This restaurant is currently unavailable.');
      }
      const tenant = mapTenant(tRes.rows[0]);

      const tblRes = await client.query(`SELECT * FROM dining_tables WHERE id = $1`, [verified.tableId]);
      if (tblRes.rowCount === 0) {
        throw new AppError(404, 'TABLE_NOT_FOUND', 'Invalid table QR code.');
      }
      const table = mapTable(tblRes.rows[0]);
      if (!table.isActive) {
        throw new AppError(403, 'TABLE_INACTIVE', 'This dining table is currently inactive.');
      }
      if (table.qrRevokedAt !== null) {
        throw new AppError(403, 'QR_REVOKED', 'This QR code has been revoked.');
      }
      if (table.qrVersion !== verified.qrVersion) {
        throw new AppError(403, 'QR_VERSION_EXPIRED', 'This QR code has been replaced.');
      }

      const catRes = await client.query(
        `SELECT * FROM menu_categories WHERE archived_at IS NULL AND is_active = true
         ORDER BY sort_order ASC, created_at ASC`,
      );
      const itemRes = await client.query(
        `SELECT * FROM menu_items WHERE archived_at IS NULL AND is_active = true
         ORDER BY sort_order ASC, created_at ASC`,
      );
      const variantRes = await client.query(
        `SELECT id, tenant_id, menu_item_id, option_group, label, price_delta_paise, is_available, sort_order
         FROM menu_item_variants
         ORDER BY sort_order ASC, label ASC`,
      );
      const addonRes = await client.query(
        `SELECT id, tenant_id, menu_item_id, name, price_paise, is_available, sort_order
         FROM menu_item_addons
         ORDER BY sort_order ASC, name ASC`,
      );
      const categories = catRes.rows.map(mapCategory);
      const items = itemRes.rows.map(mapItem);
      const variantsByItem = new Map<
        string,
        Array<{
          id: string;
          optionGroup: string | null;
          label: string;
          priceDeltaMinor: number;
          isAvailable: boolean;
          sortOrder: number;
        }>
      >();
      for (const vr of variantRes.rows) {
        const key = String(vr.menu_item_id);
        const list = variantsByItem.get(key) ?? [];
        list.push({
          id: String(vr.id),
          optionGroup: vr.option_group ? String(vr.option_group) : null,
          label: String(vr.label),
          priceDeltaMinor: Number(vr.price_delta_paise),
          isAvailable: Boolean(vr.is_available),
          sortOrder: Number(vr.sort_order ?? 0),
        });
        variantsByItem.set(key, list);
      }

      const addonsByItem = new Map<
        string,
        Array<{
          id: string;
          name: string;
          priceMinor: number;
          isAvailable: boolean;
          sortOrder: number;
        }>
      >();
      for (const ar of addonRes.rows) {
        const key = String(ar.menu_item_id);
        const list = addonsByItem.get(key) ?? [];
        list.push({
          id: String(ar.id),
          name: String(ar.name),
          priceMinor: Number(ar.price_paise),
          isAvailable: Boolean(ar.is_available),
          sortOrder: Number(ar.sort_order ?? 0),
        });
        addonsByItem.set(key, list);
      }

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
              variants: variantsByItem.get(i.id) ?? [],
              addons: addonsByItem.get(i.id) ?? [],
            })),
        })),
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Step 4B — Tenant-Scoped Menu Item Variants & Add-ons CRUD (FORCE RLS)
  // ---------------------------------------------------------------------------
  private async assertActiveMenuItemTx(client: PoolClient, itemId: string): Promise<MenuItemDto> {
    const res = await client.query(
      `SELECT * FROM menu_items WHERE id = $1 AND archived_at IS NULL FOR UPDATE`,
      [itemId],
    );
    if (res.rowCount === 0) {
      throw new AppError(404, 'MENU_ITEM_NOT_FOUND', 'Menu item not found.');
    }
    return mapItem(res.rows[0]);
  }

  async listItemVariants(actor: ActorContext, itemId: string): Promise<MenuItemVariantDto[]> {
    return withTenantTx(actor.tenantId, async (client) => {
      await this.assertActiveMenuItemTx(client, itemId);
      const res = await client.query(
        `SELECT id, tenant_id, menu_item_id, option_group, label, price_delta_paise, is_available, sort_order
         FROM menu_item_variants
         WHERE menu_item_id = $1
         ORDER BY sort_order ASC, label ASC`,
        [itemId],
      );
      return res.rows.map((r) => ({
        id: String(r.id),
        tenantId: String(r.tenant_id),
        menuItemId: String(r.menu_item_id),
        optionGroup: r.option_group ? String(r.option_group) : null,
        label: String(r.label),
        priceDeltaMinor: Number(r.price_delta_paise),
        isAvailable: Boolean(r.is_available),
        sortOrder: Number(r.sort_order ?? 0),
      }));
    });
  }

  async createItemVariant(
    actor: ActorContext,
    itemId: string,
    input: CreateVariantInput,
  ): Promise<MenuItemVariantDto> {
    return withTenantTx(actor.tenantId, async (client) => {
      const item = await this.assertActiveMenuItemTx(client, itemId);
      if (item.pricePaise + input.priceDeltaMinor < 0) {
        throw new AppError(
          400,
          'INVALID_VARIANT_PRICE',
          'Variant price adjustment cannot reduce the item price below zero.',
        );
      }
      const res = await client.query(
        `INSERT INTO menu_item_variants (tenant_id, menu_item_id, option_group, label, price_delta_paise, is_available, sort_order)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id, tenant_id, menu_item_id, option_group, label, price_delta_paise, is_available, sort_order`,
        [
          actor.tenantId,
          item.id,
          input.optionGroup?.trim() || null,
          input.label.trim(),
          input.priceDeltaMinor,
          input.isAvailable,
          input.sortOrder,
        ],
      );
      const r = res.rows[0];
      const variant: MenuItemVariantDto = {
        id: String(r.id),
        tenantId: String(r.tenant_id),
        menuItemId: String(r.menu_item_id),
        optionGroup: r.option_group ? String(r.option_group) : null,
        label: String(r.label),
        priceDeltaMinor: Number(r.price_delta_paise),
        isAvailable: Boolean(r.is_available),
        sortOrder: Number(r.sort_order ?? 0),
      };
      await insertAuditTx(client, {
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
      return variant;
    });
  }

  async updateItemVariant(
    actor: ActorContext,
    itemId: string,
    variantId: string,
    input: UpdateVariantInput,
  ): Promise<MenuItemVariantDto> {
    return withTenantTx(actor.tenantId, async (client) => {
      const item = await this.assertActiveMenuItemTx(client, itemId);
      const cur = await client.query(
        `SELECT * FROM menu_item_variants WHERE id = $1 AND menu_item_id = $2 FOR UPDATE`,
        [variantId, item.id],
      );
      if (cur.rowCount === 0) {
        throw new AppError(404, 'VARIANT_NOT_FOUND', 'Menu item variant not found.');
      }
      const existing = cur.rows[0];
      const nextDelta =
        input.priceDeltaMinor !== undefined ? input.priceDeltaMinor : Number(existing.price_delta_paise);
      if (item.pricePaise + nextDelta < 0) {
        throw new AppError(
          400,
          'INVALID_VARIANT_PRICE',
          'Variant price adjustment cannot reduce the item price below zero.',
        );
      }
      const nextGroup =
        input.optionGroup === undefined
          ? existing.option_group
          : input.optionGroup?.trim() || null;
      const res = await client.query(
        `UPDATE menu_item_variants SET
           option_group = $3,
           label = $4,
           price_delta_paise = $5,
           is_available = $6,
           sort_order = $7
         WHERE id = $1 AND menu_item_id = $2
         RETURNING id, tenant_id, menu_item_id, option_group, label, price_delta_paise, is_available, sort_order`,
        [
          variantId,
          item.id,
          nextGroup,
          input.label !== undefined ? input.label.trim() : String(existing.label),
          nextDelta,
          input.isAvailable !== undefined ? input.isAvailable : Boolean(existing.is_available),
          input.sortOrder !== undefined ? input.sortOrder : Number(existing.sort_order ?? 0),
        ],
      );
      const r = res.rows[0];
      await insertAuditTx(client, {
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'MENU_VARIANT_UPDATED',
        entityType: 'menu_item_variant',
        entityId: variantId,
        metadata: { menuItemId: item.id, updatedFields: Object.keys(input) },
        requestId: actor.requestId,
      });
      return {
        id: String(r.id),
        tenantId: String(r.tenant_id),
        menuItemId: String(r.menu_item_id),
        optionGroup: r.option_group ? String(r.option_group) : null,
        label: String(r.label),
        priceDeltaMinor: Number(r.price_delta_paise),
        isAvailable: Boolean(r.is_available),
        sortOrder: Number(r.sort_order ?? 0),
      };
    });
  }

  async deleteItemVariant(
    actor: ActorContext,
    itemId: string,
    variantId: string,
  ): Promise<{ deleted: true }> {
    return withTenantTx(actor.tenantId, async (client) => {
      const item = await this.assertActiveMenuItemTx(client, itemId);
      const res = await client.query(
        `DELETE FROM menu_item_variants WHERE id = $1 AND menu_item_id = $2 RETURNING label`,
        [variantId, item.id],
      );
      if (res.rowCount === 0) {
        throw new AppError(404, 'VARIANT_NOT_FOUND', 'Menu item variant not found.');
      }
      await insertAuditTx(client, {
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'MENU_VARIANT_DELETED',
        entityType: 'menu_item_variant',
        entityId: variantId,
        metadata: { menuItemId: item.id, label: String(res.rows[0].label) },
        requestId: actor.requestId,
      });
      return { deleted: true };
    });
  }

  async listItemAddons(actor: ActorContext, itemId: string): Promise<MenuItemAddonDto[]> {
    return withTenantTx(actor.tenantId, async (client) => {
      await this.assertActiveMenuItemTx(client, itemId);
      const res = await client.query(
        `SELECT id, tenant_id, menu_item_id, name, price_paise, is_available, sort_order, created_at, updated_at
         FROM menu_item_addons
         WHERE menu_item_id = $1
         ORDER BY sort_order ASC, name ASC`,
        [itemId],
      );
      return res.rows.map((r) => ({
        id: String(r.id),
        tenantId: String(r.tenant_id),
        menuItemId: String(r.menu_item_id),
        name: String(r.name),
        priceMinor: Number(r.price_paise),
        isAvailable: Boolean(r.is_available),
        sortOrder: Number(r.sort_order ?? 0),
        createdAt: new Date(r.created_at as string).toISOString(),
        updatedAt: new Date(r.updated_at as string).toISOString(),
      }));
    });
  }

  async createItemAddon(
    actor: ActorContext,
    itemId: string,
    input: CreateAddonInput,
  ): Promise<MenuItemAddonDto> {
    return withTenantTx(actor.tenantId, async (client) => {
      const item = await this.assertActiveMenuItemTx(client, itemId);
      const res = await client.query(
        `INSERT INTO menu_item_addons (tenant_id, menu_item_id, name, price_paise, is_available, sort_order)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, tenant_id, menu_item_id, name, price_paise, is_available, sort_order, created_at, updated_at`,
        [actor.tenantId, item.id, input.name.trim(), input.priceMinor, input.isAvailable, input.sortOrder],
      );
      const r = res.rows[0];
      const addon: MenuItemAddonDto = {
        id: String(r.id),
        tenantId: String(r.tenant_id),
        menuItemId: String(r.menu_item_id),
        name: String(r.name),
        priceMinor: Number(r.price_paise),
        isAvailable: Boolean(r.is_available),
        sortOrder: Number(r.sort_order ?? 0),
        createdAt: new Date(r.created_at as string).toISOString(),
        updatedAt: new Date(r.updated_at as string).toISOString(),
      };
      await insertAuditTx(client, {
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'MENU_ADDON_CREATED',
        entityType: 'menu_item_addon',
        entityId: addon.id,
        metadata: { menuItemId: item.id, name: addon.name, priceMinor: addon.priceMinor },
        requestId: actor.requestId,
      });
      return addon;
    });
  }

  async updateItemAddon(
    actor: ActorContext,
    itemId: string,
    addonId: string,
    input: UpdateAddonInput,
  ): Promise<MenuItemAddonDto> {
    return withTenantTx(actor.tenantId, async (client) => {
      const item = await this.assertActiveMenuItemTx(client, itemId);
      const cur = await client.query(
        `SELECT * FROM menu_item_addons WHERE id = $1 AND menu_item_id = $2 FOR UPDATE`,
        [addonId, item.id],
      );
      if (cur.rowCount === 0) {
        throw new AppError(404, 'ADDON_NOT_FOUND', 'Menu item add-on not found.');
      }
      const existing = cur.rows[0];
      const res = await client.query(
        `UPDATE menu_item_addons SET
           name = $3,
           price_paise = $4,
           is_available = $5,
           sort_order = $6,
           updated_at = now()
         WHERE id = $1 AND menu_item_id = $2
         RETURNING id, tenant_id, menu_item_id, name, price_paise, is_available, sort_order, created_at, updated_at`,
        [
          addonId,
          item.id,
          input.name !== undefined ? input.name.trim() : String(existing.name),
          input.priceMinor !== undefined ? input.priceMinor : Number(existing.price_paise),
          input.isAvailable !== undefined ? input.isAvailable : Boolean(existing.is_available),
          input.sortOrder !== undefined ? input.sortOrder : Number(existing.sort_order ?? 0),
        ],
      );
      const r = res.rows[0];
      await insertAuditTx(client, {
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'MENU_ADDON_UPDATED',
        entityType: 'menu_item_addon',
        entityId: addonId,
        metadata: { menuItemId: item.id, updatedFields: Object.keys(input) },
        requestId: actor.requestId,
      });
      return {
        id: String(r.id),
        tenantId: String(r.tenant_id),
        menuItemId: String(r.menu_item_id),
        name: String(r.name),
        priceMinor: Number(r.price_paise),
        isAvailable: Boolean(r.is_available),
        sortOrder: Number(r.sort_order ?? 0),
        createdAt: new Date(r.created_at as string).toISOString(),
        updatedAt: new Date(r.updated_at as string).toISOString(),
      };
    });
  }

  async deleteItemAddon(
    actor: ActorContext,
    itemId: string,
    addonId: string,
  ): Promise<{ deleted: true }> {
    return withTenantTx(actor.tenantId, async (client) => {
      const item = await this.assertActiveMenuItemTx(client, itemId);
      const res = await client.query(
        `DELETE FROM menu_item_addons WHERE id = $1 AND menu_item_id = $2 RETURNING name`,
        [addonId, item.id],
      );
      if (res.rowCount === 0) {
        throw new AppError(404, 'ADDON_NOT_FOUND', 'Menu item add-on not found.');
      }
      await insertAuditTx(client, {
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'MENU_ADDON_DELETED',
        entityType: 'menu_item_addon',
        entityId: addonId,
        metadata: { menuItemId: item.id, name: String(res.rows[0].name) },
        requestId: actor.requestId,
      });
      return { deleted: true };
    });
  }

  private async loadVerifiedTableAndTenantTx(
    client: PoolClient,
    verified: VerifiedQrContext,
  ): Promise<{ tenant: RestaurantProfileDto; table: DiningTableDto }> {
    const tRes = await client.query(`SELECT * FROM tenants WHERE id = $1`, [verified.tenantId]);
    if (tRes.rowCount === 0 || !tRes.rows[0].is_active) {
      throw new AppError(403, 'RESTAURANT_INACTIVE', 'This restaurant is currently unavailable.');
    }
    const tenant = mapTenant(tRes.rows[0]);

    const tblRes = await client.query(`SELECT * FROM dining_tables WHERE id = $1`, [verified.tableId]);
    if (tblRes.rowCount === 0) {
      throw new AppError(404, 'TABLE_NOT_FOUND', 'Invalid table QR code.');
    }
    const table = mapTable(tblRes.rows[0]);
    if (!table.isActive) {
      throw new AppError(403, 'TABLE_INACTIVE', 'This dining table is currently inactive.');
    }
    if (table.qrRevokedAt !== null) {
      throw new AppError(403, 'QR_REVOKED', 'This QR code has been revoked.');
    }
    if (table.qrVersion !== verified.qrVersion) {
      throw new AppError(403, 'QR_VERSION_EXPIRED', 'This QR code has been replaced.');
    }
    return { tenant, table };
  }

  private async loadOrderDetailTx(
    client: PoolClient,
    orderId: string,
    requiredTableId?: string,
  ): Promise<OrderDetailDto | null> {
    const res = await client.query(
      `SELECT o.*, dt.table_code, dt.display_name AS table_display_name,
              t.tax_name, t.tax_inclusive, t.time_zone,
              p.status AS payment_status
       FROM orders o
       JOIN dining_tables dt ON dt.tenant_id = o.tenant_id AND dt.id = o.table_id
       JOIN tenants t ON t.id = o.tenant_id
       LEFT JOIN payments p ON p.tenant_id = o.tenant_id AND p.order_id = o.id
       WHERE o.id = $1
       ORDER BY p.created_at DESC NULLS LAST
       LIMIT 1`,
      [orderId],
    );
    if (res.rowCount === 0) return null;
    const row = res.rows[0];
    if (requiredTableId && String(row.table_id) !== requiredTableId) {
      return null;
    }

    const itemsRes = await client.query(
      `SELECT id, menu_item_id, item_name_snapshot, variant_label_snapshot,
              addons_snapshot,
              unit_price_paise_snapshot, tax_rate_bps_snapshot, quantity,
              line_subtotal_paise, line_tax_paise, line_total_paise, notes
       FROM order_items
       WHERE order_id = $1
       ORDER BY id ASC`,
      [orderId],
    );

    const historyRes = await client.query(
      `SELECT id, order_id, from_status, to_status, actor_membership_id, actor_type, reason, created_at
       FROM order_status_history
       WHERE order_id = $1
       ORDER BY created_at ASC, id ASC`,
      [orderId],
    );

    const paymentStatus: OrderPaymentState = row.payment_status
      ? (String(row.payment_status) as OrderPaymentState)
      : 'NOT_INITIATED';

    const items = itemsRes.rows.map((it) => {
      const rawAddons: unknown[] = Array.isArray(it.addons_snapshot) ? it.addons_snapshot : [];
      const addons: OrderAddonSnapshotDto[] = rawAddons
        .filter((a: unknown): a is Record<string, unknown> => typeof a === 'object' && a !== null)
        .map((a: Record<string, unknown>) => ({
          addonId: String(a.addonId ?? ''),
          name: String(a.name ?? ''),
          priceMinor: Number(a.priceMinor ?? 0),
        }));
      return {
        id: String(it.id),
        menuItemId: String(it.menu_item_id),
        itemName: String(it.item_name_snapshot),
        variantLabel: it.variant_label_snapshot ? String(it.variant_label_snapshot) : null,
        addons,
        unitPriceMinor: Number(it.unit_price_paise_snapshot),
        taxRateBps: Number(it.tax_rate_bps_snapshot),
        quantity: Number(it.quantity),
        lineNetMinor: Number(it.line_subtotal_paise),
        lineTaxMinor: Number(it.line_tax_paise),
        lineTotalMinor: Number(it.line_total_paise),
        notes: it.notes ? String(it.notes) : null,
      };
    });

    return {
      id: String(row.id),
      tenantId: String(row.tenant_id),
      tableId: String(row.table_id),
      tableCode: String(row.table_code),
      tableDisplayName: String(row.table_display_name),
      orderNumber: String(row.order_number),
      status: String(row.status) as OrderStatus,
      itemCount: items.reduce((sum, it) => sum + it.quantity, 0),
      subtotalPaise: Number(row.subtotal_paise),
      cgstPaise: Number(row.cgst_paise),
      sgstPaise: Number(row.sgst_paise),
      totalPaise: Number(row.total_paise),
      currency: String(row.currency_code).trim().toUpperCase(),
      taxName: row.tax_name ? String(row.tax_name) : null,
      taxInclusive: Boolean(row.tax_inclusive ?? false),
      timeZone: row.time_zone ? String(row.time_zone) : null,
      customerName: row.customer_name ? String(row.customer_name) : null,
      customerPhone: row.customer_phone ? String(row.customer_phone) : null,
      idempotencyKey: String(row.idempotency_key),
      paymentStatus,
      createdAt: new Date(row.created_at as string).toISOString(),
      updatedAt: new Date(row.updated_at as string).toISOString(),
      items,
      statusHistory: historyRes.rows.map((h) => ({
        id: String(h.id),
        orderId: String(h.order_id),
        fromStatus: h.from_status ? (String(h.from_status) as OrderStatus) : null,
        toStatus: String(h.to_status) as OrderStatus,
        actorMembershipId: h.actor_membership_id ? String(h.actor_membership_id) : null,
        actorType: String(h.actor_type) as 'CUSTOMER' | 'STAFF' | 'SYSTEM_WEBHOOK',
        reason: h.reason ? String(h.reason) : null,
        createdAt: new Date(h.created_at as string).toISOString(),
      })),
    };
  }

  private async loadCatalogMapsForQuoteTx(
    client: PoolClient,
    items: readonly CartLineInput[],
  ): Promise<{
    menuItemMap: Map<string, MenuItemDto>;
    variantMap: Map<string, ResolvedVariantRow>;
    addonMap: Map<string, ResolvedAddonRow>;
  }> {
    const itemIds = [...new Set(items.map((i) => i.menuItemId))];
    const itemRes = await client.query(
      `SELECT * FROM menu_items WHERE id = ANY($1::uuid[])`,
      [itemIds],
    );
    const menuItemMap = new Map<string, MenuItemDto>();
    for (const r of itemRes.rows) {
      const mapped = mapItem(r);
      menuItemMap.set(mapped.id, mapped);
    }

    const variantIds = [...new Set(items.map((i) => i.variantId).filter((v): v is string => Boolean(v)))];
    const variantMap = new Map<string, ResolvedVariantRow>();
    if (variantIds.length > 0) {
      const vRes = await client.query(
        `SELECT id, tenant_id, menu_item_id, option_group, label, price_delta_paise, is_available, sort_order
         FROM menu_item_variants
         WHERE id = ANY($1::uuid[])`,
        [variantIds],
      );
      for (const vr of vRes.rows) {
        const mapped: ResolvedVariantRow = {
          id: String(vr.id),
          tenantId: String(vr.tenant_id),
          menuItemId: String(vr.menu_item_id),
          optionGroup: vr.option_group ? String(vr.option_group) : null,
          label: String(vr.label),
          priceDeltaMinor: Number(vr.price_delta_paise),
          isAvailable: Boolean(vr.is_available),
          sortOrder: Number(vr.sort_order ?? 0),
        };
        variantMap.set(mapped.id, mapped);
      }
    }

    const addonIds = [...new Set(items.flatMap((i) => i.addonIds ?? []))];
    const addonMap = new Map<string, ResolvedAddonRow>();
    if (addonIds.length > 0) {
      const aRes = await client.query(
        `SELECT id, tenant_id, menu_item_id, name, price_paise, is_available, sort_order, created_at, updated_at
         FROM menu_item_addons
         WHERE id = ANY($1::uuid[])`,
        [addonIds],
      );
      for (const ar of aRes.rows) {
        const mapped: ResolvedAddonRow = {
          id: String(ar.id),
          tenantId: String(ar.tenant_id),
          menuItemId: String(ar.menu_item_id),
          name: String(ar.name),
          priceMinor: Number(ar.price_paise),
          isAvailable: Boolean(ar.is_available),
          sortOrder: Number(ar.sort_order ?? 0),
          createdAt: new Date(ar.created_at as string).toISOString(),
          updatedAt: new Date(ar.updated_at as string).toISOString(),
        };
        addonMap.set(mapped.id, mapped);
      }
    }

    return { menuItemMap, variantMap, addonMap };
  }

  async quotePublicQrOrder(
    verified: VerifiedQrContext,
    items: readonly CartLineInput[],
  ): Promise<CustomerCartQuoteDto> {
    return withTenantTx(verified.tenantId, async (client) => {
      const { tenant, table } = await this.loadVerifiedTableAndTenantTx(client, verified);
      const { menuItemMap, variantMap, addonMap } = await this.loadCatalogMapsForQuoteTx(client, items);
      const { quote } = buildAuthoritativeOrderQuote({
        tenant,
        table,
        items,
        menuItemMap,
        variantMap,
        addonMap,
        nowIso: new Date().toISOString(),
      });
      return quote;
    });
  }

  async createPublicQrOrder(
    verified: VerifiedQrContext,
    input: CreatePublicQrOrderInput,
  ): Promise<PublicOrderCreatedDto> {
    return withTenantTx(verified.tenantId, async (client) => {
      const { tenant, table } = await this.loadVerifiedTableAndTenantTx(client, verified);

      // Idempotency check strictly inside tenant transaction
      const existingRes = await client.query(
        `SELECT id, table_id FROM orders WHERE idempotency_key = $1 LIMIT 1`,
        [input.idempotencyKey],
      );
      if (existingRes.rowCount && existingRes.rowCount > 0) {
        if (String(existingRes.rows[0].table_id) !== table.id) {
          throw new AppError(
            409,
            'IDEMPOTENCY_KEY_CONFLICT',
            'This order reference has already been used for another table.',
          );
        }
        const existingOrder = await this.loadOrderDetailTx(
          client,
          String(existingRes.rows[0].id),
          table.id,
        );
        if (existingOrder) {
          return {
            order: existingOrder,
            idempotentReplay: true,
            paymentRequired: true,
            paymentMode: 'prepaid_only',
            paymentProviderStatus: 'PHASE_5_NOT_CONFIGURED',
          };
        }
      }

      const { menuItemMap, variantMap, addonMap } = await this.loadCatalogMapsForQuoteTx(
        client,
        input.items,
      );
      const nowIso = new Date().toISOString();
      const { quote } = buildAuthoritativeOrderQuote({
        tenant,
        table,
        items: input.items,
        menuItemMap,
        variantMap,
        addonMap,
        nowIso,
      });

      const countRes = await client.query(`SELECT COUNT(*)::int AS cnt FROM orders`);
      const nextNum = Number(countRes.rows[0]?.cnt ?? 0) + 1;
      const suffix = crypto.randomBytes(2).toString('hex').toUpperCase();
      const orderNumber = `ORD-${String(nextNum).padStart(4, '0')}-${suffix}`;

      const orderRes = await client.query(
        `INSERT INTO orders (
           tenant_id, table_id, order_number, status, idempotency_key,
           customer_name, customer_phone,
           subtotal_paise, cgst_paise, sgst_paise, total_paise, currency_code
         ) VALUES ($1, $2, $3, 'PAYMENT_PENDING', $4, $5, $6, $7, $8, $9, $10, $11)
         RETURNING id`,
        [
          tenant.id,
          table.id,
          orderNumber,
          input.idempotencyKey,
          input.customerName?.trim() || null,
          input.customerPhone?.trim() || null,
          quote.netSubtotalMinor,
          quote.primaryTaxMinor,
          quote.secondaryTaxMinor,
          quote.totalMinor,
          quote.currencyCode,
        ],
      );
      const orderId = String(orderRes.rows[0].id);

      for (const line of quote.lines) {
        await client.query(
          `INSERT INTO order_items (
             tenant_id, order_id, menu_item_id, item_name_snapshot, variant_label_snapshot,
             addons_snapshot,
             unit_price_paise_snapshot, tax_rate_bps_snapshot, quantity,
             line_subtotal_paise, line_tax_paise, line_total_paise, notes
           ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, $12, $13)`,
          [
            tenant.id,
            orderId,
            line.menuItemId,
            line.itemName,
            line.variantLabel,
            JSON.stringify(line.addons),
            line.unitPriceMinor,
            line.taxRateBps,
            line.quantity,
            line.lineNetMinor,
            line.lineTaxMinor,
            line.lineTotalMinor,
            line.notes,
          ],
        );
      }

      await client.query(
        `INSERT INTO order_status_history (
           tenant_id, order_id, from_status, to_status, actor_type, reason
         ) VALUES ($1, $2, NULL, 'PAYMENT_PENDING', 'CUSTOMER', 'Prepaid order created via signed QR')`,
        [tenant.id, orderId],
      );

      await insertAuditTx(client, {
        tenantId: tenant.id,
        actorUserId: null,
        actorRole: 'CUSTOMER',
        action: 'ORDER_CREATED_PREPAID_PENDING',
        entityType: 'order',
        entityId: orderId,
        metadata: {
          orderNumber,
          tableId: table.id,
          tableCode: table.tableCode,
          currencyCode: quote.currencyCode,
          totalMinor: quote.totalMinor,
          itemCount: quote.lines.length,
        },
        requestId: input.requestId,
      });

      const created = await this.loadOrderDetailTx(client, orderId, table.id);
      if (!created) {
        throw new AppError(500, 'ORDER_READ_FAILED', 'Unable to load created order.');
      }

      return {
        order: created,
        idempotentReplay: false,
        paymentRequired: true,
        paymentMode: 'prepaid_only',
        paymentProviderStatus: 'PHASE_5_NOT_CONFIGURED',
      };
    });
  }

  async getPublicQrOrderStatus(
    verified: VerifiedQrContext,
    orderId: string,
  ): Promise<OrderDetailDto> {
    return withTenantTx(verified.tenantId, async (client) => {
      const { table } = await this.loadVerifiedTableAndTenantTx(client, verified);
      const order = await this.loadOrderDetailTx(client, orderId, table.id);
      if (!order) {
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found for this table.');
      }
      return order;
    });
  }

  async listOrders(actor: ActorContext, options?: OrderListOptions): Promise<OrderSummaryDto[]> {
    return withTenantTx(actor.tenantId, async (client) => {
      const limit = Math.min(Math.max(options?.limit ?? 50, 1), 100);
      const conditions: string[] = [];
      const params: unknown[] = [];

      if (options?.status) {
        params.push(options.status);
        conditions.push(`o.status = $${params.length}`);
      }
      if (options?.tableId) {
        params.push(options.tableId);
        conditions.push(`o.table_id = $${params.length}::uuid`);
      }
      if (options?.search?.trim()) {
        params.push(`%${options.search.trim()}%`);
        conditions.push(`o.order_number ILIKE $${params.length}`);
      }
      if (options?.fromDate) {
        params.push(new Date(options.fromDate).toISOString());
        conditions.push(`o.created_at >= $${params.length}::timestamptz`);
      }
      if (options?.toDate) {
        params.push(new Date(options.toDate).toISOString());
        conditions.push(`o.created_at <= $${params.length}::timestamptz`);
      }

      params.push(limit);
      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const res = await client.query(
        `SELECT o.*,
                dt.table_code,
                dt.display_name AS table_display_name,
                COALESCE(
                  (SELECT p.status FROM payments p
                   WHERE p.tenant_id = o.tenant_id AND p.order_id = o.id
                   ORDER BY p.created_at DESC LIMIT 1),
                  'NOT_INITIATED'
                ) AS payment_status,
                COALESCE(
                  (SELECT SUM(oi.quantity)::int FROM order_items oi
                   WHERE oi.tenant_id = o.tenant_id AND oi.order_id = o.id),
                  0
                ) AS item_count
         FROM orders o
         JOIN dining_tables dt ON dt.tenant_id = o.tenant_id AND dt.id = o.table_id
         ${whereClause}
         ORDER BY o.created_at DESC
         LIMIT $${params.length}`,
        params,
      );

      return res.rows.map((r) => ({
        id: String(r.id),
        tenantId: String(r.tenant_id),
        tableId: String(r.table_id),
        tableCode: String(r.table_code),
        tableDisplayName: String(r.table_display_name),
        orderNumber: String(r.order_number),
        status: String(r.status) as OrderStatus,
        paymentStatus: String(r.payment_status) as OrderPaymentState,
        itemCount: Number(r.item_count ?? 0),
        subtotalPaise: Number(r.subtotal_paise),
        cgstPaise: Number(r.cgst_paise),
        sgstPaise: Number(r.sgst_paise),
        totalPaise: Number(r.total_paise),
        currency: String(r.currency_code).trim().toUpperCase(),
        createdAt: new Date(r.created_at as string).toISOString(),
      }));
    });
  }

  async getOrderById(actor: ActorContext, orderId: string): Promise<OrderDetailDto> {
    return withTenantTx(actor.tenantId, async (client) => {
      const order = await this.loadOrderDetailTx(client, orderId);
      if (!order) {
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found.');
      }
      return order;
    });
  }

  async transitionOrderStatus(
    actor: ActorContext,
    orderId: string,
    input: TransitionOrderStatusInput,
  ): Promise<OrderDetailDto> {
    return withTenantTx(actor.tenantId, async (client) => {
      const cur = await client.query(
        `SELECT id, order_number, status FROM orders WHERE id = $1 FOR UPDATE`,
        [orderId],
      );
      if (cur.rowCount === 0) {
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found.');
      }
      const fromStatus = String(cur.rows[0].status) as OrderStatus;
      const orderNumber = String(cur.rows[0].order_number);

      if (isServerOnlyPaymentTargetStatus(input.nextStatus)) {
        throw new AppError(
          403,
          'PAYMENT_STATUS_SERVER_ONLY',
          'Payment statuses can only be changed by verified server-side payment confirmation (Phase 5).',
        );
      }

      if (!canTransitionOrderStatus(fromStatus, input.nextStatus)) {
        throw new AppError(
          409,
          'INVALID_ORDER_TRANSITION',
          `Cannot transition order from ${fromStatus} to ${input.nextStatus}.`,
        );
      }

      if (!canRolePerformOrderTransition(actor.role, fromStatus, input.nextStatus)) {
        throw new AppError(
          403,
          'INSUFFICIENT_PERMISSION',
          `Role ${actor.role} is not permitted to transition orders from ${fromStatus} to ${input.nextStatus}.`,
        );
      }

      const reason = input.reason?.trim() || null;

      await client.query(
        `UPDATE orders SET status = $2, updated_at = now() WHERE tenant_id = $3 AND id = $1`,
        [orderId, input.nextStatus, actor.tenantId],
      );

      await client.query(
        `INSERT INTO order_status_history (
           tenant_id, order_id, from_status, to_status, actor_membership_id, actor_type, reason
         ) VALUES ($1, $2, $3, $4, $5, 'STAFF', $6)`,
        [actor.tenantId, orderId, fromStatus, input.nextStatus, actor.membershipId, reason],
      );

      if (isKdsEligibleOrderStatus(input.nextStatus)) {
        await this.ensureKitchenTicketTx(client, actor.tenantId, orderId, orderNumber, input.nextStatus);
        await client.query(
          `UPDATE kitchen_tickets
           SET status = $2,
               accepted_at = CASE WHEN $3 = 'ACCEPTED' AND accepted_at IS NULL THEN now() ELSE accepted_at END,
               accepted_by_membership_id = CASE WHEN $3 = 'ACCEPTED' AND accepted_by_membership_id IS NULL THEN $4::uuid ELSE accepted_by_membership_id END,
               preparing_started_at = CASE WHEN $3 = 'PREPARING' AND preparing_started_at IS NULL THEN now() ELSE preparing_started_at END,
               ready_at = CASE WHEN $3 = 'READY' AND ready_at IS NULL THEN now() ELSE ready_at END,
               version = version + 1,
               updated_at = now()
           WHERE tenant_id = $5 AND order_id = $1`,
          [
            orderId,
            mapOrderStatusToTicketDbStatus(input.nextStatus),
            input.nextStatus,
            actor.membershipId,
            actor.tenantId,
          ],
        );
      } else {
        await client.query(
          `UPDATE kitchen_tickets
           SET status = 'BUMPED', version = version + 1, updated_at = now()
           WHERE tenant_id = $2 AND order_id = $1`,
          [orderId, actor.tenantId],
        );
      }

      await insertAuditTx(client, {
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'ORDER_STATUS_CHANGED',
        entityType: 'order',
        entityId: orderId,
        metadata: {
          orderNumber,
          fromStatus,
          toStatus: input.nextStatus,
          reason,
        },
        requestId: actor.requestId,
      });

      const updated = await this.loadOrderDetailTx(client, orderId);
      if (!updated) {
        throw new AppError(500, 'ORDER_READ_FAILED', 'Unable to reload updated order.');
      }
      return updated;
    });
  }

  private mapPaymentRow(row: Record<string, unknown>, orderNumber: string): PaymentRecordDto {
    return {
      id: String(row.id),
      tenantId: String(row.tenant_id),
      orderId: String(row.order_id),
      orderNumber: row.order_number ? String(row.order_number) : orderNumber,
      provider: String(row.provider),
      providerOrderId: String(row.cf_order_id),
      providerPaymentId: row.cf_payment_id ? String(row.cf_payment_id) : null,
      amountMinor: Number(row.amount_paise),
      currencyCode: String(row.currency_code).trim().toUpperCase(),
      status: String(row.status) as Exclude<OrderPaymentState, 'NOT_INITIATED'>,
      paymentMethodSummary: row.payment_method_summary ? String(row.payment_method_summary) : null,
      failureReason: row.failure_reason ? String(row.failure_reason) : null,
      attemptNumber: Number(row.attempt_number ?? 1),
      expiresAt: row.expires_at ? new Date(row.expires_at as string).toISOString() : null,
      s2sVerifiedAt: row.s2s_verified_at
        ? new Date(row.s2s_verified_at as string).toISOString()
        : null,
      lastVerifiedAt: row.last_verified_at
        ? new Date(row.last_verified_at as string).toISOString()
        : null,
      createdAt: new Date(row.created_at as string).toISOString(),
      updatedAt: new Date(row.updated_at as string).toISOString(),
    };
  }

  async preparePaymentAttempt(scope: PaymentOrderScope): Promise<{
    order: OrderDetailDto;
    reusablePayment: { payment: PaymentRecordDto; paymentSessionId: string } | null;
    nextAttemptNumber: number;
  }> {
    return withTenantTx(scope.tenantId, async (client) => {
      const order = await this.loadOrderDetailTx(client, scope.orderId, scope.tableId);
      if (!order) {
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found.');
      }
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

      const attemptsRes = await client.query(
        `SELECT * FROM payments
         WHERE order_id = $1
         ORDER BY attempt_number DESC, created_at DESC
         FOR UPDATE`,
        [scope.orderId],
      );

      const nowMs = Date.now();
      for (const row of attemptsRes.rows) {
        const expMs = row.expires_at ? Date.parse(String(row.expires_at)) : null;
        if (
          String(row.status) === 'PENDING' &&
          typeof row.payment_session_id === 'string' &&
          row.payment_session_id.length > 0 &&
          (expMs === null || expMs > nowMs + 30_000)
        ) {
          return {
            order,
            reusablePayment: {
              payment: this.mapPaymentRow(row, order.orderNumber),
              paymentSessionId: String(row.payment_session_id),
            },
            nextAttemptNumber: Number(row.attempt_number ?? 1),
          };
        }
      }

      await client.query(
        `UPDATE payments
         SET status = 'EXPIRED',
             failure_reason = COALESCE(failure_reason, 'Session expired before confirmation'),
             updated_at = now()
         WHERE order_id = $1 AND status = 'PENDING'`,
        [scope.orderId],
      );

      const maxAttempt = attemptsRes.rows.reduce(
        (max, r) => Math.max(max, Number(r.attempt_number ?? 1)),
        0,
      );
      return {
        order,
        reusablePayment: null,
        nextAttemptNumber: maxAttempt + 1,
      };
    });
  }

  async recordCreatedPaymentSession(input: UpsertPaymentSessionInput): Promise<PaymentRecordDto> {
    return withTenantTx(input.scope.tenantId, async (client) => {
      const order = await this.loadOrderDetailTx(client, input.scope.orderId, input.scope.tableId);
      if (!order) {
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found.');
      }
      if (order.status !== 'PAYMENT_PENDING') {
        throw new AppError(
          409,
          'ORDER_NOT_PAYABLE',
          `Cannot record payment session while order is ${order.status}.`,
        );
      }

      const provider = input.provider.trim().toUpperCase();
      const insertRes = await client
        .query(
          `INSERT INTO payments (
             tenant_id, order_id, provider, cf_order_id, payment_session_id,
             amount_paise, currency_code, status, attempt_number, expires_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'PENDING', $8, $9::timestamptz)
           RETURNING *`,
          [
            order.tenantId,
            order.id,
            provider,
            input.providerOrderId,
            input.paymentSessionId,
            order.totalPaise,
            order.currency.toUpperCase(),
            input.attemptNumber,
            input.expiresAt,
          ],
        )
        .catch((err) => {
          if (isPgCode(err, '23505')) {
            throw new AppError(409, 'DUPLICATE_PROVIDER_ORDER_ID', 'Duplicate payment reference detected.');
          }
          throw err;
        });

      const mapped = this.mapPaymentRow(insertRes.rows[0], order.orderNumber);
      await insertAuditTx(client, {
        tenantId: order.tenantId,
        actorUserId: null,
        actorRole: 'CUSTOMER',
        action: 'PAYMENT_SESSION_CREATED',
        entityType: 'payment',
        entityId: mapped.id,
        metadata: sanitizePaymentAuditMetadata({
          orderId: order.id,
          orderNumber: order.orderNumber,
          provider: mapped.provider,
          providerOrderId: mapped.providerOrderId,
          amountMinor: mapped.amountMinor,
          currencyCode: mapped.currencyCode,
          attemptNumber: mapped.attemptNumber,
        }),
        requestId: input.requestId,
      });
      return mapped;
    });
  }

  async processVerifiedPaymentWebhook(
    input: ProcessVerifiedPaymentWebhookInput,
  ): Promise<PaymentWebhookResultDto> {
    const provider = input.provider.trim().toUpperCase();
    const client = await getAppPool().connect();
    try {
      await client.query('BEGIN');

      // 1. Fast duplicate check (append-only webhook event log)
      const dupRes = await client.query(
        `SELECT tenant_id, order_id, processing_status
         FROM payment_webhook_events
         WHERE provider = $1 AND event_id = $2
         LIMIT 1`,
        [provider, input.eventId],
      );
      if (dupRes.rowCount && dupRes.rowCount > 0) {
        await client.query('COMMIT');
        return {
          eventId: input.eventId,
          processingStatus: 'IGNORED_DUPLICATE',
          duplicate: true,
          orderId: dupRes.rows[0].order_id ? String(dupRes.rows[0].order_id) : null,
          paymentId: null,
          orderStatus: null,
          paymentStatus: null,
          reason: 'Webhook event already processed.',
        };
      }

      // 2. Resolve tenant/payment strictly via provider-scoped SECURITY DEFINER helper (migration 0016)
      const resolvedRes = input.providerOrderId
        ? await client.query(
            `SELECT payment_id, tenant_id, order_id
             FROM public.bf_resolve_payment_tenant_by_provider($1::text, $2::text)`,
            [provider, input.providerOrderId],
          )
        : { rowCount: 0, rows: [] as Record<string, unknown>[] };

      if (!resolvedRes.rowCount || resolvedRes.rowCount === 0) {
        await client.query(
          `INSERT INTO payment_webhook_events (
             provider, event_id, cf_order_id, event_type, payload_sha256, processing_status, signature_verified
           ) VALUES ($1, $2, $3, $4, $5, 'UNMATCHED', true)
           ON CONFLICT (provider, event_id) DO NOTHING`,
          [provider, input.eventId, input.providerOrderId, input.eventType, input.payloadSha256],
        );
        await client.query('COMMIT');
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

      const resolved = resolvedRes.rows[0];
      const paymentId = String(resolved.payment_id);
      const tenantId = String(resolved.tenant_id);
      const orderId = String(resolved.order_id);

      // 3. Immediately bind transaction-local tenant context before reading/writing FORCE-RLS tables.
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      await client.query("SELECT set_config('app.is_super_admin', 'false', true)");

      const payRes = await client.query(
        `SELECT * FROM payments WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
        [paymentId, tenantId],
      );
      const ordRes = await client.query(
        `SELECT id, order_number, status, total_paise, currency_code
         FROM orders WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
        [orderId, tenantId],
      );
      if (payRes.rowCount === 0 || ordRes.rowCount === 0) {
        await client.query('ROLLBACK');
        return {
          eventId: input.eventId,
          processingStatus: 'UNMATCHED',
          duplicate: false,
          orderId: null,
          paymentId: null,
          orderStatus: null,
          paymentStatus: null,
        };
      }

      const pay = payRes.rows[0];
      const ord = ordRes.rows[0];
      const expectedTotal = Number(ord.total_paise);
      const expectedCurrency = String(ord.currency_code).trim().toUpperCase();
      const currentOrderStatus = String(ord.status) as OrderStatus;
      const currentPaymentStatus = String(pay.status) as PersistedPaymentStatus;

      // 4. Exact amount & currency verification (fail closed for PAID if either is missing).
      const missingPaidParity =
        input.incomingPaymentStatus === 'PAID' &&
        (!input.reportedCurrencyCode ||
          input.reportedAmountMinor === null ||
          input.reportedAmountMinor === undefined);
      if (
        missingPaidParity ||
        (input.reportedCurrencyCode &&
          input.reportedCurrencyCode.trim().toUpperCase() !== expectedCurrency) ||
        (input.reportedAmountMinor !== null &&
          input.reportedAmountMinor !== undefined &&
          input.reportedAmountMinor !== expectedTotal)
      ) {
        await client.query(
          `INSERT INTO payment_webhook_events (
             provider, event_id, cf_order_id, event_type, payload_sha256,
             tenant_id, order_id, processing_status, signature_verified
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'FAILED', true)
           ON CONFLICT (provider, event_id) DO NOTHING`,
          [
            provider,
            input.eventId,
            input.providerOrderId,
            input.eventType,
            input.payloadSha256,
            tenantId,
            orderId,
          ],
        );
        await insertAuditTx(client, {
          tenantId,
          actorUserId: null,
          actorRole: 'SYSTEM_WEBHOOK',
          action: 'PAYMENT_WEBHOOK_AMOUNT_MISMATCH',
          entityType: 'payment',
          entityId: paymentId,
          metadata: sanitizePaymentAuditMetadata({
            orderId,
            orderNumber: String(ord.order_number),
            expectedAmountMinor: expectedTotal,
            reportedAmountMinor: input.reportedAmountMinor ?? null,
            expectedCurrency,
            reportedCurrency: input.reportedCurrencyCode ?? null,
            eventType: input.eventType,
          }),
          requestId: input.requestId,
        });
        await client.query('COMMIT');
        return {
          eventId: input.eventId,
          processingStatus: 'FAILED',
          duplicate: false,
          orderId,
          paymentId,
          orderStatus: currentOrderStatus,
          paymentStatus: currentPaymentStatus,
          reason: 'Reported amount or currency does not match server order total.',
        };
      }

      const decision = evaluatePaymentWebhookTransition({
        currentPaymentStatus,
        currentOrderStatus,
        incomingPaymentStatus: input.incomingPaymentStatus,
        incomingEventKind: input.incomingEventKind,
      });

      const outcomeStatus =
        decision.action === 'APPLY'
          ? 'PROCESSED'
          : decision.action === 'IGNORE_DUPLICATE'
            ? 'IGNORED_DUPLICATE'
            : 'IGNORED_OUT_OF_ORDER';

      // Atomic idempotency gate + payment update guarded by SAVEPOINT so a 23505
      // providerPaymentId (cf_payment_id) collision degrades cleanly to FAILED matching MemoryStore.
      await client.query('SAVEPOINT sp_webhook_apply');
      const evtInsert = await client.query(
        `INSERT INTO payment_webhook_events (
           provider, event_id, cf_order_id, event_type, payload_sha256,
           tenant_id, order_id, processing_status, signature_verified
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true)
         ON CONFLICT (provider, event_id) DO NOTHING
         RETURNING id`,
        [
          provider,
          input.eventId,
          input.providerOrderId,
          input.eventType,
          input.payloadSha256,
          tenantId,
          orderId,
          outcomeStatus,
        ],
      );
      if (evtInsert.rowCount === 0) {
        await client.query('RELEASE SAVEPOINT sp_webhook_apply');
        await client.query('COMMIT');
        return {
          eventId: input.eventId,
          processingStatus: 'IGNORED_DUPLICATE',
          duplicate: true,
          orderId,
          paymentId,
          orderStatus: currentOrderStatus,
          paymentStatus: currentPaymentStatus,
        };
      }

      if (decision.action !== 'APPLY') {
        await client.query('RELEASE SAVEPOINT sp_webhook_apply');
        await client.query('COMMIT');
        return {
          eventId: input.eventId,
          processingStatus: outcomeStatus,
          duplicate: decision.action === 'IGNORE_DUPLICATE',
          orderId,
          paymentId,
          orderStatus: currentOrderStatus,
          paymentStatus: currentPaymentStatus,
          ...(decision.action === 'IGNORE_OUT_OF_ORDER' ? { reason: decision.reason } : {}),
        };
      }

      const methodSummary = sanitizePaymentMethodSummary(input.paymentMethodSummary);
      const failureReason = sanitizeFailureReason(input.failureReason);

      try {
        await client.query(
          `UPDATE payments
           SET status = $2,
               cf_payment_id = COALESCE($3, cf_payment_id),
               payment_method_summary = COALESCE($4, payment_method_summary),
               failure_reason = COALESCE($5, failure_reason),
               s2s_verified_at = CASE WHEN $6::boolean OR $2 = 'PAID' THEN now() ELSE s2s_verified_at END,
               last_verified_at = now(),
               updated_at = now()
           WHERE tenant_id = $7 AND id = $1`,
          [
            paymentId,
            input.incomingPaymentStatus,
            input.providerPaymentId ?? null,
            methodSummary,
            failureReason,
            input.s2sVerified,
            tenantId,
          ],
        );
        await client.query('RELEASE SAVEPOINT sp_webhook_apply');
      } catch (err) {
        if (!isPgCode(err, '23505')) {
          throw err;
        }
        await client.query('ROLLBACK TO SAVEPOINT sp_webhook_apply');
        await client.query('RELEASE SAVEPOINT sp_webhook_apply');
        await client.query(
          `INSERT INTO payment_webhook_events (
             provider, event_id, cf_order_id, event_type, payload_sha256,
             tenant_id, order_id, processing_status, signature_verified
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'FAILED', true)
           ON CONFLICT (provider, event_id) DO NOTHING`,
          [
            provider,
            input.eventId,
            input.providerOrderId,
            input.eventType,
            input.payloadSha256,
            tenantId,
            orderId,
          ],
        );
        await insertAuditTx(client, {
          tenantId,
          actorUserId: null,
          actorRole: 'SYSTEM_WEBHOOK',
          action: 'PAYMENT_WEBHOOK_DUPLICATE_PAYMENT_ID',
          entityType: 'payment',
          entityId: paymentId,
          metadata: sanitizePaymentAuditMetadata({
            orderId,
            orderNumber: String(ord.order_number),
            provider,
            providerOrderId: String(pay.cf_order_id),
            providerPaymentId: input.providerPaymentId ?? null,
            eventType: input.eventType,
          }),
          requestId: input.requestId,
        });
        await client.query('COMMIT');
        return {
          eventId: input.eventId,
          processingStatus: 'FAILED',
          duplicate: false,
          orderId,
          paymentId,
          orderStatus: currentOrderStatus,
          paymentStatus: currentPaymentStatus,
          reason: 'Duplicate gateway payment ID attached to another order.',
        };
      }

      let nextOrderStatus = currentOrderStatus;
      if (decision.targetOrderStatus && decision.targetOrderStatus !== currentOrderStatus) {
        nextOrderStatus = decision.targetOrderStatus;
        await client.query(`UPDATE orders SET status = $2, updated_at = now() WHERE id = $1`, [
          orderId,
          nextOrderStatus,
        ]);
        await client.query(
          `INSERT INTO order_status_history (
             tenant_id, order_id, from_status, to_status, actor_type, reason
           ) VALUES ($1, $2, $3, $4, 'SYSTEM_WEBHOOK', $5)`,
          [
            tenantId,
            orderId,
            currentOrderStatus,
            nextOrderStatus,
            `Verified ${provider} webhook (${input.eventType})`,
          ],
        );
        if (nextOrderStatus === 'PAID') {
          await this.ensureKitchenTicketTx(
            client,
            tenantId,
            orderId,
            String(ord.order_number),
            'PAID',
          );
        }
      }

      await insertAuditTx(client, {
        tenantId,
        actorUserId: null,
        actorRole: 'SYSTEM_WEBHOOK',
        action:
          input.incomingPaymentStatus === 'PAID'
            ? 'PAYMENT_CONFIRMED_PAID'
            : `PAYMENT_${input.incomingPaymentStatus}`,
        entityType: 'payment',
        entityId: paymentId,
        metadata: sanitizePaymentAuditMetadata({
          orderId,
          orderNumber: String(ord.order_number),
          provider,
          providerOrderId: String(pay.cf_order_id),
          providerPaymentId: input.providerPaymentId ?? null,
          paymentMethodSummary: methodSummary,
          amountMinor: expectedTotal,
          currencyCode: expectedCurrency,
          fromOrderStatus: currentOrderStatus,
          toOrderStatus: nextOrderStatus,
          s2sVerified: input.s2sVerified,
          eventType: input.eventType,
        }),
        requestId: input.requestId,
      });

      await client.query('COMMIT');
      return {
        eventId: input.eventId,
        processingStatus: 'PROCESSED',
        duplicate: false,
        orderId,
        paymentId,
        orderStatus: nextOrderStatus,
        paymentStatus: input.incomingPaymentStatus,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async getLatestPaymentForOrderScope(scope: PaymentOrderScope): Promise<{
    order: OrderDetailDto;
    payment: PaymentRecordDto | null;
    paymentSessionId?: string | null;
  }> {
    return withTenantTx(scope.tenantId, async (client) => {
      const order = await this.loadOrderDetailTx(client, scope.orderId, scope.tableId);
      if (!order) {
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found.');
      }
      const res = await client.query(
        `SELECT * FROM payments
         WHERE order_id = $1
         ORDER BY attempt_number DESC, created_at DESC
         LIMIT 1`,
        [scope.orderId],
      );
      const row = res.rowCount && res.rowCount > 0 ? res.rows[0] : null;
      return {
        order,
        payment: row ? this.mapPaymentRow(row, order.orderNumber) : null,
        paymentSessionId:
          row && typeof row.payment_session_id === 'string' && row.payment_session_id.length > 0
            ? String(row.payment_session_id)
            : null,
      };
    });
  }

  async applyVerifiedPaymentVerification(
    input: ApplyVerifiedPaymentVerificationInput,
  ): Promise<PaymentReconcileResultDto> {
    return withTenantTx(input.scope.tenantId, async (client) => {
      const order = await this.loadOrderDetailTx(client, input.scope.orderId, input.scope.tableId);
      if (!order) {
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found.');
      }
      const payRes = await client.query(
        `SELECT * FROM payments WHERE id = $1 AND order_id = $2 FOR UPDATE`,
        [input.paymentId, order.id],
      );
      if (payRes.rowCount === 0) {
        throw new AppError(404, 'PAYMENT_NOT_FOUND', 'Payment attempt not found for this order.');
      }
      const pay = payRes.rows[0];
      const currentPaymentStatus = String(pay.status) as PersistedPaymentStatus;

      await client.query(
        `UPDATE payments SET last_verified_at = $2::timestamptz, updated_at = now() WHERE id = $1`,
        [input.paymentId, input.verifiedAt],
      );

      if (input.verifiedStatus === 'NOT_INITIATED') {
        return {
          order,
          payment: this.mapPaymentRow(pay, order.orderNumber),
          verifiedStatus: currentPaymentStatus,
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
          order,
          payment: this.mapPaymentRow(pay, order.orderNumber),
          verifiedStatus: currentPaymentStatus,
          changed: false,
          message: 'Payment amount or currency mismatch detected; order remains unpaid.',
        };
      }

      const decision = evaluatePaymentWebhookTransition({
        currentPaymentStatus,
        currentOrderStatus: order.status,
        incomingPaymentStatus: input.verifiedStatus as PersistedPaymentStatus,
      });

      if (decision.action !== 'APPLY') {
        return {
          order,
          payment: this.mapPaymentRow(pay, order.orderNumber),
          verifiedStatus: currentPaymentStatus,
          changed: false,
          message:
            decision.action === 'IGNORE_DUPLICATE'
              ? `Payment status confirmed as ${currentPaymentStatus}.`
              : decision.reason,
        };
      }

      const methodSummary = sanitizePaymentMethodSummary(input.paymentMethodSummary);
      const failureReason = sanitizeFailureReason(input.failureReason);

      await client.query('SAVEPOINT sp_reconcile_pay_update');
      let updatedPayRes;
      try {
        updatedPayRes = await client.query(
          `UPDATE payments
           SET status = $2,
               cf_payment_id = COALESCE($3, cf_payment_id),
               payment_method_summary = COALESCE($4, payment_method_summary),
               failure_reason = COALESCE($5, failure_reason),
               s2s_verified_at = CASE WHEN $2 = 'PAID' THEN $6::timestamptz ELSE s2s_verified_at END,
               last_verified_at = $6::timestamptz,
               updated_at = now()
           WHERE tenant_id = $7 AND id = $1
           RETURNING *`,
          [
            input.paymentId,
            input.verifiedStatus,
            input.providerPaymentId ?? null,
            methodSummary,
            failureReason,
            input.verifiedAt,
            order.tenantId,
          ],
        );
        await client.query('RELEASE SAVEPOINT sp_reconcile_pay_update');
      } catch (err) {
        if (isPgCode(err, '23505')) {
          await client.query('ROLLBACK TO SAVEPOINT sp_reconcile_pay_update');
          await client.query('RELEASE SAVEPOINT sp_reconcile_pay_update');
          throw new AppError(
            409,
            'DUPLICATE_PROVIDER_PAYMENT_ID',
            'Gateway payment ID is already linked to another order.',
          );
        }
        throw err;
      }

      if (decision.targetOrderStatus && decision.targetOrderStatus !== order.status) {
        await client.query(`UPDATE orders SET status = $2, updated_at = now() WHERE id = $1`, [
          order.id,
          decision.targetOrderStatus,
        ]);
        await client.query(
          `INSERT INTO order_status_history (
             tenant_id, order_id, from_status, to_status, actor_membership_id, actor_type, reason
           ) VALUES ($1, $2, $3, $4, $5, 'SYSTEM_WEBHOOK', $6)`,
          [
            order.tenantId,
            order.id,
            order.status,
            decision.targetOrderStatus,
            input.actorMembershipId ?? null,
            `Verified via ${String(pay.provider)} server-to-server reconciliation`,
          ],
        );
        if (decision.targetOrderStatus === 'PAID') {
          await this.ensureKitchenTicketTx(
            client,
            order.tenantId,
            order.id,
            order.orderNumber,
            'PAID',
          );
        }
      }

      await insertAuditTx(client, {
        tenantId: order.tenantId,
        actorUserId: input.actorUserId ?? null,
        actorRole: input.actorRole ?? input.actorType,
        action:
          input.verifiedStatus === 'PAID'
            ? 'PAYMENT_RECONCILED_PAID'
            : `PAYMENT_RECONCILED_${input.verifiedStatus}`,
        entityType: 'payment',
        entityId: input.paymentId,
        metadata: sanitizePaymentAuditMetadata({
          orderId: order.id,
          orderNumber: order.orderNumber,
          provider: String(pay.provider),
          providerOrderId: String(pay.cf_order_id),
          providerPaymentId: input.providerPaymentId ?? null,
          paymentMethodSummary: methodSummary,
          amountMinor: order.totalPaise,
          currencyCode: order.currency,
          fromOrderStatus: order.status,
          toOrderStatus: decision.targetOrderStatus ?? order.status,
        }),
        requestId: input.requestId,
      });

      const reloaded = (await this.loadOrderDetailTx(client, order.id, input.scope.tableId)) ?? order;
      return {
        order: reloaded,
        payment: this.mapPaymentRow(updatedPayRes.rows[0], order.orderNumber),
        verifiedStatus: input.verifiedStatus,
        changed: true,
        message: `Payment status updated to ${input.verifiedStatus}.`,
      };
    });
  }

  async listOrderPayments(actor: ActorContext, orderId: string): Promise<PaymentRecordDto[]> {
    return withTenantTx(actor.tenantId, async (client) => {
      const ord = await client.query(`SELECT order_number FROM orders WHERE id = $1`, [orderId]);
      if (ord.rowCount === 0) {
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found.');
      }
      const orderNumber = String(ord.rows[0].order_number);
      const res = await client.query(
        `SELECT * FROM payments
         WHERE order_id = $1
         ORDER BY attempt_number DESC, created_at DESC`,
        [orderId],
      );
      return res.rows.map((r) => this.mapPaymentRow(r, orderNumber));
    });
  }

  async listPayments(
    actor: ActorContext,
    options?: PaymentListOptions,
  ): Promise<PaymentRecordDto[]> {
    return withTenantTx(actor.tenantId, async (client) => {
      const limit = Math.min(Math.max(options?.limit ?? 50, 1), 100);
      const conditions: string[] = [];
      const params: unknown[] = [];

      if (options?.status) {
        params.push(options.status);
        conditions.push(`p.status = $${params.length}`);
      }
      if (options?.orderId) {
        params.push(options.orderId);
        conditions.push(`p.order_id = $${params.length}::uuid`);
      }

      params.push(limit);
      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const res = await client.query(
        `SELECT p.*, o.order_number
         FROM payments p
         JOIN orders o ON o.tenant_id = p.tenant_id AND o.id = p.order_id
         ${whereClause}
         ORDER BY p.created_at DESC
         LIMIT $${params.length}`,
        params,
      );
      return res.rows.map((r) => this.mapPaymentRow(r, String(r.order_number)));
    });
  }

  async getTenantPaymentSettings(actor: ActorContext): Promise<TenantPaymentSettingsDto> {
    return this.getTenantPaymentSettingsByTenantId(actor.tenantId);
  }

  async getTenantPaymentSettingsByTenantId(tenantId: string): Promise<TenantPaymentSettingsDto> {
    return withTenantTx(tenantId, async (client) => {
      const res = await client.query(
        `SELECT tenant_id, preferred_provider, enabled_providers, updated_at
         FROM tenant_payment_settings
         WHERE tenant_id = $1`,
        [tenantId],
      );
      if (res.rowCount === 0) {
        return {
          tenantId,
          preferredProvider: null,
          enabledProviders: [],
          updatedAt: null,
        };
      }
      const row = res.rows[0];
      return {
        tenantId: String(row.tenant_id),
        preferredProvider: row.preferred_provider ? String(row.preferred_provider) : null,
        enabledProviders: Array.isArray(row.enabled_providers)
          ? row.enabled_providers.map((v: unknown) => String(v).trim().toUpperCase())
          : [],
        updatedAt: row.updated_at ? new Date(row.updated_at as string).toISOString() : null,
      };
    });
  }

  async getTenantPaymentRegionByTenantId(tenantId: string): Promise<{
    tenantId: string;
    countryCode: string | null;
    currencyCode: string | null;
  }> {
    return withTenantTx(tenantId, async (client) => {
      const res = await client.query(
        `SELECT id, country_code, currency_code FROM tenants WHERE id = $1`,
        [tenantId],
      );
      if (res.rowCount === 0) {
        throw new AppError(404, 'TENANT_NOT_FOUND', 'Restaurant not found.');
      }
      const row = res.rows[0];
      return {
        tenantId: String(row.id),
        countryCode: row.country_code ? String(row.country_code).trim().toUpperCase() : null,
        currencyCode: row.currency_code ? String(row.currency_code).trim().toUpperCase() : null,
      };
    });
  }

  async updateTenantPaymentSettings(
    actor: ActorContext,
    input: UpdateTenantPaymentSettingsInput,
  ): Promise<TenantPaymentSettingsDto> {
    return withTenantTx(actor.tenantId, async (client) => {
      const existingRes = await client.query(
        `SELECT preferred_provider, enabled_providers
         FROM tenant_payment_settings
         WHERE tenant_id = $1
         FOR UPDATE`,
        [actor.tenantId],
      );
      const existingRow = existingRes.rows[0];
      const nextPreferred =
        input.preferredProvider !== undefined
          ? input.preferredProvider
            ? input.preferredProvider.trim().toUpperCase()
            : null
          : existingRow?.preferred_provider
            ? String(existingRow.preferred_provider)
            : null;
      const nextEnabled =
        input.enabledProviders !== undefined
          ? [...new Set(input.enabledProviders.map((c) => c.trim().toUpperCase()))]
          : Array.isArray(existingRow?.enabled_providers)
            ? existingRow.enabled_providers.map((v: unknown) => String(v).trim().toUpperCase())
            : [];

      const upsertRes = await client.query(
        `INSERT INTO tenant_payment_settings (tenant_id, preferred_provider, enabled_providers, updated_at)
         VALUES ($1, $2, $3::text[], now())
         ON CONFLICT (tenant_id) DO UPDATE
           SET preferred_provider = EXCLUDED.preferred_provider,
               enabled_providers = EXCLUDED.enabled_providers,
               updated_at = now()
         RETURNING tenant_id, preferred_provider, enabled_providers, updated_at`,
        [actor.tenantId, nextPreferred, nextEnabled],
      );
      const row = upsertRes.rows[0];
      const dto: TenantPaymentSettingsDto = {
        tenantId: String(row.tenant_id),
        preferredProvider: row.preferred_provider ? String(row.preferred_provider) : null,
        enabledProviders: Array.isArray(row.enabled_providers)
          ? row.enabled_providers.map((v: unknown) => String(v).trim().toUpperCase())
          : [],
        updatedAt: new Date(row.updated_at as string).toISOString(),
      };

      await insertAuditTx(client, {
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'PAYMENT_SETTINGS_UPDATED',
        entityType: 'tenant_payment_settings',
        entityId: actor.tenantId,
        metadata: sanitizePaymentAuditMetadata({
          preferredProvider: dto.preferredProvider,
          enabledProvidersCount: dto.enabledProviders.length,
        }),
        requestId: actor.requestId,
      });

      return dto;
    });
  }

  private async ensureKitchenTicketTx(
    client: PoolClient,
    tenantId: string,
    orderId: string,
    orderNumber: string,
    orderStatus: OrderStatus,
  ): Promise<void> {
    await client.query(
      `INSERT INTO kitchen_tickets (tenant_id, order_id, kot_number, status)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (tenant_id, order_id) DO NOTHING`,
      [tenantId, orderId, buildKotNumber(orderNumber), mapOrderStatusToTicketDbStatus(orderStatus)],
    );
  }

  private async loadKdsTicketDtoTx(
    client: PoolClient,
    tenantId: string,
    orderId: string,
    defaultPrepMinutes: number,
    tenantTimeZone: string | null,
    nowMs: number,
  ): Promise<KdsTicketDto | null> {
    const res = await client.query(
      `SELECT o.id AS order_id, o.order_number, o.status AS order_status, o.table_id,
              dt.table_code, dt.display_name AS table_display_name,
              kt.id AS ticket_id, kt.kot_number, kt.status AS ticket_status,
              kt.accepted_at, kt.preparing_started_at, kt.ready_at,
              kt.accepted_by_membership_id, kt.version,
              kt.created_at AS ticket_created_at, kt.updated_at AS ticket_updated_at
       FROM orders o
       JOIN dining_tables dt ON dt.tenant_id = o.tenant_id AND dt.id = o.table_id
       JOIN kitchen_tickets kt ON kt.tenant_id = o.tenant_id AND kt.order_id = o.id
       WHERE o.tenant_id = $1 AND o.id = $2
       LIMIT 1`,
      [tenantId, orderId],
    );
    if (res.rowCount === 0) return null;
    const row = res.rows[0];
    const orderStatus = String(row.order_status) as OrderStatus;
    if (!isKdsEligibleOrderStatus(orderStatus)) {
      return null;
    }

    const itemsRes = await client.query(
      `SELECT id, menu_item_id, item_name_snapshot, variant_label_snapshot,
              addons_snapshot, quantity, notes
       FROM order_items
       WHERE tenant_id = $1 AND order_id = $2
       ORDER BY id ASC`,
      [tenantId, orderId],
    );

    const items = itemsRes.rows.map((it) => {
      const rawAddons: unknown[] = Array.isArray(it.addons_snapshot) ? it.addons_snapshot : [];
      const addonNames = rawAddons
        .filter((a: unknown): a is Record<string, unknown> => typeof a === 'object' && a !== null)
        .map((a: Record<string, unknown>) => String(a.name ?? ''))
        .filter(Boolean);
      return {
        id: String(it.id),
        menuItemId: String(it.menu_item_id),
        itemName: String(it.item_name_snapshot),
        variantLabel: it.variant_label_snapshot ? String(it.variant_label_snapshot) : null,
        addonNames,
        quantity: Number(it.quantity),
        notes: it.notes ? String(it.notes) : null,
      };
    });

    const createdAtIso = new Date(row.ticket_created_at as string).toISOString();
    const readyAtIso = row.ready_at ? new Date(row.ready_at as string).toISOString() : null;
    const { elapsedSeconds, isDelayed } = computeKdsTiming({
      createdAtIso,
      readyAtIso,
      defaultPrepMinutes,
      nowMs,
      orderStatus,
    });

    return {
      id: String(row.ticket_id),
      orderId: String(row.order_id),
      kotNumber: String(row.kot_number),
      orderNumber: String(row.order_number),
      tableId: String(row.table_id),
      tableCode: String(row.table_code),
      tableDisplayName: String(row.table_display_name),
      orderStatus,
      stage: mapOrderStatusToKdsStage(orderStatus),
      ticketStatus: String(row.ticket_status) as KdsTicketDbStatus,
      timeZone: tenantTimeZone,
      defaultPrepMinutes,
      elapsedSeconds,
      isDelayed,
      itemCount: items.reduce((sum, it) => sum + it.quantity, 0),
      items,
      version: Number(row.version ?? 1),
      acceptedByMembershipId: row.accepted_by_membership_id
        ? String(row.accepted_by_membership_id)
        : null,
      createdAt: createdAtIso,
      acceptedAt: row.accepted_at ? new Date(row.accepted_at as string).toISOString() : null,
      preparingStartedAt: row.preparing_started_at
        ? new Date(row.preparing_started_at as string).toISOString()
        : null,
      readyAt: readyAtIso,
      updatedAt: new Date(row.ticket_updated_at as string).toISOString(),
    };
  }

  async listKdsTickets(actor: ActorContext, options?: KdsListOptions): Promise<KdsBoardResponseDto> {
    return withTenantTx(actor.tenantId, async (client) => {
      const tenantRes = await client.query(
        `SELECT id, display_name, time_zone, settings FROM tenants WHERE id = $1 LIMIT 1`,
        [actor.tenantId],
      );
      if (tenantRes.rowCount === 0) {
        throw new AppError(404, 'TENANT_NOT_FOUND', 'Restaurant not found.');
      }
      const tRow = tenantRes.rows[0];
      const settingsObj = (tRow.settings as Record<string, unknown> | null) ?? {};
      const defaultPrepMinutes =
        typeof settingsObj.defaultPrepMinutes === 'number' && settingsObj.defaultPrepMinutes > 0
          ? settingsObj.defaultPrepMinutes
          : 15;
      const tenantTimeZone = tRow.time_zone ? String(tRow.time_zone) : null;

      // Backfill tickets idempotently ONLY for already verified PAID/ACCEPTED/PREPARING/READY orders.
      const eligibleOrders = await client.query(
        `SELECT id, order_number, status
         FROM orders
         WHERE tenant_id = $1 AND status IN ('PAID','ACCEPTED','PREPARING','READY')
         ORDER BY created_at ASC
         LIMIT 200`,
        [actor.tenantId],
      );
      for (const ord of eligibleOrders.rows) {
        await this.ensureKitchenTicketTx(
          client,
          actor.tenantId,
          String(ord.id),
          String(ord.order_number),
          String(ord.status) as OrderStatus,
        );
      }

      const nowMs = Date.now();
      const tickets: KdsTicketDto[] = [];
      for (const ord of eligibleOrders.rows) {
        const dto = await this.loadKdsTicketDtoTx(
          client,
          actor.tenantId,
          String(ord.id),
          defaultPrepMinutes,
          tenantTimeZone,
          nowMs,
        );
        if (dto) tickets.push(dto);
      }

      const summary = {
        newCount: tickets.filter((t) => t.stage === 'NEW').length,
        acceptedCount: tickets.filter((t) => t.stage === 'ACCEPTED').length,
        preparingCount: tickets.filter((t) => t.stage === 'PREPARING').length,
        readyCount: tickets.filter((t) => t.stage === 'READY').length,
        delayedCount: tickets.filter((t) => t.isDelayed).length,
      };

      const limit = Math.min(Math.max(options?.limit ?? 60, 1), 100);
      const filtered = tickets
        .filter((t) => {
          if (options?.stage && options.stage !== 'ALL') return t.stage === options.stage;
          if (options?.includeReady === false && t.stage === 'READY') return false;
          return true;
        })
        .slice(0, limit);

      return {
        restaurant: {
          id: String(tRow.id),
          displayName: String(tRow.display_name),
          timeZone: tenantTimeZone,
          defaultPrepMinutes,
        },
        serverTime: new Date(nowMs).toISOString(),
        summary,
        tickets: filtered,
      };
    });
  }

  async getKdsTicketByOrderId(actor: ActorContext, orderId: string): Promise<KdsTicketDto> {
    return withTenantTx(actor.tenantId, async (client) => {
      const tenantRes = await client.query(
        `SELECT time_zone, settings FROM tenants WHERE id = $1 LIMIT 1`,
        [actor.tenantId],
      );
      if (tenantRes.rowCount === 0) {
        throw new AppError(404, 'TENANT_NOT_FOUND', 'Restaurant not found.');
      }
      const settingsObj = (tenantRes.rows[0].settings as Record<string, unknown> | null) ?? {};
      const defaultPrepMinutes =
        typeof settingsObj.defaultPrepMinutes === 'number' && settingsObj.defaultPrepMinutes > 0
          ? settingsObj.defaultPrepMinutes
          : 15;
      const tenantTimeZone = tenantRes.rows[0].time_zone ? String(tenantRes.rows[0].time_zone) : null;

      const ordRes = await client.query(
        `SELECT id, order_number, status FROM orders WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [actor.tenantId, orderId],
      );
      if (ordRes.rowCount === 0) {
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Kitchen ticket not found.');
      }
      const ordStatus = String(ordRes.rows[0].status) as OrderStatus;
      if (!isKdsEligibleOrderStatus(ordStatus)) {
        throw new AppError(
          409,
          'ORDER_NOT_KDS_ELIGIBLE',
          'Only verified PAID orders are eligible for kitchen preparation.',
        );
      }
      await this.ensureKitchenTicketTx(
        client,
        actor.tenantId,
        orderId,
        String(ordRes.rows[0].order_number),
        ordStatus,
      );
      const dto = await this.loadKdsTicketDtoTx(
        client,
        actor.tenantId,
        orderId,
        defaultPrepMinutes,
        tenantTimeZone,
        Date.now(),
      );
      if (!dto) {
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Kitchen ticket not found.');
      }
      return dto;
    });
  }

  async transitionKdsTicket(
    actor: ActorContext,
    orderId: string,
    input: TransitionKdsTicketInput,
  ): Promise<KdsTicketDto> {
    return withTenantTx(actor.tenantId, async (client) => {
      const tenantRes = await client.query(
        `SELECT time_zone, settings FROM tenants WHERE id = $1 LIMIT 1`,
        [actor.tenantId],
      );
      if (tenantRes.rowCount === 0) {
        throw new AppError(404, 'TENANT_NOT_FOUND', 'Restaurant not found.');
      }
      const settingsObj = (tenantRes.rows[0].settings as Record<string, unknown> | null) ?? {};
      const defaultPrepMinutes =
        typeof settingsObj.defaultPrepMinutes === 'number' && settingsObj.defaultPrepMinutes > 0
          ? settingsObj.defaultPrepMinutes
          : 15;
      const tenantTimeZone = tenantRes.rows[0].time_zone ? String(tenantRes.rows[0].time_zone) : null;

      // Row-level lock prevents concurrent double transitions.
      const ordRes = await client.query(
        `SELECT id, order_number, status
         FROM orders
         WHERE tenant_id = $1 AND id = $2
         FOR UPDATE`,
        [actor.tenantId, orderId],
      );
      if (ordRes.rowCount === 0) {
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Kitchen ticket not found.');
      }
      const fromStatus = String(ordRes.rows[0].status) as OrderStatus;
      const orderNumber = String(ordRes.rows[0].order_number);

      if (!isKdsEligibleOrderStatus(fromStatus)) {
        throw new AppError(
          409,
          'ORDER_NOT_KDS_ELIGIBLE',
          'Only verified PAID orders can be processed in the kitchen.',
        );
      }

      await this.ensureKitchenTicketTx(client, actor.tenantId, orderId, orderNumber, fromStatus);
      const ktRes = await client.query(
        `SELECT id, kot_number, version
         FROM kitchen_tickets
         WHERE tenant_id = $1 AND order_id = $2
         FOR UPDATE`,
        [actor.tenantId, orderId],
      );
      const kt = ktRes.rows[0];
      const currentVersion = Number(kt.version ?? 1);
      if (input.expectedVersion !== undefined && currentVersion !== input.expectedVersion) {
        throw new AppError(
          409,
          'KDS_VERSION_CONFLICT',
          'This kitchen ticket was updated by another team member. Refresh and try again.',
        );
      }

      const rule = getKdsActionRule(input.action);
      if (fromStatus !== rule.requiredFromStatus) {
        throw new AppError(
          409,
          'INVALID_KDS_TRANSITION',
          `Action ${input.action} requires order status ${rule.requiredFromStatus}, current status is ${fromStatus}.`,
        );
      }

      if (!canRolePerformOrderTransition(actor.role, fromStatus, rule.targetOrderStatus)) {
        throw new AppError(
          403,
          'INSUFFICIENT_PERMISSION',
          `Role ${actor.role} is not permitted to perform ${input.action} on kitchen tickets.`,
        );
      }

      const reason = input.reason?.trim() || rule.defaultReason;

      await client.query(
        `UPDATE orders SET status = $2, updated_at = now() WHERE tenant_id = $3 AND id = $1`,
        [orderId, rule.targetOrderStatus, actor.tenantId],
      );

      await client.query(
        `UPDATE kitchen_tickets
         SET status = $2,
             accepted_at = CASE WHEN $3 = 'ACCEPT' THEN now() ELSE accepted_at END,
             accepted_by_membership_id = CASE WHEN $3 = 'ACCEPT' THEN $4::uuid ELSE accepted_by_membership_id END,
             preparing_started_at = CASE WHEN $3 = 'START_PREPARING' THEN now() ELSE preparing_started_at END,
             ready_at = CASE WHEN $3 = 'MARK_READY' THEN now() ELSE ready_at END,
             version = version + 1,
             updated_at = now()
         WHERE tenant_id = $5 AND id = $1`,
        [kt.id, rule.targetTicketStatus, input.action, actor.membershipId, actor.tenantId],
      );

      await client.query(
        `INSERT INTO order_status_history (
           tenant_id, order_id, from_status, to_status, actor_membership_id, actor_type, reason
         ) VALUES ($1, $2, $3, $4, $5, 'STAFF', $6)`,
        [actor.tenantId, orderId, fromStatus, rule.targetOrderStatus, actor.membershipId, reason],
      );

      await insertAuditTx(client, {
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: rule.auditAction,
        entityType: 'kitchen_ticket',
        entityId: String(kt.id),
        metadata: {
          orderId,
          orderNumber,
          kotNumber: String(kt.kot_number),
          action: input.action,
          fromStatus,
          toStatus: rule.targetOrderStatus,
          version: currentVersion + 1,
          reason,
        },
        requestId: actor.requestId,
      });

      const reloaded = await this.loadKdsTicketDtoTx(
        client,
        actor.tenantId,
        orderId,
        defaultPrepMinutes,
        tenantTimeZone,
        Date.now(),
      );
      if (!reloaded) {
        throw new AppError(500, 'KDS_READ_FAILED', 'Unable to reload updated kitchen ticket.');
      }
      return reloaded;
    });
  }

  // ---------------------------------------------------------------------------
  // Phase 6B — Local Print Bridge, Printers & Print Jobs (FORCE RLS safe)
  // ---------------------------------------------------------------------------
  private mintBridgeToken(ttlDays: number) {
    const rawToken = `bfb_${crypto.randomBytes(24).toString('base64url')}`;
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const tokenPrefix = rawToken.slice(0, 10);
    const clampedDays = Math.min(Math.max(Math.trunc(ttlDays || 90), 1), 365);
    const expiresAt = new Date(Date.now() + clampedDays * 86_400_000).toISOString();
    return { rawToken, tokenHash, tokenPrefix, expiresAt };
  }

  private mapBridgeRow(r: Record<string, unknown>): PrintBridgeDeviceDto {
    return {
      id: String(r.id),
      tenantId: String(r.tenant_id),
      deviceName: String(r.device_name),
      osPlatform: String(r.os_platform) as PrintBridgeDeviceDto['osPlatform'],
      tokenPrefix: r.token_prefix ? String(r.token_prefix) : null,
      tokenExpiresAt: r.token_expires_at ? new Date(r.token_expires_at as string).toISOString() : null,
      tokenRotatedAt: r.token_rotated_at ? new Date(r.token_rotated_at as string).toISOString() : null,
      agentVersion: r.agent_version ? String(r.agent_version) : null,
      healthStatus: (r.health_status ? String(r.health_status) : 'UNKNOWN') as PrintBridgeDeviceDto['healthStatus'],
      healthDetails: (r.health_details as Record<string, unknown>) ?? {},
      lastSeenAt: r.last_seen_at ? new Date(r.last_seen_at as string).toISOString() : null,
      revokedAt: r.revoked_at ? new Date(r.revoked_at as string).toISOString() : null,
      createdAt: new Date(r.created_at as string).toISOString(),
      updatedAt: r.updated_at ? new Date(r.updated_at as string).toISOString() : new Date(r.created_at as string).toISOString(),
    };
  }

  private mapPrinterRow(r: Record<string, unknown>): PrinterDto {
    return {
      id: String(r.id),
      tenantId: String(r.tenant_id),
      bridgeDeviceId: String(r.bridge_device_id),
      bridgeDeviceName: r.bridge_device_name ? String(r.bridge_device_name) : 'Unknown Bridge',
      name: String(r.name),
      transport: String(r.transport) as PrinterDto['transport'],
      driverProtocol: (r.driver_protocol ? String(r.driver_protocol) : 'ESCPOS') as PrinterDto['driverProtocol'],
      endpointHint: String(r.endpoint_hint),
      paperWidthMm: Number(r.paper_width_mm) === 58 ? 58 : 80,
      locale: r.locale ? String(r.locale) : null,
      copies: Number(r.copies ?? 1),
      isDefaultKitchen: Boolean(r.is_default_kitchen),
      isActive: Boolean(r.is_active),
      healthStatus: (r.health_status ? String(r.health_status) : 'UNKNOWN') as PrinterDto['healthStatus'],
      lastHealthAt: r.last_health_at ? new Date(r.last_health_at as string).toISOString() : null,
      lastError: r.last_error ? String(r.last_error) : null,
      createdAt: new Date(r.created_at as string).toISOString(),
      updatedAt: r.updated_at ? new Date(r.updated_at as string).toISOString() : new Date(r.created_at as string).toISOString(),
    };
  }

  private mapPrintJobRow(r: Record<string, unknown>): PrintJobDto {
    return {
      id: String(r.id),
      tenantId: String(r.tenant_id),
      printerId: String(r.printer_id),
      printerName: r.printer_name ? String(r.printer_name) : 'Unknown Printer',
      printerTransport: (r.printer_transport ? String(r.printer_transport) : 'USB') as PrintJobDto['printerTransport'],
      bridgeDeviceId: r.bridge_device_id ? String(r.bridge_device_id) : '',
      kitchenTicketId: r.kitchen_ticket_id ? String(r.kitchen_ticket_id) : null,
      orderId: r.order_id ? String(r.order_id) : null,
      idempotencyKey: String(r.idempotency_key),
      jobType: (r.job_type ? String(r.job_type) : 'KOT') as PrintJobDto['jobType'],
      driverProtocol: (r.driver_protocol ? String(r.driver_protocol) : 'ESCPOS') as PrintJobDto['driverProtocol'],
      paperWidthMm: Number(r.paper_width_mm) === 58 ? 58 : 80,
      status: String(r.status) as PrintJobDto['status'],
      attempts: Number(r.attempts ?? 0),
      maxAttempts: Number(r.max_attempts ?? 3),
      lastError: r.last_error ? String(r.last_error) : null,
      ticketText: r.ticket_text ? String(r.ticket_text) : null,
      ticketPayload: (r.ticket_payload as Partial<KitchenTicketPrintData>) ?? {},
      payloadEscposBase64: String(r.payload_escpos_base64),
      requestedByMembershipId: r.requested_by_membership_id ? String(r.requested_by_membership_id) : null,
      claimedAt: r.claimed_at ? new Date(r.claimed_at as string).toISOString() : null,
      processingStartedAt: r.processing_started_at ? new Date(r.processing_started_at as string).toISOString() : null,
      printedAt: r.printed_at ? new Date(r.printed_at as string).toISOString() : null,
      failedAt: r.failed_at ? new Date(r.failed_at as string).toISOString() : null,
      cancelledAt: r.cancelled_at ? new Date(r.cancelled_at as string).toISOString() : null,
      acknowledgedByDeviceId: r.acknowledged_by_device_id ? String(r.acknowledged_by_device_id) : null,
      nextRetryAt: r.next_retry_at ? new Date(r.next_retry_at as string).toISOString() : null,
      createdAt: new Date(r.created_at as string).toISOString(),
      updatedAt: r.updated_at ? new Date(r.updated_at as string).toISOString() : new Date(r.created_at as string).toISOString(),
    };
  }

  async listPrintBridgeDevices(actor: ActorContext): Promise<PrintBridgeDeviceDto[]> {
    return withTenantTx(actor.tenantId, async (client) => {
      const res = await client.query(
        `SELECT id, tenant_id, device_name, os_platform, token_prefix, token_expires_at,
                token_rotated_at, agent_version, health_status, health_details, last_seen_at,
                revoked_at, created_at, updated_at
         FROM print_bridge_devices
         WHERE tenant_id = $1
         ORDER BY created_at DESC`,
        [actor.tenantId],
      );
      return res.rows.map((r) => this.mapBridgeRow(r));
    });
  }

  async registerPrintBridgeDevice(
    actor: ActorContext,
    input: RegisterPrintBridgeDeviceInput,
  ): Promise<PrintBridgeProvisionedDto> {
    const { rawToken, tokenHash, tokenPrefix, expiresAt } = this.mintBridgeToken(input.tokenTtlDays);
    return withTenantTx(actor.tenantId, async (client) => {
      const res = await client.query(
        `INSERT INTO print_bridge_devices
           (tenant_id, device_name, os_platform, device_token_hash, token_prefix,
            token_expires_at, agent_version, health_status, health_details)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'UNKNOWN', '{}'::jsonb)
         RETURNING id, tenant_id, device_name, os_platform, token_prefix, token_expires_at,
                   token_rotated_at, agent_version, health_status, health_details, last_seen_at,
                   revoked_at, created_at, updated_at`,
        [
          actor.tenantId,
          input.deviceName,
          input.osPlatform,
          tokenHash,
          tokenPrefix,
          expiresAt,
          input.agentVersion ?? null,
        ],
      );
      const device = this.mapBridgeRow(res.rows[0]);
      await insertAuditTx(client, {
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'PRINT_BRIDGE_REGISTERED',
        entityType: 'print_bridge_device',
        entityId: device.id,
        metadata: {
          deviceName: device.deviceName,
          osPlatform: device.osPlatform,
          tokenPrefix,
          tokenExpiresAt: expiresAt,
        },
        requestId: actor.requestId,
      });
      return {
        device,
        deviceToken: rawToken,
        tokenWarning:
          'Copy this bridge device token now. It is stored as a SHA-256 hash and cannot be viewed again.',
      };
    });
  }

  async rotatePrintBridgeToken(
    actor: ActorContext,
    deviceId: string,
    tokenTtlDays = 90,
  ): Promise<PrintBridgeProvisionedDto> {
    const { rawToken, tokenHash, tokenPrefix, expiresAt } = this.mintBridgeToken(tokenTtlDays);
    return withTenantTx(actor.tenantId, async (client) => {
      const cur = await client.query(
        `SELECT id, revoked_at FROM print_bridge_devices WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [actor.tenantId, deviceId],
      );
      if (cur.rowCount === 0) {
        throw new AppError(404, 'BRIDGE_DEVICE_NOT_FOUND', 'Print bridge device not found.');
      }
      if (cur.rows[0].revoked_at) {
        throw new AppError(
          409,
          'BRIDGE_DEVICE_REVOKED',
          'Revoked print bridge devices cannot rotate credentials. Register a new device instead.',
        );
      }
      const res = await client.query(
        `UPDATE print_bridge_devices
         SET device_token_hash = $3,
             token_prefix = $4,
             token_expires_at = $5,
             token_rotated_at = now(),
             updated_at = now()
         WHERE tenant_id = $1 AND id = $2
         RETURNING id, tenant_id, device_name, os_platform, token_prefix, token_expires_at,
                   token_rotated_at, agent_version, health_status, health_details, last_seen_at,
                   revoked_at, created_at, updated_at`,
        [actor.tenantId, deviceId, tokenHash, tokenPrefix, expiresAt],
      );
      const device = this.mapBridgeRow(res.rows[0]);
      await insertAuditTx(client, {
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'PRINT_BRIDGE_TOKEN_ROTATED',
        entityType: 'print_bridge_device',
        entityId: device.id,
        metadata: { tokenPrefix, tokenExpiresAt: expiresAt },
        requestId: actor.requestId,
      });
      return {
        device,
        deviceToken: rawToken,
        tokenWarning:
          'Previous bridge token was invalidated immediately. Update the restaurant bridge host with this new token.',
      };
    });
  }

  async revokePrintBridgeDevice(
    actor: ActorContext,
    deviceId: string,
  ): Promise<PrintBridgeDeviceDto> {
    return withTenantTx(actor.tenantId, async (client) => {
      const cur = await client.query(
        `SELECT id, device_name, revoked_at FROM print_bridge_devices WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [actor.tenantId, deviceId],
      );
      if (cur.rowCount === 0) {
        throw new AppError(404, 'BRIDGE_DEVICE_NOT_FOUND', 'Print bridge device not found.');
      }
      const res = await client.query(
        `UPDATE print_bridge_devices
         SET revoked_at = COALESCE(revoked_at, now()),
             health_status = 'OFFLINE',
             updated_at = now()
         WHERE tenant_id = $1 AND id = $2
         RETURNING id, tenant_id, device_name, os_platform, token_prefix, token_expires_at,
                   token_rotated_at, agent_version, health_status, health_details, last_seen_at,
                   revoked_at, created_at, updated_at`,
        [actor.tenantId, deviceId],
      );
      if (!cur.rows[0].revoked_at) {
        await insertAuditTx(client, {
          tenantId: actor.tenantId,
          actorUserId: actor.userId,
          actorRole: actor.role,
          action: 'PRINT_BRIDGE_REVOKED',
          entityType: 'print_bridge_device',
          entityId: deviceId,
          metadata: { deviceName: String(cur.rows[0].device_name) },
          requestId: actor.requestId,
        });
      }
      return this.mapBridgeRow(res.rows[0]);
    });
  }

  async authenticatePrintBridgeToken(
    rawTokenHash: string,
  ): Promise<AuthenticatedPrintBridgeContext | null> {
    if (!/^[a-f0-9]{64}$/.test(rawTokenHash)) return null;
    // Scoped SECURITY DEFINER helper (migration 0018) resolves ONLY routing/validity metadata
    // before setting app.tenant_id on any subsequent FORCE RLS queries.
    const res = await getAppPool().query(
      `SELECT device_id, tenant_id, revoked_at, token_expires_at
       FROM public.bf_resolve_print_bridge_device($1::text)`,
      [rawTokenHash],
    );
    if (res.rowCount === 0) return null;
    const row = res.rows[0];
    if (row.revoked_at) return null;
    if (row.token_expires_at && new Date(row.token_expires_at as string).getTime() <= Date.now()) {
      return null;
    }
    const deviceId = String(row.device_id);
    const tenantId = String(row.tenant_id);
    if (!uuidSchema.safeParse(deviceId).success || !uuidSchema.safeParse(tenantId).success) {
      return null;
    }
    return { deviceId, tenantId, requestId: '' };
  }

  async listPrinters(actor: ActorContext): Promise<PrinterDto[]> {
    return withTenantTx(actor.tenantId, async (client) => {
      const res = await client.query(
        `SELECT p.*, d.device_name AS bridge_device_name
         FROM printers p
         LEFT JOIN print_bridge_devices d ON d.tenant_id = p.tenant_id AND d.id = p.bridge_device_id
         WHERE p.tenant_id = $1
         ORDER BY p.is_default_kitchen DESC, p.name ASC`,
        [actor.tenantId],
      );
      return res.rows.map((r) => this.mapPrinterRow(r));
    });
  }

  async createPrinter(actor: ActorContext, input: CreatePrinterInput): Promise<PrinterDto> {
    if (!isTransportCompatibleWithProtocol(input.transport, input.driverProtocol)) {
      throw new AppError(
        400,
        'INCOMPATIBLE_PRINTER_DRIVER',
        `Driver protocol ${input.driverProtocol} is not compatible with transport ${input.transport}.`,
      );
    }
    return withTenantTx(actor.tenantId, async (client) => {
      const devRes = await client.query(
        `SELECT id, device_name FROM print_bridge_devices WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [actor.tenantId, input.bridgeDeviceId],
      );
      if (devRes.rowCount === 0) {
        throw new AppError(404, 'BRIDGE_DEVICE_NOT_FOUND', 'Selected print bridge device not found.');
      }
      const isDefault = input.isDefaultKitchen && input.isActive;
      if (isDefault) {
        await client.query(
          `UPDATE printers SET is_default_kitchen = false, updated_at = now()
           WHERE tenant_id = $1 AND is_default_kitchen = true`,
          [actor.tenantId],
        );
      }
      const res = await client.query(
        `INSERT INTO printers
           (tenant_id, bridge_device_id, name, transport, driver_protocol, endpoint_hint,
            paper_width_mm, locale, copies, is_default_kitchen, is_active, health_status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'UNKNOWN')
         RETURNING *`,
        [
          actor.tenantId,
          input.bridgeDeviceId,
          input.name,
          input.transport,
          input.driverProtocol,
          input.endpointHint,
          input.paperWidthMm,
          input.locale ?? null,
          input.copies,
          isDefault,
          input.isActive,
        ],
      );
      const printer = this.mapPrinterRow({
        ...res.rows[0],
        bridge_device_name: devRes.rows[0].device_name,
      });
      await insertAuditTx(client, {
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
      return printer;
    });
  }

  async updatePrinter(
    actor: ActorContext,
    printerId: string,
    input: UpdatePrinterInput,
  ): Promise<PrinterDto> {
    return withTenantTx(actor.tenantId, async (client) => {
      const curRes = await client.query(
        `SELECT * FROM printers WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [actor.tenantId, printerId],
      );
      if (curRes.rowCount === 0) {
        throw new AppError(404, 'PRINTER_NOT_FOUND', 'Printer not found.');
      }
      const cur = curRes.rows[0];
      const nextBridgeId = input.bridgeDeviceId ?? String(cur.bridge_device_id);
      const devRes = await client.query(
        `SELECT id, device_name FROM print_bridge_devices WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [actor.tenantId, nextBridgeId],
      );
      if (devRes.rowCount === 0) {
        throw new AppError(404, 'BRIDGE_DEVICE_NOT_FOUND', 'Selected print bridge device not found.');
      }
      const nextTransport = (input.transport ?? String(cur.transport)) as PrinterDto['transport'];
      const nextProtocol = (input.driverProtocol ?? String(cur.driver_protocol ?? 'ESCPOS')) as PrinterDto['driverProtocol'];
      if (!isTransportCompatibleWithProtocol(nextTransport, nextProtocol)) {
        throw new AppError(
          400,
          'INCOMPATIBLE_PRINTER_DRIVER',
          `Driver protocol ${nextProtocol} is not compatible with transport ${nextTransport}.`,
        );
      }
      const nextActive = input.isActive ?? Boolean(cur.is_active);
      const nextDefault = nextActive
        ? (input.isDefaultKitchen ?? Boolean(cur.is_default_kitchen))
        : false;
      if (nextDefault) {
        await client.query(
          `UPDATE printers SET is_default_kitchen = false, updated_at = now()
           WHERE tenant_id = $1 AND id <> $2 AND is_default_kitchen = true`,
          [actor.tenantId, printerId],
        );
      }
      const res = await client.query(
        `UPDATE printers
         SET bridge_device_id = $3,
             name = $4,
             transport = $5,
             driver_protocol = $6,
             endpoint_hint = $7,
             paper_width_mm = $8,
             locale = $9,
             copies = $10,
             is_default_kitchen = $11,
             is_active = $12,
             updated_at = now()
         WHERE tenant_id = $1 AND id = $2
         RETURNING *`,
        [
          actor.tenantId,
          printerId,
          nextBridgeId,
          input.name ?? String(cur.name),
          nextTransport,
          nextProtocol,
          input.endpointHint ?? String(cur.endpoint_hint),
          input.paperWidthMm ?? Number(cur.paper_width_mm),
          input.locale !== undefined ? input.locale : cur.locale,
          input.copies ?? Number(cur.copies ?? 1),
          nextDefault,
          nextActive,
        ],
      );
      await insertAuditTx(client, {
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'PRINTER_UPDATED',
        entityType: 'printer',
        entityId: printerId,
        metadata: { updatedFields: Object.keys(input), isDefaultKitchen: nextDefault },
        requestId: actor.requestId,
      });
      return this.mapPrinterRow({
        ...res.rows[0],
        bridge_device_name: devRes.rows[0].device_name,
      });
    });
  }

  async createPrinterTestSlipJob(actor: ActorContext, printerId: string): Promise<PrintJobDto> {
    return withTenantTx(actor.tenantId, async (client) => {
      const tRes = await client.query(
        `SELECT display_name, time_zone FROM tenants WHERE id = $1 LIMIT 1`,
        [actor.tenantId],
      );
      if (tRes.rowCount === 0) throw new AppError(404, 'TENANT_NOT_FOUND', 'Restaurant not found.');
      const pRes = await client.query(
        `SELECT * FROM printers WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [actor.tenantId, printerId],
      );
      if (pRes.rowCount === 0) throw new AppError(404, 'PRINTER_NOT_FOUND', 'Printer not found.');
      const p = pRes.rows[0];
      if (!p.is_active) {
        throw new AppError(409, 'PRINTER_INACTIVE', 'Cannot send a test slip to an inactive printer.');
      }
      const paperWidthMm: 58 | 80 = Number(p.paper_width_mm) === 58 ? 58 : 80;
      const protocol = String(p.driver_protocol ?? 'ESCPOS') as PrinterDto['driverProtocol'];
      const slip = buildTestSlipPrintData({
        restaurantName: String(tRes.rows[0].display_name),
        printerName: String(p.name),
        transport: String(p.transport),
        driverProtocol: protocol,
        timeZone: tRes.rows[0].time_zone ? String(tRes.rows[0].time_zone) : null,
        locale: p.locale ? String(p.locale) : null,
        paperWidthMm,
      });
      const encoded = getPrinterDriverAdapter(protocol).encode(slip);
      const idempotencyKey = `test:${printerId}:${crypto.randomUUID()}`;
      const ins = await client.query(
        `INSERT INTO print_jobs
           (tenant_id, printer_id, kitchen_ticket_id, order_id, idempotency_key, job_type,
            driver_protocol, paper_width_mm, ticket_text, ticket_payload, payload_escpos_base64,
            status, attempts, max_attempts, requested_by_membership_id)
         VALUES ($1, $2, NULL, NULL, $3, 'TEST_SLIP', $4, $5, $6, $7::jsonb, $8, 'QUEUED', 0, 3, $9)
         RETURNING *`,
        [
          actor.tenantId,
          printerId,
          idempotencyKey,
          encoded.driverProtocol,
          paperWidthMm,
          encoded.ticketText,
          JSON.stringify(slip),
          encoded.payloadEscposBase64,
          actor.membershipId,
        ],
      );
      await insertAuditTx(client, {
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'PRINT_TEST_SLIP_QUEUED',
        entityType: 'print_job',
        entityId: String(ins.rows[0].id),
        metadata: { printerId, printerName: String(p.name) },
        requestId: actor.requestId,
      });
      return this.mapPrintJobRow({
        ...ins.rows[0],
        printer_name: p.name,
        printer_transport: p.transport,
        bridge_device_id: p.bridge_device_id,
      });
    });
  }

  async enqueueKitchenPrintJob(
    actor: ActorContext,
    input: EnqueueKitchenPrintJobInput,
  ): Promise<{ job: PrintJobDto; idempotentReplay: boolean }> {
    const idempotencyKey =
      input.idempotencyKey ??
      (input.reprint
        ? `reprint:${input.orderId}:${crypto.randomUUID()}`
        : `kot-auto:${input.orderId}`);
    return withTenantTx(actor.tenantId, async (client) => {
      const existing = await client.query(
        `SELECT j.*, p.name AS printer_name, p.transport AS printer_transport, p.bridge_device_id
         FROM print_jobs j
         JOIN printers p ON p.tenant_id = j.tenant_id AND p.id = j.printer_id
         WHERE j.tenant_id = $1 AND j.idempotency_key = $2
         LIMIT 1`,
        [actor.tenantId, idempotencyKey],
      );
      if (existing.rowCount && existing.rowCount > 0) {
        return { job: this.mapPrintJobRow(existing.rows[0]), idempotentReplay: true };
      }

      const tRes = await client.query(
        `SELECT display_name, time_zone FROM tenants WHERE id = $1 LIMIT 1`,
        [actor.tenantId],
      );
      if (tRes.rowCount === 0) throw new AppError(404, 'TENANT_NOT_FOUND', 'Restaurant not found.');

      const oRes = await client.query(
        `SELECT o.id, o.order_number, o.status, o.table_id, t.table_code, t.display_name AS table_display_name
         FROM orders o
         JOIN dining_tables t ON t.tenant_id = o.tenant_id AND t.id = o.table_id
         WHERE o.tenant_id = $1 AND o.id = $2
         LIMIT 1`,
        [actor.tenantId, input.orderId],
      );
      if (oRes.rowCount === 0) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found.');
      const ord = oRes.rows[0];
      const ordStatus = String(ord.status) as OrderStatus;
      if (!isKdsEligibleOrderStatus(ordStatus)) {
        throw new AppError(
          409,
          'ORDER_NOT_PRINT_ELIGIBLE',
          'Only verified PAID orders can generate kitchen print tickets.',
        );
      }

      const pRes = input.printerId
        ? await client.query(
            `SELECT * FROM printers WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
            [actor.tenantId, input.printerId],
          )
        : await client.query(
            `SELECT * FROM printers
             WHERE tenant_id = $1 AND is_active = true
             ORDER BY is_default_kitchen DESC, created_at ASC
             LIMIT 1`,
            [actor.tenantId],
          );
      if (pRes.rowCount === 0) {
        throw new AppError(
          input.printerId ? 404 : 409,
          input.printerId ? 'PRINTER_NOT_FOUND' : 'NO_ACTIVE_PRINTER',
          input.printerId
            ? 'Target printer not found.'
            : 'Configure an active kitchen printer before queueing print jobs.',
        );
      }
      const p = pRes.rows[0];
      if (!p.is_active) {
        throw new AppError(409, 'PRINTER_INACTIVE', 'Target printer is inactive.');
      }

      const ktId = await this.ensureKitchenTicketTx(
        client,
        actor.tenantId,
        input.orderId,
        String(ord.order_number),
        ordStatus,
      );
      const ktRow = await client.query(
        `SELECT kot_number FROM kitchen_tickets WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [actor.tenantId, ktId],
      );
      const itemsRes = await client.query(
        `SELECT item_name_snapshot, variant_label_snapshot, addons_snapshot, quantity, notes
         FROM order_items
         WHERE tenant_id = $1 AND order_id = $2
         ORDER BY id ASC`,
        [actor.tenantId, input.orderId],
      );

      const paperWidthMm: 58 | 80 = Number(p.paper_width_mm) === 58 ? 58 : 80;
      const protocol = String(p.driver_protocol ?? 'ESCPOS') as PrinterDto['driverProtocol'];
      const printData = buildKitchenTicketPrintData({
        jobType: input.reprint ? 'KOT_REPRINT' : 'KOT',
        restaurantName: String(tRes.rows[0].display_name),
        orderNumber: String(ord.order_number),
        kotNumber: String(ktRow.rows[0]?.kot_number ?? buildKotNumber(String(ord.order_number))),
        tableCode: String(ord.table_code),
        tableDisplayName: String(ord.table_display_name),
        timeZone: tRes.rows[0].time_zone ? String(tRes.rows[0].time_zone) : null,
        locale: p.locale ? String(p.locale) : null,
        paperWidthMm,
        copies: Number(p.copies ?? 1),
        reprint: Boolean(input.reprint),
        items: itemsRes.rows.map((it) => {
          const addons = Array.isArray(it.addons_snapshot)
            ? (it.addons_snapshot as Array<{ name?: string }>)
                .map((a) => (typeof a?.name === 'string' ? a.name : ''))
                .filter(Boolean)
            : [];
          return {
            quantity: Number(it.quantity ?? 1),
            itemName: String(it.item_name_snapshot),
            variantLabel: it.variant_label_snapshot ? String(it.variant_label_snapshot) : null,
            addonNames: addons,
            notes: it.notes ? String(it.notes) : null,
          };
        }),
      });
      const encoded = getPrinterDriverAdapter(protocol).encode(printData);

      const ins = await client.query(
        `INSERT INTO print_jobs
           (tenant_id, printer_id, kitchen_ticket_id, order_id, idempotency_key, job_type,
            driver_protocol, paper_width_mm, ticket_text, ticket_payload, payload_escpos_base64,
            status, attempts, max_attempts, requested_by_membership_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, 'QUEUED', 0, 3, $12)
         ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
         RETURNING *`,
        [
          actor.tenantId,
          String(p.id),
          ktId,
          input.orderId,
          idempotencyKey,
          input.reprint ? 'KOT_REPRINT' : 'KOT',
          encoded.driverProtocol,
          paperWidthMm,
          encoded.ticketText,
          JSON.stringify(printData),
          encoded.payloadEscposBase64,
          actor.membershipId,
        ],
      );

      if (ins.rowCount === 0) {
        const replay = await client.query(
          `SELECT j.*, p.name AS printer_name, p.transport AS printer_transport, p.bridge_device_id
           FROM print_jobs j
           JOIN printers p ON p.tenant_id = j.tenant_id AND p.id = j.printer_id
           WHERE j.tenant_id = $1 AND j.idempotency_key = $2
           LIMIT 1`,
          [actor.tenantId, idempotencyKey],
        );
        return { job: this.mapPrintJobRow(replay.rows[0]), idempotentReplay: true };
      }

      const createdJob = this.mapPrintJobRow({
        ...ins.rows[0],
        printer_name: p.name,
        printer_transport: p.transport,
        bridge_device_id: p.bridge_device_id,
      });

      await insertAuditTx(client, {
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: input.reprint ? 'PRINT_JOB_REPRINTED' : 'PRINT_JOB_ENQUEUED',
        entityType: 'print_job',
        entityId: createdJob.id,
        metadata: {
          orderId: input.orderId,
          orderNumber: String(ord.order_number),
          printerId: String(p.id),
          jobType: createdJob.jobType,
          idempotencyKey,
          reason: input.reason ?? null,
        },
        requestId: actor.requestId,
      });

      return { job: createdJob, idempotentReplay: false };
    });
  }

  async tryAutoEnqueueKitchenPrintJobOnAccept(
    actor: ActorContext,
    orderId: string,
  ): Promise<PrintJobDto | null> {
    const defaultPrinterId = await withTenantTx(actor.tenantId, async (client) => {
      const res = await client.query(
        `SELECT id FROM printers
         WHERE tenant_id = $1 AND is_active = true AND is_default_kitchen = true
         LIMIT 1`,
        [actor.tenantId],
      );
      return res.rowCount && res.rowCount > 0 ? String(res.rows[0].id) : null;
    });
    if (!defaultPrinterId) return null;
    const { job } = await this.enqueueKitchenPrintJob(actor, {
      orderId,
      printerId: defaultPrinterId,
      idempotencyKey: `kot-auto:${orderId}`,
      reprint: false,
      reason: 'Auto-queued on KDS ACCEPT',
    });
    return job;
  }

  async listPrintJobs(actor: ActorContext, options?: PrintJobListOptions): Promise<PrintJobDto[]> {
    return withTenantTx(actor.tenantId, async (client) => {
      const params: unknown[] = [actor.tenantId];
      const clauses = ['j.tenant_id = $1'];
      if (options?.status) {
        params.push(options.status);
        clauses.push(`j.status = $${params.length}`);
      }
      if (options?.printerId) {
        params.push(options.printerId);
        clauses.push(`j.printer_id = $${params.length}`);
      }
      if (options?.orderId) {
        params.push(options.orderId);
        clauses.push(`j.order_id = $${params.length}`);
      }
      params.push(Math.min(Math.max(options?.limit ?? 50, 1), 100));
      const res = await client.query(
        `SELECT j.*, p.name AS printer_name, p.transport AS printer_transport, p.bridge_device_id
         FROM print_jobs j
         JOIN printers p ON p.tenant_id = j.tenant_id AND p.id = j.printer_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY j.created_at DESC
         LIMIT $${params.length}`,
        params,
      );
      return res.rows.map((r) => this.mapPrintJobRow(r));
    });
  }

  async getPrintJobById(actor: ActorContext, jobId: string): Promise<PrintJobDto> {
    return withTenantTx(actor.tenantId, async (client) => {
      const res = await client.query(
        `SELECT j.*, p.name AS printer_name, p.transport AS printer_transport, p.bridge_device_id
         FROM print_jobs j
         JOIN printers p ON p.tenant_id = j.tenant_id AND p.id = j.printer_id
         WHERE j.tenant_id = $1 AND j.id = $2
         LIMIT 1`,
        [actor.tenantId, jobId],
      );
      if (res.rowCount === 0) throw new AppError(404, 'PRINT_JOB_NOT_FOUND', 'Print job not found.');
      return this.mapPrintJobRow(res.rows[0]);
    });
  }

  async retryPrintJob(actor: ActorContext, jobId: string): Promise<PrintJobDto> {
    return withTenantTx(actor.tenantId, async (client) => {
      const curRes = await client.query(
        `SELECT * FROM print_jobs WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [actor.tenantId, jobId],
      );
      if (curRes.rowCount === 0) {
        throw new AppError(404, 'PRINT_JOB_NOT_FOUND', 'Print job not found.');
      }
      const cur = curRes.rows[0];
      if (String(cur.status) !== 'FAILED') {
        throw new AppError(
          409,
          'PRINT_JOB_NOT_RETRYABLE',
          `Only FAILED print jobs can be retried (current status: ${String(cur.status)}).`,
        );
      }
      const attempts = Number(cur.attempts ?? 0);
      const maxAttempts = Number(cur.max_attempts ?? 3);
      if (attempts >= maxAttempts) {
        throw new AppError(
          409,
          'PRINT_MAX_ATTEMPTS_EXCEEDED',
          'Maximum automatic/manual retry attempts reached. Use Reprint to issue a new ticket.',
        );
      }
      await client.query(
        `UPDATE print_jobs
         SET status = 'QUEUED', next_retry_at = NULL, updated_at = now()
         WHERE tenant_id = $1 AND id = $2`,
        [actor.tenantId, jobId],
      );
      await insertAuditTx(client, {
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'PRINT_JOB_RETRY_QUEUED',
        entityType: 'print_job',
        entityId: jobId,
        metadata: { attempts, maxAttempts },
        requestId: actor.requestId,
      });
      const reloaded = await client.query(
        `SELECT j.*, p.name AS printer_name, p.transport AS printer_transport, p.bridge_device_id
         FROM print_jobs j
         JOIN printers p ON p.tenant_id = j.tenant_id AND p.id = j.printer_id
         WHERE j.tenant_id = $1 AND j.id = $2`,
        [actor.tenantId, jobId],
      );
      return this.mapPrintJobRow(reloaded.rows[0]);
    });
  }

  async cancelPrintJob(actor: ActorContext, jobId: string, reason?: string): Promise<PrintJobDto> {
    return withTenantTx(actor.tenantId, async (client) => {
      const curRes = await client.query(
        `SELECT status FROM print_jobs WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [actor.tenantId, jobId],
      );
      if (curRes.rowCount === 0) {
        throw new AppError(404, 'PRINT_JOB_NOT_FOUND', 'Print job not found.');
      }
      const status = String(curRes.rows[0].status);
      if (status !== 'QUEUED' && status !== 'FAILED') {
        throw new AppError(
          409,
          'PRINT_JOB_NOT_CANCELLABLE',
          `Print job in status ${status} cannot be cancelled.`,
        );
      }
      await client.query(
        `UPDATE print_jobs
         SET status = 'CANCELLED', cancelled_at = now(), next_retry_at = NULL, updated_at = now()
         WHERE tenant_id = $1 AND id = $2`,
        [actor.tenantId, jobId],
      );
      await insertAuditTx(client, {
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'PRINT_JOB_CANCELLED',
        entityType: 'print_job',
        entityId: jobId,
        metadata: { reason: reason ?? null },
        requestId: actor.requestId,
      });
      const reloaded = await client.query(
        `SELECT j.*, p.name AS printer_name, p.transport AS printer_transport, p.bridge_device_id
         FROM print_jobs j
         JOIN printers p ON p.tenant_id = j.tenant_id AND p.id = j.printer_id
         WHERE j.tenant_id = $1 AND j.id = $2`,
        [actor.tenantId, jobId],
      );
      return this.mapPrintJobRow(reloaded.rows[0]);
    });
  }

  async reportBridgeHealth(
    bridge: AuthenticatedPrintBridgeContext,
    report: BridgeHealthReportInput,
  ): Promise<PrintBridgeDeviceDto> {
    return withTenantTx(bridge.tenantId, async (client) => {
      const devRes = await client.query(
        `UPDATE print_bridge_devices
         SET last_seen_at = now(),
             health_status = $3,
             agent_version = COALESCE($4, agent_version),
             health_details = COALESCE($5::jsonb, health_details),
             updated_at = now()
         WHERE tenant_id = $1 AND id = $2 AND revoked_at IS NULL
         RETURNING id, tenant_id, device_name, os_platform, token_prefix, token_expires_at,
                   token_rotated_at, agent_version, health_status, health_details, last_seen_at,
                   revoked_at, created_at, updated_at`,
        [
          bridge.tenantId,
          bridge.deviceId,
          report.status,
          report.agentVersion ?? null,
          report.details ? JSON.stringify(report.details) : null,
        ],
      );
      if (devRes.rowCount === 0) {
        throw new AppError(401, 'BRIDGE_TOKEN_INVALID', 'Print bridge device is not active.');
      }
      if (report.printers) {
        for (const ph of report.printers) {
          const cleanErr = ph.errorMessage ? sanitizePrintErrorMessage(ph.errorMessage) : null;
          await client.query(
            `UPDATE printers
             SET health_status = $4,
                 last_health_at = now(),
                 last_error = $5,
                 updated_at = now()
             WHERE tenant_id = $1 AND bridge_device_id = $2 AND id = $3`,
            [bridge.tenantId, bridge.deviceId, ph.printerId, ph.status, cleanErr],
          );
        }
      }
      return this.mapBridgeRow(devRes.rows[0]);
    });
  }

  async claimPrintJobsForDevice(
    bridge: AuthenticatedPrintBridgeContext,
    maxJobs: number,
  ): Promise<ClaimedPrintJobDto[]> {
    const limit = Math.min(Math.max(Math.trunc(maxJobs || 5), 1), 10);
    return withTenantTx(bridge.tenantId, async (client) => {
      const devUpd = await client.query(
        `UPDATE print_bridge_devices
         SET last_seen_at = now(),
             health_status = CASE WHEN health_status IN ('UNKNOWN','OFFLINE') THEN 'ONLINE' ELSE health_status END,
             updated_at = now()
         WHERE tenant_id = $1 AND id = $2 AND revoked_at IS NULL
         RETURNING id`,
        [bridge.tenantId, bridge.deviceId],
      );
      if (devUpd.rowCount === 0) {
        throw new AppError(401, 'BRIDGE_TOKEN_INVALID', 'Print bridge device is not active.');
      }

      // Atomic FOR UPDATE SKIP LOCKED claim guarantees multiple bridge polls never double-claim the same job.
      const candidates = await client.query(
        `SELECT j.id
         FROM print_jobs j
         JOIN printers p ON p.tenant_id = j.tenant_id AND p.id = j.printer_id
         WHERE j.tenant_id = $1
           AND p.bridge_device_id = $2
           AND p.is_active = true
           AND j.status = 'QUEUED'
           AND j.attempts < j.max_attempts
           AND (j.next_retry_at IS NULL OR j.next_retry_at <= now())
         ORDER BY j.created_at ASC
         LIMIT $3
         FOR UPDATE OF j SKIP LOCKED`,
        [bridge.tenantId, bridge.deviceId, limit],
      );
      if (candidates.rowCount === 0) return [];
      const ids = candidates.rows.map((r) => String(r.id));

      const upd = await client.query(
        `UPDATE print_jobs j
         SET status = 'PROCESSING',
             attempts = j.attempts + 1,
             claimed_at = now(),
             processing_started_at = now(),
             next_retry_at = NULL,
             updated_at = now()
         FROM printers p
         WHERE j.tenant_id = $1
           AND j.id = ANY($2::uuid[])
           AND p.tenant_id = j.tenant_id
           AND p.id = j.printer_id
         RETURNING j.id, j.printer_id, p.name AS printer_name, p.transport, p.endpoint_hint,
                   j.driver_protocol, j.paper_width_mm, p.copies, j.job_type, j.idempotency_key,
                   j.attempts, j.max_attempts, j.payload_escpos_base64, j.ticket_text,
                   j.ticket_payload, j.processing_started_at`,
        [bridge.tenantId, ids],
      );

      return upd.rows.map((r) => ({
        id: String(r.id),
        printerId: String(r.printer_id),
        printerName: String(r.printer_name),
        transport: String(r.transport) as ClaimedPrintJobDto['transport'],
        endpointHint: String(r.endpoint_hint),
        driverProtocol: String(r.driver_protocol ?? 'ESCPOS') as ClaimedPrintJobDto['driverProtocol'],
        paperWidthMm: Number(r.paper_width_mm) === 58 ? 58 : 80,
        copies: Number(r.copies ?? 1),
        jobType: String(r.job_type ?? 'KOT') as ClaimedPrintJobDto['jobType'],
        idempotencyKey: String(r.idempotency_key),
        attempts: Number(r.attempts),
        maxAttempts: Number(r.max_attempts),
        payloadEscposBase64: String(r.payload_escpos_base64),
        ticketText: r.ticket_text ? String(r.ticket_text) : null,
        ticketPayload: (r.ticket_payload as Partial<KitchenTicketPrintData>) ?? {},
        processingStartedAt: new Date(r.processing_started_at as string).toISOString(),
      }));
    });
  }

  async acknowledgePrintJob(
    bridge: AuthenticatedPrintBridgeContext,
    jobId: string,
    ack: PrintJobAckInput,
  ): Promise<PrintJobDto> {
    return withTenantTx(bridge.tenantId, async (client) => {
      const curRes = await client.query(
        `SELECT j.*, p.name AS printer_name, p.transport AS printer_transport, p.bridge_device_id
         FROM print_jobs j
         JOIN printers p ON p.tenant_id = j.tenant_id AND p.id = j.printer_id
         WHERE j.tenant_id = $1 AND j.id = $2
         FOR UPDATE OF j`,
        [bridge.tenantId, jobId],
      );
      if (curRes.rowCount === 0) {
        throw new AppError(404, 'PRINT_JOB_NOT_FOUND', 'Print job not found.');
      }
      const cur = curRes.rows[0];
      if (String(cur.bridge_device_id) !== bridge.deviceId) {
        throw new AppError(404, 'PRINT_JOB_NOT_FOUND', 'Print job not assigned to this bridge device.');
      }
      const status = String(cur.status);
      if (status === 'CANCELLED') {
        throw new AppError(409, 'PRINT_JOB_CANCELLED', 'Cancelled print jobs cannot be acknowledged.');
      }
      if (status === 'PRINTED' && ack.outcome === 'PRINTED') {
        return this.mapPrintJobRow(cur);
      }

      if (ack.outcome === 'PRINTED') {
        const upd = await client.query(
          `UPDATE print_jobs
           SET status = 'PRINTED',
               printed_at = now(),
               last_error = NULL,
               next_retry_at = NULL,
               acknowledged_by_device_id = $3,
               updated_at = now()
           WHERE tenant_id = $1 AND id = $2
           RETURNING *`,
          [bridge.tenantId, jobId, bridge.deviceId],
        );
        await insertAuditTx(client, {
          tenantId: bridge.tenantId,
          actorUserId: null,
          actorRole: 'PRINT_BRIDGE',
          action: 'PRINT_JOB_PRINTED',
          entityType: 'print_job',
          entityId: jobId,
          metadata: {
            printerId: String(cur.printer_id),
            deviceId: bridge.deviceId,
            attempts: Number(cur.attempts ?? 0),
            driverStatus: ack.driverStatus ?? null,
          },
          requestId: bridge.requestId,
        });
        return this.mapPrintJobRow({
          ...upd.rows[0],
          printer_name: cur.printer_name,
          printer_transport: cur.printer_transport,
          bridge_device_id: cur.bridge_device_id,
        });
      }

      const attempts = Number(cur.attempts ?? 0);
      const maxAttempts = Number(cur.max_attempts ?? 3);
      const sanitized = sanitizePrintErrorMessage(ack.errorMessage);
      const canRetry = ack.retryable !== false && attempts < maxAttempts;
      const backoffSec = Math.min(300, 15 * 2 ** Math.max(0, attempts - 1));
      const nextRetryIso = canRetry ? new Date(Date.now() + backoffSec * 1000).toISOString() : null;

      const upd = await client.query(
        `UPDATE print_jobs
         SET status = 'FAILED',
             failed_at = now(),
             last_error = $3,
             next_retry_at = $4,
             acknowledged_by_device_id = $5,
             updated_at = now()
         WHERE tenant_id = $1 AND id = $2
         RETURNING *`,
        [bridge.tenantId, jobId, sanitized, nextRetryIso, bridge.deviceId],
      );
      await insertAuditTx(client, {
        tenantId: bridge.tenantId,
        actorUserId: null,
        actorRole: 'PRINT_BRIDGE',
        action: 'PRINT_JOB_FAILED',
        entityType: 'print_job',
        entityId: jobId,
        metadata: {
          printerId: String(cur.printer_id),
          deviceId: bridge.deviceId,
          attempts,
          maxAttempts,
          errorMessage: sanitized,
          retryable: canRetry,
        },
        requestId: bridge.requestId,
      });
      return this.mapPrintJobRow({
        ...upd.rows[0],
        printer_name: cur.printer_name,
        printer_transport: cur.printer_transport,
        bridge_device_id: cur.bridge_device_id,
      });
    });
  }

  async listAuditLogs(actor: ActorContext, limit = 50): Promise<AuditLogDto[]> {
    return withTenantTx(actor.tenantId, async (client) => {
      const res = await client.query(
        `SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT $1`,
        [Math.min(Math.max(limit, 1), 200)],
      );
      return res.rows.map((r) => ({
        id: String(r.id),
        tenantId: r.tenant_id ? String(r.tenant_id) : null,
        actorUserId: r.actor_user_id ? String(r.actor_user_id) : null,
        actorRole: r.actor_role ? String(r.actor_role) : null,
        action: String(r.action),
        entityType: String(r.entity_type),
        entityId: r.entity_id ? String(r.entity_id) : null,
        metadata: (r.metadata as Record<string, unknown>) ?? {},
        requestId: r.request_id ? String(r.request_id) : null,
        createdAt: new Date(r.created_at as string).toISOString(),
      }));
    });
  }
}
