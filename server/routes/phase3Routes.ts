import { Router } from 'express';
import { env } from '../config/env.ts';
import {
  clearSessionCookies,
  createRequireAuth,
  isAllowedOriginHeader,
  issueSessionCookies,
  REFRESH_TOKEN_TTL_MS,
  requireAnyPermission,
  SESSION_TTL_MS,
  setAuthCookies,
} from '../middleware/authContext.ts';
import { REFRESH_COOKIE_NAME } from '../middleware/csrf.ts';
import { AppError } from '../middleware/errorHandler.ts';
import { createRateLimiter } from '../middleware/security.ts';
import { generateOpaqueToken, sha256Hex } from '../modules/security/crypto.ts';
import {
  consumeDummyPasswordVerification,
  hashPassword,
  verifyPassword,
} from '../modules/security/password.ts';
import type { CatalogStore, SessionRecord } from '../modules/catalog/store.ts';
import { ROLE_PERMISSION_MATRIX } from '../../shared/constants/domain.ts';
import type { ActiveSessionDto, ApiSuccessEnvelope } from '../../shared/types/contracts.ts';
import {
  acceptInviteSchema,
  changePasswordSchema,
  forgotPasswordSchema,
  inviteStaffSchema,
  loginSchema,
  resetPasswordSchema,
  updateStaffRoleSchema,
  updateStaffStatusSchema,
  uuidSchema,
} from '../../shared/validation/schemas.ts';

const MAX_FAILED_LOGINS = 5;
const LOCKOUT_DURATION_MS = 15 * 60 * 1000;
const PASSWORD_RESET_TTL_MS = 30 * 60 * 1000;

function ok<T>(requestId: string, data: T): ApiSuccessEnvelope<T> {
  return {
    data,
    meta: {
      requestId,
      timestamp: new Date().toISOString(),
    },
  };
}

function toActiveSessionDto(
  session: SessionRecord,
  csrfToken: string,
  persistenceMode: CatalogStore['mode'],
): ActiveSessionDto {
  return {
    sessionId: session.id,
    userId: session.userId,
    userEmail: session.userEmail,
    userName: session.userName,
    membershipId: session.membershipId,
    tenantId: session.tenantId,
    tenantSlug: session.tenantSlug,
    role: session.role,
    permissions: ROLE_PERMISSION_MATRIX[session.role],
    csrfToken,
    persistenceMode,
    expiresAt: session.expiresAt,
  };
}

export interface Phase3RouterOptions {
  loginMaxRequests?: number;
  resetMaxRequests?: number;
  refreshMaxRequests?: number;
  inviteMaxRequests?: number;
}

export function createPhase3Router(store: CatalogStore, options: Phase3RouterOptions = {}) {
  const router = Router();
  const requireAuth = createRequireAuth(store);

  const loginLimiter = createRateLimiter({
    namespace: 'auth-login-change-password',
    windowMs: 60_000,
    maxRequests: options.loginMaxRequests ?? 15,
  });
  const resetLimiter = createRateLimiter({
    namespace: 'auth-password-reset',
    windowMs: 60_000,
    maxRequests: options.resetMaxRequests ?? 10,
  });
  const refreshLimiter = createRateLimiter({
    namespace: 'auth-refresh',
    windowMs: 60_000,
    maxRequests: options.refreshMaxRequests ?? 30,
  });
  const invitePublicLimiter = createRateLimiter({
    namespace: 'public-invites',
    windowMs: 60_000,
    maxRequests: options.inviteMaxRequests ?? 20,
  });

  // ---------------------------------------------------------------------------
  // A. Password Authentication with Timing-Safe Check & Account Lockout
  // ---------------------------------------------------------------------------
  router.post('/auth/login', loginLimiter, async (req, res, next) => {
    try {
      if (!isAllowedOriginHeader(req)) {
        throw new AppError(403, 'INVALID_ORIGIN', 'Request origin is not permitted.');
      }
      const parsed = loginSchema.parse(req.body);
      const email = parsed.email.toLowerCase();
      const user = await store.findAuthUserByEmail(email);

      if (!user || !user.isActive) {
        await consumeDummyPasswordVerification(parsed.password);
        throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password.');
      }

      if (user.lockedUntil && new Date(user.lockedUntil).getTime() > Date.now()) {
        throw new AppError(
          423,
          'ACCOUNT_LOCKED',
          'Too many failed sign-in attempts. Please wait 15 minutes or reset your password.',
        );
      }

      const valid = await verifyPassword(parsed.password, user.passwordHash);
      if (!valid) {
        const { lockedUntil } = await store.recordLoginFailure(
          user.id,
          MAX_FAILED_LOGINS,
          LOCKOUT_DURATION_MS,
        );
        if (lockedUntil && new Date(lockedUntil).getTime() > Date.now()) {
          const mem = await store.findActiveMembershipForLogin(user.id, parsed.tenantSlug);
          if (mem) {
            await store.appendAuditLog({
              tenantId: mem.tenantId,
              actorUserId: user.id,
              actorRole: mem.role,
              action: 'ACCOUNT_LOCKED',
              entityType: 'user',
              entityId: user.id,
              metadata: { reason: 'max_failed_login_attempts' },
              requestId: req.requestId,
            });
          }
          throw new AppError(
            423,
            'ACCOUNT_LOCKED',
            'Too many failed sign-in attempts. Account temporarily locked for 15 minutes.',
          );
        }
        throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password.');
      }

      const membership = await store.findActiveMembershipForLogin(user.id, parsed.tenantSlug);
      if (!membership) {
        throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password.');
      }

      await store.recordLoginSuccess(user.id);
      const { session, csrfToken } = await issueSessionCookies(req, res, store, {
        userId: user.id,
        tenantId: membership.tenantId,
        role: membership.role,
      });

      await store.appendAuditLog({
        tenantId: membership.tenantId,
        actorUserId: user.id,
        actorRole: membership.role,
        action: 'USER_LOGIN',
        entityType: 'session',
        entityId: session.id,
        metadata: { tenantSlug: membership.tenantSlug },
        requestId: req.requestId,
      });

      res.json(ok(req.requestId, toActiveSessionDto(session, csrfToken, store.mode)));
    } catch (err) {
      next(err);
    }
  });

  // ---------------------------------------------------------------------------
  // B. Rotating Refresh Tokens with Family-Level Reuse Detection
  // ---------------------------------------------------------------------------
  router.post('/auth/refresh', refreshLimiter, async (req, res, next) => {
    try {
      if (!isAllowedOriginHeader(req)) {
        throw new AppError(403, 'INVALID_ORIGIN', 'Request origin is not permitted.');
      }
      const rawRefresh = req.cookies?.[REFRESH_COOKIE_NAME];
      if (typeof rawRefresh !== 'string' || rawRefresh.length < 24) {
        clearSessionCookies(req, res);
        throw new AppError(401, 'REFRESH_TOKEN_MISSING', 'Refresh token missing. Please sign in again.');
      }

      const newRawAccess = generateOpaqueToken(32);
      const newRawRefresh = generateOpaqueToken(48);
      const newRawCsrf = generateOpaqueToken(32);

      const result = await store.rotateRefreshToken({
        presentedRefreshHash: sha256Hex(rawRefresh),
        newRefreshHash: sha256Hex(newRawRefresh),
        newRefreshExpiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
        newAccessTokenHash: sha256Hex(newRawAccess),
        newCsrfTokenHash: sha256Hex(newRawCsrf),
        newAccessExpiresAt: new Date(Date.now() + SESSION_TTL_MS),
        requestId: req.requestId,
      });

      if (result.status !== 'rotated') {
        clearSessionCookies(req, res);
        if (result.status === 'reused') {
          throw new AppError(
            401,
            'REFRESH_TOKEN_REUSED',
            'Session revoked due to refresh-token reuse detection. Please sign in again.',
          );
        }
        throw new AppError(
          401,
          'REFRESH_TOKEN_INVALID',
          'Refresh token expired or invalid. Please sign in again.',
        );
      }

      setAuthCookies(req, res, {
        rawSessionToken: newRawAccess,
        rawRefreshToken: newRawRefresh,
        rawCsrfToken: newRawCsrf,
      });

      res.json(ok(req.requestId, toActiveSessionDto(result.session, newRawCsrf, store.mode)));
    } catch (err) {
      next(err);
    }
  });

  // ---------------------------------------------------------------------------
  // C. Password Reset & Authenticated Password Change
  // ---------------------------------------------------------------------------
  router.post('/auth/forgot-password', resetLimiter, async (req, res, next) => {
    try {
      if (!isAllowedOriginHeader(req)) {
        throw new AppError(403, 'INVALID_ORIGIN', 'Request origin is not permitted.');
      }
      const parsed = forgotPasswordSchema.parse(req.body);
      const user = await store.findAuthUserByEmail(parsed.email.toLowerCase());
      let devPreviewToken: string | undefined;

      if (user && user.isActive) {
        const rawToken = generateOpaqueToken(32);
        await store.createPasswordResetToken({
          userId: user.id,
          tokenHash: sha256Hex(rawToken),
          expiresAt: new Date(Date.now() + PASSWORD_RESET_TTL_MS),
        });
        // Never expose reset tokens in production (real email provider plugs in here in production).
        if (!env.isProduction) {
          devPreviewToken = rawToken;
        }
      }

      res.json(
        ok(req.requestId, {
          accepted: true,
          message:
            'If an active account matches that email, a one-time password reset link has been prepared.',
          ...(devPreviewToken ? { devPreviewToken } : {}),
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  router.post('/auth/reset-password', resetLimiter, async (req, res, next) => {
    try {
      if (!isAllowedOriginHeader(req)) {
        throw new AppError(403, 'INVALID_ORIGIN', 'Request origin is not permitted.');
      }
      const parsed = resetPasswordSchema.parse(req.body);
      const newPasswordHash = await hashPassword(parsed.newPassword);
      const updated = await store.consumePasswordResetAndUpdateHash({
        tokenHash: sha256Hex(parsed.token),
        newPasswordHash,
        requestId: req.requestId,
      });
      if (!updated) {
        throw new AppError(
          400,
          'RESET_TOKEN_INVALID',
          'Password reset token is invalid, expired, or already used.',
        );
      }
      clearSessionCookies(req, res);
      res.json(
        ok(req.requestId, {
          reset: true,
          message: 'Password updated and all previous sessions revoked. Please sign in again.',
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  router.post('/auth/change-password', loginLimiter, requireAuth, async (req, res, next) => {
    try {
      const parsed = changePasswordSchema.parse(req.body);
      const user = await store.findAuthUserById(req.actor!.userId);
      if (!user) {
        throw new AppError(404, 'USER_NOT_FOUND', 'Account not found.');
      }
      const valid = await verifyPassword(parsed.currentPassword, user.passwordHash);
      if (!valid) {
        throw new AppError(401, 'INVALID_CURRENT_PASSWORD', 'Current password is incorrect.');
      }
      const newPasswordHash = await hashPassword(parsed.newPassword);
      await store.updateUserPassword({
        actor: req.actor!,
        newPasswordHash,
        currentSessionId: req.authSession!.id,
      });
      res.json(
        ok(req.requestId, {
          updated: true,
          message: 'Password updated and other device sessions have been revoked.',
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  // ---------------------------------------------------------------------------
  // D. Server-Side Session Management & Global Revocation
  // ---------------------------------------------------------------------------
  router.get('/auth/sessions', requireAuth, async (req, res, next) => {
    try {
      const sessions = await store.listUserSessions(req.actor!, req.authSession!.id);
      res.json(ok(req.requestId, sessions));
    } catch (err) {
      next(err);
    }
  });

  router.delete('/auth/sessions/:sessionId', requireAuth, async (req, res, next) => {
    try {
      const sessionId = uuidSchema.parse(req.params.sessionId);
      const revoked = await store.revokeSessionById(req.actor!, sessionId, 'manual_revoke');
      if (!revoked) {
        throw new AppError(404, 'SESSION_NOT_FOUND', 'Active session not found.');
      }
      if (sessionId === req.authSession!.id) {
        clearSessionCookies(req, res);
      }
      res.json(ok(req.requestId, { revoked: true, signedOutCurrent: sessionId === req.authSession!.id }));
    } catch (err) {
      next(err);
    }
  });

  router.post('/auth/logout-all', requireAuth, async (req, res, next) => {
    try {
      const count = await store.revokeAllUserSessions(req.actor!.userId, 'logout_all', {
        tenantId: req.actor!.tenantId,
      });
      await store.appendAuditLog({
        tenantId: req.actor!.tenantId,
        actorUserId: req.actor!.userId,
        actorRole: req.actor!.role,
        action: 'LOGOUT_ALL_DEVICES',
        entityType: 'user',
        entityId: req.actor!.userId,
        metadata: { revokedSessions: count },
        requestId: req.requestId,
      });
      clearSessionCookies(req, res);
      res.json(ok(req.requestId, { revokedSessions: count }));
    } catch (err) {
      next(err);
    }
  });

  // ---------------------------------------------------------------------------
  // E. Staff Management & Secure Invitations (Strict Tenant Isolation!)
  // ---------------------------------------------------------------------------
  router.get(
    '/staff',
    requireAuth,
    requireAnyPermission('staff:manage'),
    async (req, res, next) => {
      try {
        const [members, invites] = await Promise.all([
          store.listStaffMembers(req.actor!),
          store.listStaffInvites(req.actor!),
        ]);
        res.json(ok(req.requestId, { members, invites }));
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/staff/invites',
    requireAuth,
    requireAnyPermission('staff:manage'),
    async (req, res, next) => {
      try {
        const parsed = inviteStaffSchema.parse(req.body);
        const rawInviteToken = generateOpaqueToken(32);
        const expiresAt = new Date(Date.now() + parsed.expiresInHours * 60 * 60 * 1000);
        const invite = await store.createStaffInvite(req.actor!, {
          email: parsed.email,
          fullName: parsed.fullName,
          role: parsed.role as Exclude<typeof parsed.role, 'SUPER_ADMIN'>,
          tokenHash: sha256Hex(rawInviteToken),
          expiresAt,
        });
        const invitePath = `/accept-invite/${encodeURIComponent(rawInviteToken)}`;
        res.status(201).json(
          ok(req.requestId, {
            invite,
            invitePath,
            ...(env.isProduction ? {} : { devInviteToken: rawInviteToken }),
          }),
        );
      } catch (err) {
        next(err);
      }
    },
  );

  router.delete(
    '/staff/invites/:inviteId',
    requireAuth,
    requireAnyPermission('staff:manage'),
    async (req, res, next) => {
      try {
        const inviteId = uuidSchema.parse(req.params.inviteId);
        const invite = await store.revokeStaffInvite(req.actor!, inviteId);
        res.json(ok(req.requestId, invite));
      } catch (err) {
        next(err);
      }
    },
  );

  router.get('/public/invites/:token', invitePublicLimiter, async (req, res, next) => {
    try {
      const token = String(req.params.token ?? '').trim();
      if (token.length < 24 || token.length > 128) {
        throw new AppError(404, 'INVITE_INVALID', 'This invitation link is invalid or expired.');
      }
      const preview = await store.getPublicInvitePreview(sha256Hex(token));
      if (!preview) {
        throw new AppError(404, 'INVITE_INVALID', 'This invitation link is invalid or expired.');
      }
      res.json(ok(req.requestId, preview));
    } catch (err) {
      next(err);
    }
  });

  router.post('/auth/accept-invite', invitePublicLimiter, async (req, res, next) => {
    try {
      if (!isAllowedOriginHeader(req)) {
        throw new AppError(403, 'INVALID_ORIGIN', 'Request origin is not permitted.');
      }
      const parsed = acceptInviteSchema.parse(req.body);
      const passwordHash = await hashPassword(parsed.password);
      const accepted = await store.acceptStaffInvite({
        tokenHash: sha256Hex(parsed.token),
        fullName: parsed.fullName,
        passwordHash,
        requestId: req.requestId,
      });

      const { session, csrfToken } = await issueSessionCookies(req, res, store, {
        userId: accepted.userId,
        tenantId: accepted.tenantId,
        role: accepted.role,
      });

      res.status(201).json(ok(req.requestId, toActiveSessionDto(session, csrfToken, store.mode)));
    } catch (err) {
      next(err);
    }
  });

  router.patch(
    '/staff/:membershipId/role',
    requireAuth,
    requireAnyPermission('staff:manage'),
    async (req, res, next) => {
      try {
        const membershipId = uuidSchema.parse(req.params.membershipId);
        const parsed = updateStaffRoleSchema.parse(req.body);
        const member = await store.updateStaffRole(
          req.actor!,
          membershipId,
          parsed.role as Exclude<typeof parsed.role, 'SUPER_ADMIN'>,
        );
        res.json(ok(req.requestId, member));
      } catch (err) {
        next(err);
      }
    },
  );

  router.patch(
    '/staff/:membershipId/status',
    requireAuth,
    requireAnyPermission('staff:manage'),
    async (req, res, next) => {
      try {
        const membershipId = uuidSchema.parse(req.params.membershipId);
        const parsed = updateStaffStatusSchema.parse(req.body);
        const member = await store.setStaffActiveStatus(req.actor!, membershipId, parsed.isActive);
        res.json(ok(req.requestId, member));
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
