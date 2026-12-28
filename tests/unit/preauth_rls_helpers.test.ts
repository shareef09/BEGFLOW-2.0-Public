import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PostgresCatalogStore } from '../../server/modules/catalog/postgresStore.ts';

/**
 * Step 2C no-DB regression tests for the four PostgreSQL FORCE RLS blockers.
 *
 * Honesty Rule: These tests verify fail-closed application guards and migration 0010
 * static security invariants WITHOUT PostgreSQL. Real PostgreSQL 16 execution lives in
 * tests/rls/tenant_isolation.test.ts and requires DATABASE_URL.
 */
describe('BEGFLOW Step 2C — Pre-Auth RLS Helper Security Invariants & Fail-Closed Guards (No DB)', () => {
  const migrationPath = path.resolve(process.cwd(), 'db/migrations/0010_preauth_rls_helpers.sql');

  it('rejects null-tenant appendAuditLog with explicit 403 AUDIT_TENANT_REQUIRED before touching DB', async () => {
    const store = new PostgresCatalogStore();
    await assert.rejects(
      () =>
        store.appendAuditLog({
          tenantId: null,
          actorUserId: null,
          actorRole: null,
          action: 'SYSTEM_TEST',
          entityType: 'system',
          entityId: null,
          metadata: {},
          requestId: 'step2c-null-audit',
        }),
      (err: unknown) => {
        const e = err as { statusCode?: number; code?: string };
        assert.equal(e.statusCode, 403);
        assert.equal(e.code, 'AUDIT_TENANT_REQUIRED');
        return true;
      },
    );
  });

  it('fails closed on invalid userId and malformed invite token hashes before touching DB', async () => {
    const store = new PostgresCatalogStore();

    assert.equal(await store.findActiveMembershipForLogin('not-a-uuid', 'sample-slug'), null);
    assert.equal(await store.getPublicInvitePreview('short-invalid-hash'), null);
    assert.equal(await store.getPublicInvitePreview('A'.repeat(64)), null, 'Uppercase non-sha256 hex must fail closed');

    await assert.rejects(
      () =>
        store.acceptStaffInvite({
          tokenHash: 'short-invalid-hash',
          passwordHash: 'unused-hash',
          requestId: 'step2c-bad-invite',
        }),
      (err: unknown) => {
        const e = err as { statusCode?: number; code?: string };
        assert.equal(e.statusCode, 404);
        assert.equal(e.code, 'INVITE_INVALID');
        return true;
      },
    );
  });

  it('verifies migration 0010 defines only 3 locked-down SECURITY DEFINER helpers without weakening RLS or audit_logs', () => {
    const sql = fs.readFileSync(migrationPath, 'utf8');
    const codeOnly = sql
      .split(/\r?\n/)
      .filter((line) => !line.trimStart().startsWith('--'))
      .join('\n');

    const expectedHelpers = [
      {
        name: 'public.bf_lookup_active_membership_for_login',
        sig: 'public.bf_lookup_active_membership_for_login(UUID, TEXT)',
      },
      {
        name: 'public.bf_lookup_public_invite_preview',
        sig: 'public.bf_lookup_public_invite_preview(TEXT)',
      },
      {
        name: 'public.bf_resolve_invite_tenant',
        sig: 'public.bf_resolve_invite_tenant(TEXT)',
      },
    ];

    const fnDefs = codeOnly.match(/CREATE OR REPLACE FUNCTION\s+[\w.]+/g) ?? [];
    assert.equal(fnDefs.length, expectedHelpers.length, 'Migration 0010 must define exactly 3 helper functions');

    for (const helper of expectedHelpers) {
      assert.ok(codeOnly.includes(`CREATE OR REPLACE FUNCTION ${helper.name}(`), `Missing ${helper.name}`);
      assert.ok(
        codeOnly.includes(`REVOKE ALL ON FUNCTION ${helper.sig} FROM PUBLIC;`),
        `Must revoke PUBLIC execute on ${helper.sig}`,
      );
      assert.ok(
        codeOnly.includes(`GRANT EXECUTE ON FUNCTION ${helper.sig} TO begflow_app;`),
        `Must grant execute strictly to begflow_app on ${helper.sig}`,
      );
    }

    const secDefCount = (codeOnly.match(/SECURITY DEFINER/g) ?? []).length;
    const searchPathCount = (codeOnly.match(/SET search_path = pg_catalog/g) ?? []).length;
    assert.equal(secDefCount, 3, 'All 3 helpers must be SECURITY DEFINER');
    assert.equal(searchPathCount, 3, 'All 3 helpers must pin search_path = pg_catalog');

    // Verify no policy weakening, table alteration, or audit_logs bypass exists in migration 0010.
    assert.equal(/ALTER TABLE|DROP POLICY|CREATE POLICY|DISABLE ROW LEVEL|NO FORCE ROW LEVEL/i.test(codeOnly), false);
    assert.equal(/\baudit_logs\b/i.test(codeOnly), false, 'Migration 0010 must not bypass audit_logs RLS');
    assert.equal(/\bGRANT\s+(SELECT|INSERT|UPDATE|DELETE|ALL)\s+ON\s+(?!FUNCTION)/i.test(codeOnly), false);

    // Ensure raw token hashes / passwords are never declared in RETURNS TABLE clauses.
    const returnBlocks = codeOnly.match(/RETURNS TABLE\s*\([\s\S]*?\)/g) ?? [];
    assert.equal(returnBlocks.length, 3);
    for (const block of returnBlocks) {
      assert.equal(/token_hash|password_hash/i.test(block), false, `Helper return block leaked sensitive column: ${block}`);
    }

    // Ensure all tables referenced inside SECURITY DEFINER function bodies are explicitly public-qualified.
    const bodies = [...codeOnly.matchAll(/AS \$\$([\s\S]*?)\$\$;/g)].map((m) => m[1]);
    assert.equal(bodies.length, 3, 'Expected 3 function bodies');
    const tableRefs = bodies.flatMap((body) =>
      [...body.matchAll(/\b(?:FROM|JOIN)\s+([a-zA-Z0-9_.]+)/gi)].map((m) => m[1]),
    );
    assert.ok(tableRefs.length >= 4);
    for (const ref of tableRefs) {
      assert.ok(ref.startsWith('public.'), `Unqualified table reference in SECURITY DEFINER helper: ${ref}`);
    }
  });
});
