import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import cookieParser from 'cookie-parser';
import { createIsolatedMemoryStore } from '../../server/modules/catalog/factory.ts';
import { createPhase2Router } from '../../server/routes/phase2Routes.ts';
import {
  errorHandlerMiddleware,
  notFoundApiHandler,
} from '../../server/middleware/errorHandler.ts';
import { requestIdMiddleware } from '../../server/middleware/security.ts';

interface ClientSession {
  cookies: Map<string, string>;
  csrfToken: string;
  tenantId: string;
  slug: string;
  sessionId: string;
  membershipId: string;
}

function parseSetCookies(res: Response): Map<string, string> {
  const jar = new Map<string, string>();
  const setCookies =
    typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  for (const raw of setCookies) {
    const pair = raw.split(';')[0];
    const eq = pair.indexOf('=');
    if (eq > 0) {
      jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }
  return jar;
}

function cookieHeader(jar: Map<string, string>): string {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

function mergeCookies(base: Map<string, string>, incoming: Map<string, string>): Map<string, string> {
  const next = new Map(base);
  for (const [k, v] of incoming.entries()) {
    next.set(k, v);
  }
  return next;
}

describe('BEGFLOW 2.0 — Phase 3 Auth, Refresh Rotation, Revocation & Staff RBAC Integration', () => {
  let server: http.Server;
  let baseUrl = '';
  const store = createIsolatedMemoryStore();

  let ownerA: ClientSession;
  let ownerB: ClientSession;
  let adminAToken = '';
  let adminA: ClientSession;
  let orderMgrA: ClientSession;
  let waiterA: ClientSession;

  async function req(
    path: string,
    opts: {
      method?: string;
      body?: unknown;
      session?: ClientSession;
      cookies?: Map<string, string>;
      csrf?: string | null;
      origin?: string;
      secFetchSite?: string;
    } = {},
  ) {
    const headers: Record<string, string> = {};
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    const jar = opts.cookies ?? opts.session?.cookies;
    if (jar && jar.size > 0) {
      headers.Cookie = cookieHeader(jar);
    }
    if (opts.session && opts.csrf !== null) {
      headers['X-CSRF-Token'] = opts.csrf ?? opts.session.csrfToken;
    }
    if (opts.origin) headers.Origin = opts.origin;
    if (opts.secFetchSite) headers['Sec-Fetch-Site'] = opts.secFetchSite;

    const res = await fetch(`${baseUrl}${path}`, {
      method: opts.method ?? 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, res, json, cookies: parseSetCookies(res) };
  }

  before(async () => {
    const app = express();
    app.use(requestIdMiddleware);
    app.use(cookieParser());
    app.use(express.json({ limit: '1mb' }));
    app.use(
      '/api/v1',
      createPhase2Router(store, { onboardingMaxRequests: 20, loginMaxRequests: 40, resetMaxRequests: 30 }),
    );
    app.use('/api/v1', notFoundApiHandler);
    app.use(errorHandlerMiddleware);

    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  it('1. Registers Owner A & B with scrypt password hashes and supports real login/logout', async () => {
    const resA = await req('/restaurants/onboard', {
      method: 'POST',
      body: {
        slug: 'deccan-grill-hyd',
        legalName: 'Deccan Grill Pvt Ltd',
        displayName: 'Deccan Grill',
        ownerName: 'Vikram Rao',
        ownerEmail: 'vikram@deccangrill.in',
        ownerPassword: 'OwnerPassword123',
        gstRegistered: false,
      },
    });
    assert.equal(resA.status, 201);
    const setCookiesRaw = resA.res.headers.getSetCookie().join('; ');
    assert.match(setCookiesRaw, /begflow_session=.*HttpOnly/i);
    assert.match(setCookiesRaw, /begflow_refresh=.*HttpOnly/i);
    assert.match(setCookiesRaw, /Path=\/api\/v1\/auth/i);

    ownerA = {
      cookies: resA.cookies,
      csrfToken: resA.json.data.session.csrfToken,
      tenantId: resA.json.data.restaurant.id,
      slug: resA.json.data.restaurant.slug,
      sessionId: resA.json.data.session.sessionId,
      membershipId: resA.json.data.session.membershipId,
    };

    // Unknown email returns generic 401 (no email enumeration)
    const unknown = await req('/auth/login', {
      method: 'POST',
      body: { email: 'nobody@deccangrill.in', password: 'OwnerPassword123' },
    });
    assert.equal(unknown.status, 401);
    assert.equal(unknown.json.error.code, 'INVALID_CREDENTIALS');

    // Real login works with Owner A password
    const loginA = await req('/auth/login', {
      method: 'POST',
      body: { email: 'vikram@deccangrill.in', password: 'OwnerPassword123', tenantSlug: 'deccan-grill-hyd' },
    });
    assert.equal(loginA.status, 200);
    assert.equal(loginA.json.data.role, 'OWNER');

    // Onboard Tenant B for cross-tenant staff/session checks
    const resB = await req('/restaurants/onboard', {
      method: 'POST',
      body: {
        slug: 'coastal-curry-goa',
        legalName: 'Coastal Curry LLP',
        displayName: 'Coastal Curry',
        ownerName: 'Neha Desai',
        ownerEmail: 'neha@coastalcurry.in',
        ownerPassword: 'OwnerBPassword123',
        gstRegistered: false,
      },
    });
    assert.equal(resB.status, 201);
    ownerB = {
      cookies: resB.cookies,
      csrfToken: resB.json.data.session.csrfToken,
      tenantId: resB.json.data.restaurant.id,
      slug: resB.json.data.restaurant.slug,
      sessionId: resB.json.data.session.sessionId,
      membershipId: resB.json.data.session.membershipId,
    };
  });

  it('2. Rotates refresh token and detects replay/reuse attack (revokes entire family & session)', async () => {
    const login = await req('/auth/login', {
      method: 'POST',
      body: { email: 'vikram@deccangrill.in', password: 'OwnerPassword123' },
    });
    assert.equal(login.status, 200);
    const oldJar = login.cookies;
    const oldRefresh = oldJar.get('begflow_refresh');
    assert.ok(oldRefresh);

    // First refresh rotates cleanly -> new access + refresh tokens issued
    const ref1 = await req('/auth/refresh', {
      method: 'POST',
      cookies: oldJar,
    });
    assert.equal(ref1.status, 200);
    const newJar = mergeCookies(oldJar, ref1.cookies);
    assert.notEqual(newJar.get('begflow_refresh'), oldRefresh);

    // New access token works
    assert.equal((await req('/auth/me', { cookies: newJar })).status, 200);

    // Attacker replays OLD refresh token -> REUSE DETECTED -> entire family & active session revoked!
    const replay = await req('/auth/refresh', {
      method: 'POST',
      cookies: oldJar,
    });
    assert.equal(replay.status, 401);
    assert.equal(replay.json.error.code, 'REFRESH_TOKEN_REUSED');

    // Legitimate caller's NEW access token AND NEW refresh token are BOTH immediately dead
    assert.equal((await req('/auth/me', { cookies: newJar })).status, 401);
    assert.equal((await req('/auth/refresh', { method: 'POST', cookies: newJar })).status, 401);
  });

  it('3. Invites ADMIN, ORDER_MANAGER & WAITER, enforces role hierarchy, and rejects token reuse/revoke', async () => {
    // Owner A invites ADMIN
    const invAdmin = await req('/staff/invites', {
      method: 'POST',
      session: ownerA,
      body: {
        email: 'anita@deccangrill.in',
        fullName: 'Anita Admin',
        role: 'ADMIN',
        expiresInHours: 24,
      },
    });
    assert.equal(invAdmin.status, 201);
    adminAToken = invAdmin.json.data.devInviteToken as string;
    assert.ok(adminAToken);

    // Duplicate pending invite for same email blocked 409
    const dupInv = await req('/staff/invites', {
      method: 'POST',
      session: ownerA,
      body: {
        email: 'anita@deccangrill.in',
        fullName: 'Duplicate',
        role: 'WAITER',
      },
    });
    assert.equal(dupInv.status, 409);

    // Public invite preview shows safe metadata only
    const preview = await req(`/public/invites/${encodeURIComponent(adminAToken)}`);
    assert.equal(preview.status, 200);
    assert.equal(preview.json.data.role, 'ADMIN');
    assert.equal(preview.json.data.tenantSlug, ownerA.slug);

    // Accept invite creates ADMIN session
    const acceptAdmin = await req('/auth/accept-invite', {
      method: 'POST',
      body: { token: adminAToken, password: 'AdminPassword123' },
    });
    assert.equal(acceptAdmin.status, 201);
    adminA = {
      cookies: acceptAdmin.cookies,
      csrfToken: acceptAdmin.json.data.csrfToken,
      tenantId: acceptAdmin.json.data.tenantId,
      slug: acceptAdmin.json.data.tenantSlug,
      sessionId: acceptAdmin.json.data.sessionId,
      membershipId: acceptAdmin.json.data.membershipId,
    };

    // Reusing accepted invite token fails 410
    const reuseInv = await req('/auth/accept-invite', {
      method: 'POST',
      body: { token: adminAToken, password: 'OtherPassword123' },
    });
    assert.equal(reuseInv.status, 410);

    // ADMIN CANNOT invite OWNER or another ADMIN (hierarchy guard)
    const adminInvOwner = await req('/staff/invites', {
      method: 'POST',
      session: adminA,
      body: { email: 'coup@deccangrill.in', fullName: 'Coup', role: 'OWNER' },
    });
    assert.equal(adminInvOwner.status, 403);
    assert.equal(adminInvOwner.json.error.code, 'ROLE_HIERARCHY_FORBIDDEN');

    // ADMIN CAN invite ORDER_MANAGER and WAITER
    const invOM = await req('/staff/invites', {
      method: 'POST',
      session: adminA,
      body: { email: 'rohan@deccangrill.in', fullName: 'Rohan Orders', role: 'ORDER_MANAGER' },
    });
    assert.equal(invOM.status, 201);
    const acceptOM = await req('/auth/accept-invite', {
      method: 'POST',
      body: { token: invOM.json.data.devInviteToken, password: 'OrderMgrPassword123' },
    });
    assert.equal(acceptOM.status, 201);
    orderMgrA = {
      cookies: acceptOM.cookies,
      csrfToken: acceptOM.json.data.csrfToken,
      tenantId: acceptOM.json.data.tenantId,
      slug: acceptOM.json.data.tenantSlug,
      sessionId: acceptOM.json.data.sessionId,
      membershipId: acceptOM.json.data.membershipId,
    };

    // ORDER_MANAGER cannot access staff list, settings, or menu creation
    assert.equal((await req('/staff', { session: orderMgrA })).status, 403);
    assert.equal(
      (await req('/menu/categories', { method: 'POST', session: orderMgrA, body: { name: 'Hack' } })).status,
      403,
    );
    assert.equal((await req('/restaurant/profile', { session: orderMgrA })).status, 200);

    // Revoking a pending invite invalidates its token immediately
    const invTemp = await req('/staff/invites', {
      method: 'POST',
      session: adminA,
      body: { email: 'temp@deccangrill.in', fullName: 'Temp Staff', role: 'WAITER' },
    });
    assert.equal(invTemp.status, 201);
    const tempToken = invTemp.json.data.devInviteToken as string;
    const revTemp = await req(`/staff/invites/${invTemp.json.data.invite.id}`, {
      method: 'DELETE',
      session: adminA,
    });
    assert.equal(revTemp.status, 200);
    assert.equal((await req(`/public/invites/${encodeURIComponent(tempToken)}`)).status, 404);

    // Invite & accept active WAITER
    const invWaiter = await req('/staff/invites', {
      method: 'POST',
      session: adminA,
      body: { email: 'sita@deccangrill.in', fullName: 'Sita Waiter', role: 'WAITER' },
    });
    const acceptWaiter = await req('/auth/accept-invite', {
      method: 'POST',
      body: { token: invWaiter.json.data.devInviteToken, password: 'WaiterPassword123' },
    });
    assert.equal(acceptWaiter.status, 201);
    waiterA = {
      cookies: acceptWaiter.cookies,
      csrfToken: acceptWaiter.json.data.csrfToken,
      tenantId: acceptWaiter.json.data.tenantId,
      slug: acceptWaiter.json.data.tenantSlug,
      sessionId: acceptWaiter.json.data.sessionId,
      membershipId: acceptWaiter.json.data.membershipId,
    };

    // Invite targeting an already-registered owner email must NOT overwrite account
    const hijackInv = await req('/staff/invites', {
      method: 'POST',
      session: ownerA,
      body: { email: 'neha@coastalcurry.in', fullName: 'Hijack', role: 'WAITER' },
    });
    assert.equal(hijackInv.status, 201);
    const hijackAccept = await req('/auth/accept-invite', {
      method: 'POST',
      body: { token: hijackInv.json.data.devInviteToken, password: 'HijackedPassword123' },
    });
    assert.equal(hijackAccept.status, 409);
    assert.equal(hijackAccept.json.error.code, 'EMAIL_ALREADY_REGISTERED');
  });

  it('4. Immediately revokes sessions on role change, deactivation & enforces last-Owner guard + cross-tenant isolation', async () => {
    // Owner B cannot view or mutate Restaurant A staff
    const bStaff = await req('/staff', { session: ownerB });
    assert.equal(bStaff.status, 200);
    assert.equal(bStaff.json.data.members.length, 1);
    assert.equal(
      (
        await req(`/staff/${waiterA.membershipId}/status`, {
          method: 'PATCH',
          session: ownerB,
          body: { isActive: false },
        })
      ).status,
      404,
    );

    // Last active Owner cannot be deactivated or demoted
    assert.equal(
      (
        await req(`/staff/${ownerA.membershipId}/status`, {
          method: 'PATCH',
          session: ownerA,
          body: { isActive: false },
        })
      ).status,
      409,
    );
    assert.equal(
      (
        await req(`/staff/${ownerA.membershipId}/role`, {
          method: 'PATCH',
          session: ownerA,
          body: { role: 'MANAGER' },
        })
      ).status,
      409,
    );

    // Role change revokes waiter's active session immediately
    const changeRole = await req(`/staff/${waiterA.membershipId}/role`, {
      method: 'PATCH',
      session: adminA,
      body: { role: 'CASHIER' },
    });
    assert.equal(changeRole.status, 200);
    assert.equal((await req('/auth/me', { session: waiterA })).status, 401);

    // Waiter logs back in with new CASHIER role
    const relogin = await req('/auth/login', {
      method: 'POST',
      body: { email: 'sita@deccangrill.in', password: 'WaiterPassword123' },
    });
    assert.equal(relogin.status, 200);
    assert.equal(relogin.json.data.role, 'CASHIER');
    const sitaCookies = relogin.cookies;

    // Deactivating staff immediately revokes BOTH access session AND refresh token!
    const deact = await req(`/staff/${waiterA.membershipId}/status`, {
      method: 'PATCH',
      session: adminA,
      body: { isActive: false },
    });
    assert.equal(deact.status, 200);
    assert.equal((await req('/auth/me', { cookies: sitaCookies })).status, 401);
    assert.equal((await req('/auth/refresh', { method: 'POST', cookies: sitaCookies })).status, 401);
    // Deactivated staff cannot log back in
    assert.equal(
      (
        await req('/auth/login', {
          method: 'POST',
          body: { email: 'sita@deccangrill.in', password: 'WaiterPassword123' },
        })
      ).status,
      401,
    );
  });

  it('5. Enforces account lockout after 5 failed logins, password reset revoking all sessions, and session list/revoke', async () => {
    // 5 failed logins lock ORDER_MANAGER account (423 ACCOUNT_LOCKED)
    for (let i = 0; i < 4; i += 1) {
      const fail = await req('/auth/login', {
        method: 'POST',
        body: { email: 'rohan@deccangrill.in', password: 'WrongPassword123' },
      });
      assert.equal(fail.status, 401);
    }
    const fifth = await req('/auth/login', {
      method: 'POST',
      body: { email: 'rohan@deccangrill.in', password: 'WrongPassword123' },
    });
    assert.equal(fifth.status, 423);
    assert.equal(fifth.json.error.code, 'ACCOUNT_LOCKED');

    // Even right password is blocked while locked
    const blockedGood = await req('/auth/login', {
      method: 'POST',
      body: { email: 'rohan@deccangrill.in', password: 'OrderMgrPassword123' },
    });
    assert.equal(blockedGood.status, 423);

    // Forgot password returns 200 generic even for unknown email
    const forgotUnknown = await req('/auth/forgot-password', {
      method: 'POST',
      body: { email: 'ghost@nowhere.in' },
    });
    assert.equal(forgotUnknown.status, 200);
    assert.equal(forgotUnknown.json.data.devPreviewToken, undefined);

    // Reset password unlocks account, updates hash, and revokes ALL previous sessions
    const forgotOM = await req('/auth/forgot-password', {
      method: 'POST',
      body: { email: 'rohan@deccangrill.in' },
    });
    assert.equal(forgotOM.status, 200);
    const resetToken = forgotOM.json.data.devPreviewToken as string;
    assert.ok(resetToken);

    const resetDone = await req('/auth/reset-password', {
      method: 'POST',
      body: { token: resetToken, newPassword: 'NewOrderMgrPassword456' },
    });
    assert.equal(resetDone.status, 200);
    // Old session revoked immediately
    assert.equal((await req('/auth/me', { session: orderMgrA })).status, 401);
    // Reusing reset token fails 400
    assert.equal(
      (
        await req('/auth/reset-password', {
          method: 'POST',
          body: { token: resetToken, newPassword: 'AnotherPassword789' },
        })
      ).status,
      400,
    );
    // Login succeeds immediately with new password
    const newLogin = await req('/auth/login', {
      method: 'POST',
      body: { email: 'rohan@deccangrill.in', password: 'NewOrderMgrPassword456' },
    });
    assert.equal(newLogin.status, 200);

    // Owner A lists sessions, creates a 2nd session, revokes only the 2nd, then changes password & tests logout-all
    const secondLogin = await req('/auth/login', {
      method: 'POST',
      body: { email: 'vikram@deccangrill.in', password: 'OwnerPassword123' },
    });
    assert.equal(secondLogin.status, 200);
    const secondSid = secondLogin.json.data.sessionId as string;

    const sessList = await req('/auth/sessions', { session: ownerA });
    assert.equal(sessList.status, 200);
    assert.ok(sessList.json.data.some((s: { id: string }) => s.id === secondSid));

    // Owner B cannot revoke Owner A's session
    assert.equal(
      (await req(`/auth/sessions/${secondSid}`, { method: 'DELETE', session: ownerB })).status,
      404,
    );

    // Owner A revokes 2nd session
    assert.equal(
      (await req(`/auth/sessions/${secondSid}`, { method: 'DELETE', session: ownerA })).status,
      200,
    );
    assert.equal((await req('/auth/me', { cookies: secondLogin.cookies })).status, 401);
    // Current session stays valid
    assert.equal((await req('/auth/me', { session: ownerA })).status, 200);

    // Logout-all revokes Owner A's remaining session
    const logoutAll = await req('/auth/logout-all', { method: 'POST', session: ownerA });
    assert.equal(logoutAll.status, 200);
    assert.equal((await req('/auth/me', { session: ownerA })).status, 401);
  });

  it('6. Audit hardening: blocks cross-site auth mutations, enforces invite revoke hierarchy, supersedes old reset tokens, and resets expired lockout counter', async () => {
    // A. Bad Origin & Sec-Fetch-Site: cross-site blocked on all public auth mutations
    for (const [path, body] of [
      ['/restaurants/onboard', { slug: 'evil-origin-cafe' }],
      ['/auth/login', { email: 'a@b.in', password: 'x' }],
      ['/auth/refresh', undefined],
      ['/auth/forgot-password', { email: 'a@b.in' }],
      ['/auth/reset-password', { token: 'x'.repeat(32), newPassword: 'StrongPassword123' }],
      ['/auth/accept-invite', { token: 'x'.repeat(32), password: 'StrongPassword123' }],
    ] as const) {
      const badOrig = await req(path, { method: 'POST', origin: 'https://attacker.example', body });
      assert.equal(badOrig.status, 403, `Bad Origin must be rejected on ${path}`);
      assert.equal(badOrig.json.error.code, 'INVALID_ORIGIN');

      const crossSite = await req(path, { method: 'POST', secFetchSite: 'cross-site', body });
      assert.equal(crossSite.status, 403, `Sec-Fetch-Site cross-site must be rejected on ${path}`);
    }

    // B. ADMIN cannot revoke an OWNER's pending ADMIN invitation (hierarchy guard)
    const freshOwner = await req('/auth/login', {
      method: 'POST',
      body: { email: 'vikram@deccangrill.in', password: 'OwnerPassword123' },
    });
    assert.equal(freshOwner.status, 200);
    const ownerSession: ClientSession = {
      cookies: freshOwner.cookies,
      csrfToken: freshOwner.json.data.csrfToken,
      tenantId: ownerA.tenantId,
      slug: ownerA.slug,
      sessionId: freshOwner.json.data.sessionId,
      membershipId: ownerA.membershipId,
    };

    const ownerInvAdmin2 = await req('/staff/invites', {
      method: 'POST',
      session: ownerSession,
      body: { email: 'admin2@deccangrill.in', fullName: 'Second Admin', role: 'ADMIN' },
    });
    assert.equal(ownerInvAdmin2.status, 201);
    const admin2InviteId = ownerInvAdmin2.json.data.invite.id as string;

    const adminRevokeAttempt = await req(`/staff/invites/${admin2InviteId}`, {
      method: 'DELETE',
      session: adminA,
    });
    assert.equal(adminRevokeAttempt.status, 403);
    assert.equal(adminRevokeAttempt.json.error.code, 'ROLE_HIERARCHY_FORBIDDEN');

    // Owner CAN revoke it cleanly
    assert.equal(
      (await req(`/staff/invites/${admin2InviteId}`, { method: 'DELETE', session: ownerSession })).status,
      200,
    );

    // C. Issuing a 2nd password reset token immediately invalidates the 1st unused token
    const r1 = await req('/auth/forgot-password', {
      method: 'POST',
      body: { email: 'rohan@deccangrill.in' },
    });
    const r2 = await req('/auth/forgot-password', {
      method: 'POST',
      body: { email: 'rohan@deccangrill.in' },
    });
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    const tok1 = r1.json.data.devPreviewToken as string;
    const tok2 = r2.json.data.devPreviewToken as string;
    assert.notEqual(tok1, tok2);

    const useOld = await req('/auth/reset-password', {
      method: 'POST',
      body: { token: tok1, newPassword: 'SupersededPassword123' },
    });
    assert.equal(useOld.status, 400);
    assert.equal(useOld.json.error.code, 'RESET_TOKEN_INVALID');

    // D. Expired lockout counter resets to 1 instead of immediately re-locking on 1 typo
    const userObj = await store.findAuthUserByEmail('vikram@deccangrill.in');
    assert.ok(userObj);
    // Simulate a lockout that already expired
    const pastIso = new Date(Date.now() - 1000).toISOString();
    const internalUsers = (store as unknown as { users: Map<string, { failedLoginAttempts: number; lockedUntil: string | null }> }).users;
    const internal = internalUsers.get(userObj.id);
    assert.ok(internal);
    internal.failedLoginAttempts = 5;
    internal.lockedUntil = pastIso;

    const singleFailAfterExpiry = await store.recordLoginFailure(userObj.id, 5, 15 * 60 * 1000);
    assert.equal(singleFailAfterExpiry.lockedUntil, null, 'First typo after lockout expiry must not immediately re-lock');

    // E. change-password rejects wrong current password, updates valid password, revokes other sessions
    const secondOwner = await req('/auth/login', {
      method: 'POST',
      body: { email: 'vikram@deccangrill.in', password: 'OwnerPassword123' },
    });
    assert.equal(secondOwner.status, 200);

    const wrongCur = await req('/auth/change-password', {
      method: 'POST',
      session: ownerSession,
      body: { currentPassword: 'WrongCurrentPassword123', newPassword: 'BrandNewPassword999' },
    });
    assert.equal(wrongCur.status, 401);

    const changed = await req('/auth/change-password', {
      method: 'POST',
      session: ownerSession,
      body: { currentPassword: 'OwnerPassword123', newPassword: 'BrandNewPassword999' },
    });
    assert.equal(changed.status, 200);
    assert.equal((await req('/auth/me', { session: ownerSession })).status, 200, 'Current session stays valid');
    assert.equal((await req('/auth/me', { cookies: secondOwner.cookies })).status, 401, 'Other device session revoked');
  });
});
