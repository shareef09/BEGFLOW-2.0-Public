import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ROLE_KEYS, ROLE_PERMISSION_MATRIX } from '../../shared/constants/domain.ts';
import {
  createMenuItemSchema,
  createTableSchema,
  gstinSchema,
  internationalPhoneSchema,
  onboardRestaurantSchema,
  reorderIdsSchema,
  safeImageUrlSchema,
  slugSchema,
  updateRestaurantProfileSchema,
} from '../../shared/validation/schemas.ts';
import { buildTableQrBundle } from '../../server/modules/catalog/qrService.ts';
import { verifyTableQrToken } from '../../server/modules/security/crypto.ts';
import { env } from '../../server/config/env.ts';

describe('BEGFLOW Phase 2 — Validation Schemas & Safety Rules', () => {
  it('validates restaurant slugs, Indian mobile numbers, and GSTIN strictly', () => {
    assert.equal(slugSchema.safeParse('dakshin-spice-01').success, true);
    assert.equal(slugSchema.safeParse('ab').success, false);
    assert.equal(slugSchema.safeParse('Bad Slug!').success, false);

    assert.equal(internationalPhoneSchema.safeParse('+91 98765 43210').data, '+919876543210');
    assert.equal(internationalPhoneSchema.safeParse('+1 (415) 555-0199').data, '+14155550199');
    assert.equal(internationalPhoneSchema.safeParse('9876543210').success, false);
    assert.equal(internationalPhoneSchema.safeParse('98765').success, false);

    assert.equal(gstinSchema.safeParse('36ABCDE1234F1Z5').success, true);
    assert.equal(gstinSchema.safeParse('INVALID').success, false);
  });

  it('blocks unsafe image URL schemes while accepting https/http and empty strings', () => {
    assert.equal(safeImageUrlSchema.safeParse('https://example.com/dosa.jpg').success, true);
    assert.equal(safeImageUrlSchema.safeParse('http://localhost:3000/img.png').success, true);
    assert.equal(safeImageUrlSchema.safeParse('').success, true);
    assert.equal(safeImageUrlSchema.safeParse('javascript:alert(1)').success, false);
    assert.equal(safeImageUrlSchema.safeParse('data:text/html,<script>alert(1)</script>').success, false);
    assert.equal(safeImageUrlSchema.safeParse('vbscript:msgbox(1)').success, false);
  });

  it('rejects unknown/injected fields via strict schemas on profile updates', () => {
    const valid = updateRestaurantProfileSchema.safeParse({
      displayName: 'New Name',
      defaultTaxRateBps: 500,
      postalCode: '500034',
    });
    assert.equal(valid.success, true);

    const injectedTenant = updateRestaurantProfileSchema.safeParse({
      displayName: 'Hack',
      tenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    });
    assert.equal(injectedTenant.success, false);

    const badPin = updateRestaurantProfileSchema.safeParse({ countryCode: 'IN', postalCode: '5000' });
    assert.equal(badPin.success, false);
  });

  it('validates onboarding, menu items, tables, and reorder schemas', () => {
    assert.equal(
      onboardRestaurantSchema.safeParse({
        slug: 'idli-house-blr',
        legalName: 'Idli House LLP',
        displayName: 'Idli House',
        ownerName: 'Ramesh Rao',
        ownerEmail: 'ramesh@idlihouse.in',
        ownerPassword: 'StrongPassword123',
        gstRegistered: false,
      }).success,
      true,
    );

    assert.equal(
      createMenuItemSchema.safeParse({
        categoryId: '11111111-1111-4111-8111-111111111111',
        name: 'Masala Dosa',
        pricePaise: 14900,
      }).success,
      true,
    );
    assert.equal(
      createMenuItemSchema.safeParse({
        categoryId: '11111111-1111-4111-8111-111111111111',
        name: 'Free Hack',
        pricePaise: 0,
      }).success,
      false,
    );

    assert.equal(
      createTableSchema.safeParse({
        tableCode: 'T-12',
        displayName: 'Patio 12',
        seatingCapacity: 4,
      }).success,
      true,
    );
    assert.equal(
      createTableSchema.safeParse({
        tableCode: 'T 12!',
        displayName: 'Bad Code',
      }).success,
      false,
    );

    assert.equal(reorderIdsSchema.safeParse({ orderedIds: [] }).success, false);
    assert.equal(reorderIdsSchema.safeParse({ orderedIds: ['not-a-uuid'] }).success, false);
  });
});

describe('BEGFLOW Phase 2 — QR Bundle Generation & Migration Parity (Static Check)', () => {
  it('generates a scannable PNG data URL, /q/:slug/:token path, and verifiable HMAC token', async () => {
    const bundle = await buildTableQrBundle(
      {
        id: '22222222-2222-4222-8222-222222222222',
        tenantId: '11111111-1111-4111-8111-111111111111',
        tableCode: 'T1',
        displayName: 'Window 1',
        seatingCapacity: 4,
        qrVersion: 2,
        qrRevokedAt: null,
        isActive: true,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      'dakshin-spice-hyd',
    );

    assert.match(bundle.qrDataUrl, /^data:image\/png;base64,/);
    assert.equal(bundle.orderPath, `/q/dakshin-spice-hyd/${bundle.token}`);

    const verified = verifyTableQrToken(bundle.token, env.qrSigningSecret);
    assert.equal(verified.valid, true);
    if (verified.valid) {
      assert.equal(verified.payload.tenantId, '11111111-1111-4111-8111-111111111111');
      assert.equal(verified.payload.tableId, '22222222-2222-4222-8222-222222222222');
      assert.equal(verified.payload.qrVersion, 2);
    }
  });

  it('seeds every RBAC role and permission from shared domain constants in migrations 0008 + 0009', () => {
    const sql0008 = fs.readFileSync(
      path.resolve(process.cwd(), 'db/migrations/0008_seed_roles.sql'),
      'utf8',
    );
    const sql0009 = fs.readFileSync(
      path.resolve(process.cwd(), 'db/migrations/0009_phase3_auth_staff_rbac.sql'),
      'utf8',
    );
    const sql = `${sql0008}\n${sql0009}`;
    for (const role of ROLE_KEYS) {
      assert.ok(sql.includes(`('${role}'`), `Migrations 0008+0009 must seed role ${role}`);
      for (const perm of ROLE_PERMISSION_MATRIX[role]) {
        assert.ok(
          sql.includes(`('${role}', '${perm}')`),
          `Migrations 0008+0009 must seed permission ${role} -> ${perm}`,
        );
      }
    }
  });
});
