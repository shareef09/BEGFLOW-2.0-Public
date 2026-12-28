import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  consumeDummyPasswordVerification,
  hashPassword,
  verifyPassword,
} from '../../server/modules/security/password.ts';
import { hasPermission } from '../../shared/constants/domain.ts';
import { inviteStaffSchema, passwordSchema } from '../../shared/validation/schemas.ts';

describe('BEGFLOW Phase 3 — scrypt Password Hashing & Policy', () => {
  it('hashes passwords with unique per-user salts and verifies timing-safely', async () => {
    const h1 = await hashPassword('StrongPass123');
    const h2 = await hashPassword('StrongPass123');

    assert.match(h1, /^scrypt\$16384\$8\$1\$/);
    assert.notEqual(h1, h2, 'Identical passwords must produce distinct salted hashes');
    assert.equal(await verifyPassword('StrongPass123', h1), true);
    assert.equal(await verifyPassword('WrongPass123', h1), false);
    assert.equal(await verifyPassword('StrongPass123', 'PENDING_PHASE3_PASSWORD_SETUP'), false);
    assert.equal(await verifyPassword('StrongPass123', 'scrypt$bad'), false);
    assert.equal(await verifyPassword('StrongPass123', `scrypt$999999$8$1$dummysalt000000$${'a'.repeat(86)}`), false);
    assert.equal(await verifyPassword('StrongPass123', `scrypt$12000$8$1$dummysalt000000$${'a'.repeat(86)}`), false);
    assert.equal(await verifyPassword('StrongPass123', `scrypt$16384$99$1$dummysalt000000$${'a'.repeat(86)}`), false);
    await consumeDummyPasswordVerification('AnyPassword123');
  });

  it('enforces strong password complexity rules', () => {
    assert.equal(passwordSchema.safeParse('StrongPass123').success, true);
    assert.equal(passwordSchema.safeParse('short1A').success, false);
    assert.equal(passwordSchema.safeParse('alllowercase123').success, false);
    assert.equal(passwordSchema.safeParse('ALLUPPERCASE123').success, false);
    assert.equal(passwordSchema.safeParse('NoNumbersHere').success, false);
  });
});

describe('BEGFLOW Phase 3 — Expanded RBAC Matrix (ADMIN & ORDER_MANAGER)', () => {
  it('grants ADMIN full tenant management while blocking platform Super Admin perms', () => {
    assert.equal(hasPermission('ADMIN', 'staff:manage'), true);
    assert.equal(hasPermission('ADMIN', 'tenant:settings:manage'), true);
    assert.equal(hasPermission('ADMIN', 'payments:refund'), true);
    assert.equal(hasPermission('ADMIN', 'platform:tenants:read'), false);
    assert.equal(hasPermission('ADMIN', 'platform:backups:read'), false);
  });

  it('scopes ORDER_MANAGER strictly to order operations and stock toggles', () => {
    assert.equal(hasPermission('ORDER_MANAGER', 'orders:create'), true);
    assert.equal(hasPermission('ORDER_MANAGER', 'orders:assign'), true);
    assert.equal(hasPermission('ORDER_MANAGER', 'orders:serve'), true);
    assert.equal(hasPermission('ORDER_MANAGER', 'menu:stock:toggle'), true);
    assert.equal(hasPermission('ORDER_MANAGER', 'menu:manage'), false);
    assert.equal(hasPermission('ORDER_MANAGER', 'tables:qr:rotate'), false);
    assert.equal(hasPermission('ORDER_MANAGER', 'staff:manage'), false);
    assert.equal(hasPermission('ORDER_MANAGER', 'tenant:settings:manage'), false);
    assert.equal(hasPermission('ORDER_MANAGER', 'audit:read'), false);
  });

  it('blocks SUPER_ADMIN from tenant staff invitations', () => {
    assert.equal(
      inviteStaffSchema.safeParse({
        email: 'evil@test.in',
        fullName: 'Evil',
        role: 'SUPER_ADMIN',
      }).success,
      false,
    );
    assert.equal(
      inviteStaffSchema.safeParse({
        email: 'lead@test.in',
        fullName: 'Order Lead',
        role: 'ORDER_MANAGER',
        expiresInHours: 48,
      }).success,
      true,
    );
  });
});
