import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import express from 'express';
import cookieParser from 'cookie-parser';
import { createIsolatedMemoryStore } from '../../server/modules/catalog/factory.ts';
import { createPhase2Router } from '../../server/routes/phase2Routes.ts';
import { apiRouter } from '../../server/routes/api.ts';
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

function mergeCookies(base: Map<string, string>, incoming: Map<string, string>): Map<string, string> {
  const next = new Map(base);
  for (const [k, v] of incoming.entries()) {
    next.set(k, v);
  }
  return next;
}

function cookieHeader(jar: Map<string, string>): string {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

async function withTestApp(
  mount: (app: express.Express) => void,
  fn: (baseUrl: string, doReq: (
    path: string,
    opts?: {
      method?: string;
      body?: unknown;
      rawBody?: string;
      session?: ClientSession;
      cookies?: Map<string, string>;
      csrf?: string | null;
      origin?: string;
      headers?: Record<string, string>;
    },
  ) => Promise<{ status: number; res: Response; json: any; cookies: Map<string, string> }>) => Promise<void>,
): Promise<void> {
  const app = express();
  app.use(requestIdMiddleware);
  app.use(cookieParser());
  app.use(
    express.json({
      limit: '1mb',
      verify: (req, _res, buf) => {
        (req as express.Request).rawBody = buf.toString('utf8');
      },
    }),
  );
  mount(app);
  app.use(errorHandlerMiddleware);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;

  const doReq = async (
    path: string,
    opts: {
      method?: string;
      body?: unknown;
      rawBody?: string;
      session?: ClientSession;
      cookies?: Map<string, string>;
      csrf?: string | null;
      origin?: string;
      headers?: Record<string, string>;
    } = {},
  ) => {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.body !== undefined || opts.rawBody !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    const jar = opts.cookies ?? opts.session?.cookies;
    if (jar && jar.size > 0) headers.Cookie = cookieHeader(jar);
    if (opts.session && opts.csrf !== null) {
      headers['X-CSRF-Token'] = opts.csrf ?? opts.session.csrfToken;
    }
    if (opts.origin) headers.Origin = opts.origin;

    const res = await fetch(`${baseUrl}${path}`, {
      method: opts.method ?? 'GET',
      headers,
      body:
        opts.rawBody !== undefined
          ? opts.rawBody
          : opts.body !== undefined
            ? JSON.stringify(opts.body)
            : undefined,
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, res, json, cookies: parseSetCookies(res) };
  };

  try {
    await fn(baseUrl, doReq);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
}

async function onboardRestaurant(
  doReq: Parameters<Parameters<typeof withTestApp>[1]>[1],
  slug: string,
  ownerEmail: string,
  ownerPassword = 'OwnerPassword123',
): Promise<ClientSession> {
  const res = await doReq('/restaurants/onboard', {
    method: 'POST',
    body: {
      slug,
      legalName: `${slug} Pvt Ltd`,
      displayName: slug,
      ownerName: `Owner ${slug}`,
      ownerEmail,
      ownerPassword,
      gstRegistered: false,
    },
  });
  assert.equal(res.status, 201, `Expected 201 onboarding ${slug}`);
  return {
    cookies: res.cookies,
    csrfToken: res.json.data.session.csrfToken,
    tenantId: res.json.data.restaurant.id,
    slug: res.json.data.restaurant.slug,
    sessionId: res.json.data.session.sessionId,
    membershipId: res.json.data.session.membershipId,
  };
}

async function inviteAndAccept(
  doReq: Parameters<Parameters<typeof withTestApp>[1]>[1],
  inviter: ClientSession,
  email: string,
  fullName: string,
  role: 'ADMIN' | 'MANAGER' | 'ORDER_MANAGER' | 'CASHIER' | 'KITCHEN_STAFF' | 'WAITER',
  password = 'StaffPassword123',
): Promise<{ session: ClientSession; inviteId: string; rawToken: string }> {
  const inv = await doReq('/staff/invites', {
    method: 'POST',
    session: inviter,
    body: { email, fullName, role, expiresInHours: 24 },
  });
  assert.equal(inv.status, 201, `Expected 201 inviting ${role}`);
  const rawToken = inv.json.data.devInviteToken as string;
  assert.ok(rawToken);
  const acc = await doReq('/auth/accept-invite', {
    method: 'POST',
    body: { token: rawToken, password },
  });
  assert.equal(acc.status, 201, `Expected 201 accepting ${role}`);
  return {
    inviteId: inv.json.data.invite.id as string,
    rawToken,
    session: {
      cookies: acc.cookies,
      csrfToken: acc.json.data.csrfToken,
      tenantId: acc.json.data.tenantId,
      slug: acc.json.data.tenantSlug,
      sessionId: acc.json.data.sessionId,
      membershipId: acc.json.data.membershipId,
    },
  };
}

describe('BEGFLOW 2.0 — Phase 3 Security Gap Coverage (H1–H5, M2–M5)', () => {
  it('H1: enforces default 429 RATE_LIMITED on login, change-password, forgot/reset-password, refresh, public invite, accept-invite, and onboarding limiters', async () => {
    const store = createIsolatedMemoryStore();
    await withTestApp(
      (app) => {
        app.use('/api/v1', createPhase2Router(store));
        app.use('/api/v1', notFoundApiHandler);
      },
      async (_baseUrl, doReq) => {
        // Onboard one owner first (consumes 1 of 15 onboarding requests)
        const owner = await onboardRestaurant(doReq, 'rate-limit-cafe', 'owner@ratelimit.in');

        // 1. loginLimiter (default 15/min, shared by /auth/login and /auth/change-password)
        let sawLogin429 = false;
        let sawChangePw429 = false;
        for (let i = 0; i < 16; i += 1) {
          const r = await doReq('/auth/login', {
            method: 'POST',
            body: { email: 'nobody@ratelimit.in', password: 'WrongPassword123' },
          });
          if (r.status === 429) {
            assert.equal(r.json.error.code, 'RATE_LIMITED');
            sawLogin429 = true;
            break;
          }
        }
        assert.equal(sawLogin429, true, 'POST /auth/login must return 429 after default limit');

        const cpLimited = await doReq('/auth/change-password', {
          method: 'POST',
          session: owner,
          body: { currentPassword: 'OwnerPassword123', newPassword: 'NewOwnerPassword456' },
        });
        if (cpLimited.status === 429) {
          assert.equal(cpLimited.json.error.code, 'RATE_LIMITED');
          sawChangePw429 = true;
        }
        assert.equal(sawChangePw429, true, 'POST /auth/change-password must share loginLimiter and return 429');

        // 2. resetLimiter (default 10/min, shared by /auth/forgot-password and /auth/reset-password)
        let sawReset429 = false;
        for (let i = 0; i < 11; i += 1) {
          const r = await doReq('/auth/forgot-password', {
            method: 'POST',
            body: { email: 'nobody@ratelimit.in' },
          });
          if (r.status === 429) {
            assert.equal(r.json.error.code, 'RATE_LIMITED');
            sawReset429 = true;
            break;
          }
        }
        assert.equal(sawReset429, true, 'POST /auth/forgot-password must return 429 after default limit');

        const rpLimited = await doReq('/auth/reset-password', {
          method: 'POST',
          body: { token: 'x'.repeat(32), newPassword: 'StrongPassword123' },
        });
        assert.equal(rpLimited.status, 429, 'POST /auth/reset-password must share resetLimiter and return 429');

        // 3. refreshLimiter (default 30/min)
        let sawRefresh429 = false;
        for (let i = 0; i < 32; i += 1) {
          const r = await doReq('/auth/refresh', { method: 'POST' });
          if (r.status === 429) {
            assert.equal(r.json.error.code, 'RATE_LIMITED');
            sawRefresh429 = true;
            break;
          }
        }
        assert.equal(sawRefresh429, true, 'POST /auth/refresh must return 429 after default limit');

        // 4. invitePublicLimiter (default 20/min, shared by /public/invites/:token and /auth/accept-invite)
        let sawInvite429 = false;
        for (let i = 0; i < 22; i += 1) {
          const r = await doReq(`/public/invites/${'y'.repeat(32)}`);
          if (r.status === 429) {
            assert.equal(r.json.error.code, 'RATE_LIMITED');
            sawInvite429 = true;
            break;
          }
        }
        assert.equal(sawInvite429, true, 'GET /public/invites/:token must return 429 after default limit');

        const aiLimited = await doReq('/auth/accept-invite', {
          method: 'POST',
          body: { token: 'y'.repeat(32), password: 'StrongPassword123' },
        });
        assert.equal(aiLimited.status, 429, 'POST /auth/accept-invite must share invitePublicLimiter and return 429');

        // 5. onboardingLimiter (default 15/min)
        let sawOnboard429 = false;
        for (let i = 0; i < 16; i += 1) {
          const r = await doReq('/restaurants/onboard', {
            method: 'POST',
            body: { slug: `rl-onboard-${i}` },
          });
          if (r.status === 429) {
            assert.equal(r.json.error.code, 'RATE_LIMITED');
            sawOnboard429 = true;
            break;
          }
        }
        assert.equal(sawOnboard429, true, 'POST /restaurants/onboard must return 429 after default limit');
      },
    );
  });

  it('H2: gates dev helpers, preview tokens, HSTS/X-Frame-Options, and Secure cookies strictly in NODE_ENV=production', () => {
    const script = `
      import assert from 'node:assert/strict';
      import http from 'node:http';
      import express from 'express';
      import cookieParser from 'cookie-parser';
      import { apiRouter } from './server/routes/api.ts';
      import { requestIdMiddleware, securityHeadersMiddleware } from './server/middleware/security.ts';
      import { errorHandlerMiddleware } from './server/middleware/errorHandler.ts';

      const app = express();
      app.use(requestIdMiddleware);
      app.use(securityHeadersMiddleware);
      app.use(cookieParser());
      app.use(express.json({ limit: '1mb' }));
      app.use('/api/v1', apiRouter);
      app.use(errorHandlerMiddleware);

      const server = http.createServer(app);
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      const base = 'http://127.0.0.1:' + server.address().port + '/api/v1';
      try {
        // 1. qr-sample returns 404 + HSTS/X-Frame-Options headers set in production
        const qr = await fetch(base + '/foundation/qr-sample', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            tenantId: '11111111-1111-4111-8111-111111111111',
            tableId: '22222222-2222-4222-8222-222222222222',
          }),
        });
        assert.equal(qr.status, 404, 'qr-sample must return 404 in production');
        assert.ok(qr.headers.get('strict-transport-security'), 'HSTS header required in production');
        assert.equal(qr.headers.get('x-frame-options'), 'DENY', 'X-Frame-Options DENY required in production');

        // 2. Onboarding in production sets Secure, HttpOnly, SameSite=Lax cookies
        const onb = await fetch(base + '/restaurants/onboard', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            slug: 'prod-gate-cafe',
            legalName: 'Prod Gate Pvt Ltd',
            displayName: 'Prod Gate',
            ownerName: 'Prod Owner',
            ownerEmail: 'prod@gate.in',
            ownerPassword: 'ProdPassword123',
            gstRegistered: false,
          }),
        });
        assert.equal(onb.status, 201);
        const rawCookies = onb.headers.getSetCookie();
        const sessionCookie = rawCookies.find((c) => c.startsWith('begflow_session='));
        const refreshCookie = rawCookies.find((c) => c.startsWith('begflow_refresh='));
        assert.ok(sessionCookie && /HttpOnly/i.test(sessionCookie) && /Secure/i.test(sessionCookie) && /SameSite=Lax/i.test(sessionCookie));
        assert.ok(refreshCookie && /HttpOnly/i.test(refreshCookie) && /Secure/i.test(refreshCookie) && /SameSite=Lax/i.test(refreshCookie));

        const onbJson = await onb.json();
        const cookieHdr = rawCookies.map((c) => c.split(';')[0]).join('; ');
        const csrf = onbJson.data.session.csrfToken;

        // 3. dev-role-session returns 404 in production
        const devRole = await fetch(base + '/auth/dev-role-session', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieHdr, 'X-CSRF-Token': csrf },
          body: JSON.stringify({ role: 'WAITER' }),
        });
        assert.equal(devRole.status, 404, 'dev-role-session must return 404 in production');

        // 4. staff invite omits devInviteToken in production
        const inv = await fetch(base + '/staff/invites', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieHdr, 'X-CSRF-Token': csrf },
          body: JSON.stringify({ email: 'staff@gate.in', fullName: 'Staff One', role: 'WAITER' }),
        });
        assert.equal(inv.status, 201);
        const invJson = await inv.json();
        assert.equal(invJson.data.devInviteToken, undefined, 'devInviteToken must be omitted in production');

        // 5. forgot-password omits devPreviewToken in production
        const fp = await fetch(base + '/auth/forgot-password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'prod@gate.in' }),
        });
        assert.equal(fp.status, 200);
        const fpJson = await fp.json();
        assert.equal(fpJson.data.devPreviewToken, undefined, 'devPreviewToken must be omitted in production');
      } finally {
        await new Promise((r) => server.close(r));
      }
    `;

    execFileSync(process.execPath, ['--import', 'tsx', '-e', script], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        NODE_ENV: 'production',
        DATABASE_URL: '',
        QR_SIGNING_SECRET: crypto.randomBytes(32).toString('base64url'),
        CSRF_SIGNING_SECRET: crypto.randomBytes(32).toString('base64url'),
        RATE_LIMIT_HMAC_SECRET: crypto.randomBytes(32).toString('base64url'),
        CASHFREE_CLIENT_ID: '',
        CASHFREE_CLIENT_SECRET: '',
      },
      stdio: 'pipe',
    });
  });

  it('H3: enforces RBAC hierarchy (ADMIN cannot invite ADMIN or demote OWNER, lower roles blocked from /staff, ORDER_MANAGER scoped strictly)', async () => {
    const store = createIsolatedMemoryStore();
    await withTestApp(
      (app) => {
        app.use('/api/v1', createPhase2Router(store, { loginMaxRequests: 30, onboardingMaxRequests: 20 }));
        app.use('/api/v1', notFoundApiHandler);
      },
      async (_baseUrl, doReq) => {
        const owner = await onboardRestaurant(doReq, 'rbac-matrix-cafe', 'owner@rbacmatrix.in');
        const cat = await doReq('/menu/categories', {
          method: 'POST',
          session: owner,
          body: { name: 'Mains', sortOrder: 0, isActive: true },
        });
        assert.equal(cat.status, 201);
        const catId = cat.json.data.id as string;

        const item = await doReq('/menu/items', {
          method: 'POST',
          session: owner,
          body: { categoryId: catId, name: 'Veg Biryani', pricePaise: 22000, taxRateBps: 500 },
        });
        assert.equal(item.status, 201);
        const itemId = item.json.data.id as string;

        const tbl = await doReq('/tables', {
          method: 'POST',
          session: owner,
          body: { tableCode: 'T1', displayName: 'Table 1', seatingCapacity: 4 },
        });
        assert.equal(tbl.status, 201);
        const tableId = tbl.json.data.table.id as string;

        const admin = (await inviteAndAccept(doReq, owner, 'admin@rbacmatrix.in', 'Admin User', 'ADMIN')).session;
        const manager = (await inviteAndAccept(doReq, owner, 'mgr@rbacmatrix.in', 'Manager User', 'MANAGER')).session;
        const orderMgr = (await inviteAndAccept(doReq, owner, 'om@rbacmatrix.in', 'Order Mgr', 'ORDER_MANAGER')).session;
        const cashier = (await inviteAndAccept(doReq, owner, 'cash@rbacmatrix.in', 'Cashier User', 'CASHIER')).session;
        const kitchen = (await inviteAndAccept(doReq, owner, 'chef@rbacmatrix.in', 'Chef User', 'KITCHEN_STAFF')).session;
        const waiter = (await inviteAndAccept(doReq, owner, 'wait@rbacmatrix.in', 'Waiter User', 'WAITER')).session;

        // Pending invite created by owner to verify lower roles cannot delete it
        const pendingInv = await doReq('/staff/invites', {
          method: 'POST',
          session: owner,
          body: { email: 'pending@rbacmatrix.in', fullName: 'Pending Staff', role: 'WAITER' },
        });
        assert.equal(pendingInv.status, 201);
        const pendingInvId = pendingInv.json.data.invite.id as string;

        // ADMIN cannot invite another ADMIN
        const adminInvAdmin = await doReq('/staff/invites', {
          method: 'POST',
          session: admin,
          body: { email: 'admin2@rbacmatrix.in', fullName: 'Admin Two', role: 'ADMIN' },
        });
        assert.equal(adminInvAdmin.status, 403);
        assert.equal(adminInvAdmin.json.error.code, 'ROLE_HIERARCHY_FORBIDDEN');

        // ADMIN cannot demote or deactivate OWNER
        const adminDemoteOwner = await doReq(`/staff/${owner.membershipId}/role`, {
          method: 'PATCH',
          session: admin,
          body: { role: 'MANAGER' },
        });
        assert.equal(adminDemoteOwner.status, 403);
        assert.equal(adminDemoteOwner.json.error.code, 'ROLE_HIERARCHY_FORBIDDEN');

        const adminDeactOwner = await doReq(`/staff/${owner.membershipId}/status`, {
          method: 'PATCH',
          session: admin,
          body: { isActive: false },
        });
        assert.equal(adminDeactOwner.status, 403);
        assert.equal(adminDeactOwner.json.error.code, 'ROLE_HIERARCHY_FORBIDDEN');

        // MANAGER, ORDER_MANAGER, CASHIER, KITCHEN_STAFF, WAITER blocked from all /staff endpoints
        for (const [roleName, sess] of [
          ['MANAGER', manager],
          ['ORDER_MANAGER', orderMgr],
          ['CASHIER', cashier],
          ['KITCHEN_STAFF', kitchen],
          ['WAITER', waiter],
        ] as const) {
          assert.equal((await doReq('/staff', { session: sess })).status, 403, `${roleName} GET /staff`);
          assert.equal(
            (await doReq('/staff/invites', {
              method: 'POST',
              session: sess,
              body: { email: `x-${roleName.toLowerCase()}@rbacmatrix.in`, fullName: 'X', role: 'WAITER' },
            })).status,
            403,
            `${roleName} POST /staff/invites`,
          );
          assert.equal(
            (await doReq(`/staff/${waiter.membershipId}/role`, {
              method: 'PATCH',
              session: sess,
              body: { role: 'CASHIER' },
            })).status,
            403,
            `${roleName} PATCH /staff/:id/role`,
          );
          assert.equal(
            (await doReq(`/staff/${waiter.membershipId}/status`, {
              method: 'PATCH',
              session: sess,
              body: { isActive: false },
            })).status,
            403,
            `${roleName} PATCH /staff/:id/status`,
          );
          assert.equal(
            (await doReq(`/staff/invites/${pendingInvId}`, { method: 'DELETE', session: sess })).status,
            403,
            `${roleName} DELETE /staff/invites/:id`,
          );
        }

        // ORDER_MANAGER allowed reads + availability toggle, denied all catalog/table/QR/settings/audit mutations
        assert.equal((await doReq('/restaurant/profile', { session: orderMgr })).status, 200);
        assert.equal((await doReq('/menu/categories', { session: orderMgr })).status, 200);
        assert.equal((await doReq('/menu/items', { session: orderMgr })).status, 200);
        assert.equal((await doReq('/tables', { session: orderMgr })).status, 200);
        assert.equal(
          (await doReq(`/menu/items/${itemId}/availability`, {
            method: 'PATCH',
            session: orderMgr,
            body: { isAvailable: false },
          })).status,
          200,
        );
        assert.equal(
          (await doReq(`/menu/items/${itemId}`, {
            method: 'PATCH',
            session: orderMgr,
            body: { pricePaise: 100 },
          })).status,
          403,
        );
        assert.equal(
          (await doReq('/menu/categories', {
            method: 'POST',
            session: orderMgr,
            body: { name: 'OM Hack' },
          })).status,
          403,
        );
        assert.equal(
          (await doReq(`/menu/categories/${catId}`, { method: 'DELETE', session: orderMgr })).status,
          403,
        );
        assert.equal(
          (await doReq('/tables', {
            method: 'POST',
            session: orderMgr,
            body: { tableCode: 'T99', displayName: 'Hack', seatingCapacity: 2 },
          })).status,
          403,
        );
        assert.equal(
          (await doReq(`/tables/${tableId}/qr/rotate`, { method: 'POST', session: orderMgr })).status,
          403,
        );
        assert.equal(
          (await doReq(`/tables/${tableId}/qr/revoke`, { method: 'POST', session: orderMgr })).status,
          403,
        );
        assert.equal(
          (await doReq('/restaurant/profile', {
            method: 'PATCH',
            session: orderMgr,
            body: { displayName: 'Hack' },
          })).status,
          403,
        );
        assert.equal(
          (await doReq('/restaurant/status', {
            method: 'PATCH',
            session: orderMgr,
            body: { isActive: false },
          })).status,
          403,
        );
        assert.equal((await doReq('/restaurant/audit-logs', { session: orderMgr })).status, 403);
      },
    );
  });

  it('H4: verifies refresh tokens are explicitly revoked after logout, change-password, reset-password, and logout-all', async () => {
    const store = createIsolatedMemoryStore();
    await withTestApp(
      (app) => {
        app.use('/api/v1', createPhase2Router(store, { loginMaxRequests: 30, resetMaxRequests: 20 }));
        app.use('/api/v1', notFoundApiHandler);
      },
      async (_baseUrl, doReq) => {
        const owner = await onboardRestaurant(doReq, 'refresh-revoke-cafe', 'owner@refreshrevoke.in');

        // 1. After logout, POST /auth/refresh must return 401
        const sLogout = await doReq('/auth/login', {
          method: 'POST',
          body: { email: 'owner@refreshrevoke.in', password: 'OwnerPassword123' },
        });
        assert.equal(sLogout.status, 200);
        const sLogoutSess: ClientSession = {
          cookies: sLogout.cookies,
          csrfToken: sLogout.json.data.csrfToken,
          tenantId: owner.tenantId,
          slug: owner.slug,
          sessionId: sLogout.json.data.sessionId,
          membershipId: owner.membershipId,
        };
        assert.equal((await doReq('/auth/logout', { method: 'POST', session: sLogoutSess })).status, 200);
        assert.equal((await doReq('/auth/refresh', { method: 'POST', cookies: sLogout.cookies })).status, 401);

        // 2. After change-password, OTHER device's refresh token must return 401, current stays refreshable
        const otherDev = await doReq('/auth/login', {
          method: 'POST',
          body: { email: 'owner@refreshrevoke.in', password: 'OwnerPassword123' },
        });
        assert.equal(otherDev.status, 200);
        const cp = await doReq('/auth/change-password', {
          method: 'POST',
          session: owner,
          body: { currentPassword: 'OwnerPassword123', newPassword: 'ChangedPassword456' },
        });
        assert.equal(cp.status, 200);
        assert.equal((await doReq('/auth/refresh', { method: 'POST', cookies: otherDev.cookies })).status, 401);
        const curRefresh = await doReq('/auth/refresh', { method: 'POST', cookies: owner.cookies });
        assert.equal(curRefresh.status, 200);
        owner.cookies = mergeCookies(owner.cookies, curRefresh.cookies);
        owner.csrfToken = curRefresh.json.data.csrfToken;

        // 3. After reset-password, active session's refresh token must return 401
        const fp = await doReq('/auth/forgot-password', {
          method: 'POST',
          body: { email: 'owner@refreshrevoke.in' },
        });
        assert.equal(fp.status, 200);
        const resetRes = await doReq('/auth/reset-password', {
          method: 'POST',
          body: { token: fp.json.data.devPreviewToken, newPassword: 'ResetPassword789' },
        });
        assert.equal(resetRes.status, 200);
        assert.equal((await doReq('/auth/refresh', { method: 'POST', cookies: owner.cookies })).status, 401);

        // 4. After logout-all, refresh token must return 401
        const sAll = await doReq('/auth/login', {
          method: 'POST',
          body: { email: 'owner@refreshrevoke.in', password: 'ResetPassword789' },
        });
        assert.equal(sAll.status, 200);
        const sAllSess: ClientSession = {
          cookies: sAll.cookies,
          csrfToken: sAll.json.data.csrfToken,
          tenantId: owner.tenantId,
          slug: owner.slug,
          sessionId: sAll.json.data.sessionId,
          membershipId: owner.membershipId,
        };
        assert.equal((await doReq('/auth/logout-all', { method: 'POST', session: sAllSess })).status, 200);
        assert.equal((await doReq('/auth/refresh', { method: 'POST', cookies: sAll.cookies })).status, 401);
      },
    );
  });

  it('H5: rejects expired staff_invites, password_reset_tokens, sessions, and refresh_tokens', async () => {
    const store = createIsolatedMemoryStore();
    await withTestApp(
      (app) => {
        app.use('/api/v1', createPhase2Router(store, { loginMaxRequests: 20, resetMaxRequests: 20 }));
        app.use('/api/v1', notFoundApiHandler);
      },
      async (_baseUrl, doReq) => {
        const owner = await onboardRestaurant(doReq, 'expiry-cafe', 'owner@expiry.in');
        const pastIso = new Date(Date.now() - 60_000).toISOString();

        // 1. Expired staff invite
        const inv = await doReq('/staff/invites', {
          method: 'POST',
          session: owner,
          body: { email: 'late@expiry.in', fullName: 'Late Joiner', role: 'WAITER', expiresInHours: 1 },
        });
        assert.equal(inv.status, 201);
        const invId = inv.json.data.invite.id as string;
        const invToken = inv.json.data.devInviteToken as string;
        const internalInvites = (store as unknown as { invitesById: Map<string, { expiresAt: string }> }).invitesById;
        internalInvites.get(invId)!.expiresAt = pastIso;

        assert.equal((await doReq(`/public/invites/${encodeURIComponent(invToken)}`)).status, 404);
        const acceptExp = await doReq('/auth/accept-invite', {
          method: 'POST',
          body: { token: invToken, password: 'ValidPassword123' },
        });
        assert.equal(acceptExp.status, 410);

        // 2. Expired password reset token
        const fp = await doReq('/auth/forgot-password', {
          method: 'POST',
          body: { email: 'owner@expiry.in' },
        });
        assert.equal(fp.status, 200);
        const rstToken = fp.json.data.devPreviewToken as string;
        const internalResets = (store as unknown as { resetByHash: Map<string, { expiresAt: string }> }).resetByHash;
        for (const row of internalResets.values()) {
          row.expiresAt = pastIso;
        }
        const useExpRst = await doReq('/auth/reset-password', {
          method: 'POST',
          body: { token: rstToken, newPassword: 'ValidPassword999' },
        });
        assert.equal(useExpRst.status, 400);
        assert.equal(useExpRst.json.error.code, 'RESET_TOKEN_INVALID');

        // 3. Expired session
        const sLogin = await doReq('/auth/login', {
          method: 'POST',
          body: { email: 'owner@expiry.in', password: 'OwnerPassword123' },
        });
        assert.equal(sLogin.status, 200);
        const sid = sLogin.json.data.sessionId as string;
        const internalSessions = (store as unknown as { sessionsById: Map<string, { expiresAt: string }> }).sessionsById;
        internalSessions.get(sid)!.expiresAt = pastIso;
        assert.equal((await doReq('/auth/me', { cookies: sLogin.cookies })).status, 401);

        // 4. Expired refresh token
        const rLogin = await doReq('/auth/login', {
          method: 'POST',
          body: { email: 'owner@expiry.in', password: 'OwnerPassword123' },
        });
        assert.equal(rLogin.status, 200);
        const rSid = rLogin.json.data.sessionId as string;
        const internalRefresh = (store as unknown as { refreshByHash: Map<string, { sessionId: string; expiresAt: string }> }).refreshByHash;
        for (const row of internalRefresh.values()) {
          if (row.sessionId === rSid) row.expiresAt = pastIso;
        }
        const expRef = await doReq('/auth/refresh', { method: 'POST', cookies: rLogin.cookies });
        assert.equal(expRef.status, 401);
        assert.equal(expRef.json.error.code, 'REFRESH_TOKEN_INVALID');
      },
    );
  });

  it('M2: blocks unknown/injected fields on strict schemas and ignores extra fields on onboard', async () => {
    const store = createIsolatedMemoryStore();
    await withTestApp(
      (app) => {
        app.use('/api/v1', createPhase2Router(store, { onboardingMaxRequests: 20 }));
        app.use('/api/v1', notFoundApiHandler);
      },
      async (_baseUrl, doReq) => {
        const fakeTenantId = '99999999-9999-4999-8999-999999999999';

        // Onboard currently strips unknown fields (non-.strict() schema) — verify injected id/role/isActive cannot take effect
        const onbRes = await doReq('/restaurants/onboard', {
          method: 'POST',
          body: {
            slug: 'inject-guard-cafe',
            legalName: 'Inject Guard Pvt Ltd',
            displayName: 'Inject Guard',
            ownerName: 'Owner',
            ownerEmail: 'owner@injectguard.in',
            ownerPassword: 'OwnerPassword123',
            gstRegistered: false,
            tenantId: fakeTenantId,
            role: 'SUPER_ADMIN',
            isActive: false,
          },
        });
        assert.equal(onbRes.status, 201);
        assert.notEqual(onbRes.json.data.restaurant.id, fakeTenantId);
        assert.equal(onbRes.json.data.restaurant.isActive, true);
        assert.equal(onbRes.json.data.session.role, 'OWNER');

        const owner: ClientSession = {
          cookies: onbRes.cookies,
          csrfToken: onbRes.json.data.session.csrfToken,
          tenantId: onbRes.json.data.restaurant.id,
          slug: onbRes.json.data.restaurant.slug,
          sessionId: onbRes.json.data.session.sessionId,
          membershipId: onbRes.json.data.session.membershipId,
        };

        // Strict endpoints must return 400 VALIDATION_ERROR
        const strictCat = await doReq('/menu/categories', {
          method: 'POST',
          session: owner,
          body: { name: 'Starters', tenantId: fakeTenantId },
        });
        assert.equal(strictCat.status, 400);
        assert.equal(strictCat.json.error.code, 'VALIDATION_ERROR');

        const validCat = await doReq('/menu/categories', {
          method: 'POST',
          session: owner,
          body: { name: 'Starters' },
        });
        assert.equal(validCat.status, 201);

        const strictItem = await doReq('/menu/items', {
          method: 'POST',
          session: owner,
          body: {
            categoryId: validCat.json.data.id,
            name: 'Dosa',
            pricePaise: 12000,
            tenantId: fakeTenantId,
          },
        });
        assert.equal(strictItem.status, 400);
        assert.equal(strictItem.json.error.code, 'VALIDATION_ERROR');

        const strictTable = await doReq('/tables', {
          method: 'POST',
          session: owner,
          body: { tableCode: 'T1', displayName: 'Table 1', tenantId: fakeTenantId },
        });
        assert.equal(strictTable.status, 400);
        assert.equal(strictTable.json.error.code, 'VALIDATION_ERROR');

        const strictInvite = await doReq('/staff/invites', {
          method: 'POST',
          session: owner,
          body: {
            email: 'staff@injectguard.in',
            fullName: 'Staff',
            role: 'WAITER',
            tenantId: fakeTenantId,
          },
        });
        assert.equal(strictInvite.status, 400);
        assert.equal(strictInvite.json.error.code, 'VALIDATION_ERROR');

        const strictAccept = await doReq('/auth/accept-invite', {
          method: 'POST',
          body: {
            token: 'z'.repeat(32),
            password: 'StrongPassword123',
            role: 'OWNER',
          },
        });
        assert.equal(strictAccept.status, 400);
        assert.equal(strictAccept.json.error.code, 'VALIDATION_ERROR');
      },
    );
  });

  it('M3: returns clean 400 validation errors (never 500) on malformed UUID path parameters', async () => {
    const store = createIsolatedMemoryStore();
    await withTestApp(
      (app) => {
        app.use('/api/v1', createPhase2Router(store));
        app.use('/api/v1', notFoundApiHandler);
      },
      async (_baseUrl, doReq) => {
        const owner = await onboardRestaurant(doReq, 'uuid-check-cafe', 'owner@uuidcheck.in');
        const badId = 'not-a-valid-uuid';

        for (const [method, path, body] of [
          ['PATCH', `/menu/categories/${badId}`, { name: 'Renamed' }],
          ['DELETE', `/menu/categories/${badId}`, undefined],
          ['PATCH', `/menu/items/${badId}`, { name: 'Renamed' }],
          ['PATCH', `/menu/items/${badId}/availability`, { isAvailable: false }],
          ['PATCH', `/tables/${badId}`, { displayName: 'Renamed' }],
          ['POST', `/tables/${badId}/qr/rotate`, undefined],
          ['PATCH', `/staff/${badId}/role`, { role: 'CASHIER' }],
          ['PATCH', `/staff/${badId}/status`, { isActive: false }],
          ['DELETE', `/staff/invites/${badId}`, undefined],
          ['DELETE', `/auth/sessions/${badId}`, undefined],
        ] as const) {
          const res = await doReq(path, { method, session: owner, body });
          assert.equal(res.status, 400, `${method} ${path} should return 400, got ${res.status}`);
          assert.equal(res.json.error.code, 'VALIDATION_ERROR');
        }
      },
    );
  });

  it('M4: resolves public QR menu strictly from the server-signed token payload (cannot cross into another tenant)', async () => {
    const store = createIsolatedMemoryStore();
    await withTestApp(
      (app) => {
        app.use('/api/v1', createPhase2Router(store, { onboardingMaxRequests: 20 }));
        app.use('/api/v1', notFoundApiHandler);
      },
      async (_baseUrl, doReq) => {
        const restA = await onboardRestaurant(doReq, 'qr-tenant-alpha', 'a@qrtenant.in');
        const restB = await onboardRestaurant(doReq, 'qr-tenant-beta', 'b@qrtenant.in');

        const tblA = await doReq('/tables', {
          method: 'POST',
          session: restA,
          body: { tableCode: 'A1', displayName: 'Alpha 1', seatingCapacity: 4 },
        });
        assert.equal(tblA.status, 201);
        const tokenA = tblA.json.data.token as string;

        const tblB = await doReq('/tables', {
          method: 'POST',
          session: restB,
          body: { tableCode: 'B1', displayName: 'Beta 1', seatingCapacity: 4 },
        });
        assert.equal(tblB.status, 201);

        // API route takes only the signed token — resolves strictly to Alpha, never Beta
        const pub = await doReq(`/public/qr/${encodeURIComponent(tokenA)}/menu`);
        assert.equal(pub.status, 200);
        assert.equal(pub.json.data.restaurant.slug, 'qr-tenant-alpha');
        assert.equal(pub.json.data.table.tableCode, 'A1');
        assert.notEqual(pub.json.data.restaurant.slug, 'qr-tenant-beta');
      },
    );
  });

  it('M5: verifies Cashfree webhook HTTP ingress (503 unconfigured, raw-body HMAC 202 vs reserialized/stale/bad 400)', async () => {
    // 1. Default unconfigured environment returns 503 PAYMENT_PROVIDER_NOT_CONFIGURED
    await withTestApp(
      (app) => {
        app.use('/api/v1', apiRouter);
      },
      async (_baseUrl, doReq) => {
        const res = await doReq('/webhooks/cashfree', { method: 'POST', body: { test: true } });
        assert.equal(res.status, 503);
        assert.equal(res.json.error.code, 'PAYMENT_PROVIDER_NOT_CONFIGURED');
      },
    );

    // 2. Isolated subprocess with dummy test-only secret (no real credentials)
    const script = `
      import assert from 'node:assert/strict';
      import crypto from 'node:crypto';
      import http from 'node:http';
      import express from 'express';
      import cookieParser from 'cookie-parser';
      import { apiRouter } from './server/routes/api.ts';
      import { requestIdMiddleware } from './server/middleware/security.ts';
      import { errorHandlerMiddleware } from './server/middleware/errorHandler.ts';

      const app = express();
      app.use(requestIdMiddleware);
      app.use(cookieParser());
      app.use(express.json({
        limit: '1mb',
        verify: (req, _res, buf) => { req.rawBody = buf.toString('utf8'); },
      }));
      app.use('/api/v1', apiRouter);
      app.use(errorHandlerMiddleware);

      const server = http.createServer(app);
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      const base = 'http://127.0.0.1:' + server.address().port + '/api/v1';
      const secret = process.env.CASHFREE_CLIENT_SECRET;
      const now = String(Date.now());
      const rawBody = '{"type": "PAYMENT_SUCCESS_WEBHOOK", "data": {"order_id": "bf_test_1"}}';
      const validSig = crypto.createHmac('sha256', secret).update(now + rawBody, 'utf8').digest('base64');

      try {
        // Exact raw body succeeds with 200 (Phase 5 verified webhook handler; unknown order is UNMATCHED)
        const okRes = await fetch(base + '/webhooks/cashfree', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-webhook-timestamp': now, 'x-webhook-signature': validSig },
          body: rawBody,
        });
        assert.equal(okRes.status, 200);
        assert.equal((await okRes.json()).data.processingStatus, 'UNMATCHED');

        // Whitespace-reserialized JSON body rejected with 400 INVALID_WEBHOOK_SIGNATURE
        const driftBody = JSON.stringify(JSON.parse(rawBody));
        const driftRes = await fetch(base + '/webhooks/cashfree', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-webhook-timestamp': now, 'x-webhook-signature': validSig },
          body: driftBody,
        });
        assert.equal(driftRes.status, 400);
        assert.equal((await driftRes.json()).error.code, 'INVALID_WEBHOOK_SIGNATURE');

        // Stale timestamp rejected with 400
        const staleTs = String(Date.now() - 10 * 60 * 1000);
        const staleSig = crypto.createHmac('sha256', secret).update(staleTs + rawBody, 'utf8').digest('base64');
        const staleRes = await fetch(base + '/webhooks/cashfree', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-webhook-timestamp': staleTs, 'x-webhook-signature': staleSig },
          body: rawBody,
        });
        assert.equal(staleRes.status, 400);
        assert.equal((await staleRes.json()).error.code, 'INVALID_WEBHOOK_SIGNATURE');

        // Bad signature rejected with 400
        const badRes = await fetch(base + '/webhooks/cashfree', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-webhook-timestamp': now, 'x-webhook-signature': 'invalid_sig==' },
          body: rawBody,
        });
        assert.equal(badRes.status, 400);
        assert.equal((await badRes.json()).error.code, 'INVALID_WEBHOOK_SIGNATURE');
      } finally {
        await new Promise((r) => server.close(r));
      }
    `;

    execFileSync(process.execPath, ['--input-type=module', '--import', 'tsx', '-e', script], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        NODE_ENV: 'test',
        CASHFREE_CLIENT_ID: 'cf_test_unit_only_id',
        CASHFREE_CLIENT_SECRET: 'cf_test_unit_only_secret_not_real',
      },
      stdio: 'pipe',
    });
  });
});
