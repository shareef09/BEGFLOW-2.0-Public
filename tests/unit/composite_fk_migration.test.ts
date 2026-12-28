import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

/**
 * Step 2D static regression checks for migration 0011 (no PostgreSQL required).
 *
 * Honesty Rule: Static SQL verification does NOT prove execution against PostgreSQL 16.
 * Real PostgreSQL 16 catalog and referential-integrity proofs live in
 * tests/rls/tenant_isolation.test.ts and require DATABASE_URL (and optionally MIGRATOR_DATABASE_URL).
 */
describe('BEGFLOW Step 2D — Composite FK Column-Targeted ON DELETE SET NULL (Static Check, No DB)', () => {
  const migrationsDir = path.resolve(process.cwd(), 'db/migrations');
  const migration0011Path = path.join(migrationsDir, '0011_fix_composite_fk_set_null.sql');

  it('defines column-targeted ON DELETE SET NULL (%I) for all 3 composite FKs without altering RLS or grants', () => {
    const sql = fs.readFileSync(migration0011Path, 'utf8');
    const codeOnly = sql
      .split(/\r?\n/)
      .filter((line) => !line.trimStart().startsWith('--'))
      .join('\n');

    // All 3 affected relationships and stable constraint names must be declared.
    const expectedSpecs = [
      ['orders', 'assigned_membership_id', 'tenant_memberships', 'orders_tenant_assigned_membership_fk'],
      ['order_status_history', 'actor_membership_id', 'tenant_memberships', 'order_status_history_tenant_actor_membership_fk'],
      ['print_jobs', 'kitchen_ticket_id', 'kitchen_tickets', 'print_jobs_tenant_kitchen_ticket_fk'],
    ] as const;

    for (const [srcTable, nullableCol, refTable, conName] of expectedSpecs) {
      assert.ok(codeOnly.includes(`'${srcTable}'`), `Missing source table ${srcTable}`);
      assert.ok(codeOnly.includes(`'${nullableCol}'`), `Missing nullable column ${nullableCol}`);
      assert.ok(codeOnly.includes(`'${refTable}'`), `Missing referenced table ${refTable}`);
      assert.ok(codeOnly.includes(`'${conName}'`), `Missing constraint name ${conName}`);
    }

    // Must use column-targeted ON DELETE SET NULL (<col>), never bare ON DELETE SET NULL.
    assert.ok(
      codeOnly.includes('FOREIGN KEY (tenant_id, %I) REFERENCES public.%I (tenant_id, id) ON DELETE SET NULL (%I)'),
      'Migration 0011 must add column-targeted ON DELETE SET NULL (%I) preserving tenant_id',
    );
    assert.equal(
      /ON DELETE SET NULL(?!\s*\()/.test(codeOnly),
      false,
      'Must not contain bare composite ON DELETE SET NULL',
    );

    // Must check confdelsetcols and conname for safe idempotent reruns.
    assert.ok(codeOnly.includes('confdelsetcols'), 'Must inspect pg_constraint.confdelsetcols for idempotency');
    assert.ok(codeOnly.includes('v_already_valid'), 'Must skip recreation when constraint is already valid');

    // Must not weaken RLS, policies, grants, functions, or drop unrelated data/columns.
    assert.equal(
      /DROP POLICY|CREATE POLICY|DISABLE ROW LEVEL|NO FORCE ROW LEVEL|GRANT\s+|REVOKE\s+|DROP TABLE|DROP COLUMN|DELETE FROM|TRUNCATE\s+|UPDATE\s+public\./i.test(
        codeOnly,
      ),
      false,
      'Migration 0011 must not alter RLS policies, grants, or table data',
    );

    // Worldwide SaaS rule: zero country-specific dependencies in this migration.
    assert.equal(/\b(INR|GST|CGST|SGST|India|Cashfree)\b/i.test(codeOnly), false);
  });

  it('preserves earlier migrations 0004 and 0005 intact and places 0011 after 0010 in lexical order', () => {
    const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();
    assert.ok(files.includes('0004_orders_payments_kitchen.sql'));
    assert.ok(files.includes('0005_printers_audit_backups.sql'));
    assert.ok(files.includes('0010_preauth_rls_helpers.sql'));
    assert.ok(files.includes('0011_fix_composite_fk_set_null.sql'));
    assert.ok(
      files.indexOf('0011_fix_composite_fk_set_null.sql') > files.indexOf('0010_preauth_rls_helpers.sql'),
      'Migration 0011 must run strictly after 0010',
    );

    // Confirm 0004 and 0005 still contain their original definitions (additive-only guarantee).
    const m0004 = fs.readFileSync(path.join(migrationsDir, '0004_orders_payments_kitchen.sql'), 'utf8');
    const m0005 = fs.readFileSync(path.join(migrationsDir, '0005_printers_audit_backups.sql'), 'utf8');
    assert.ok(
      m0004.includes('FOREIGN KEY (tenant_id, assigned_membership_id) REFERENCES tenant_memberships(tenant_id, id) ON DELETE SET NULL'),
    );
    assert.ok(
      m0004.includes('FOREIGN KEY (tenant_id, actor_membership_id) REFERENCES tenant_memberships(tenant_id, id) ON DELETE SET NULL'),
    );
    assert.ok(
      m0005.includes('FOREIGN KEY (tenant_id, kitchen_ticket_id) REFERENCES kitchen_tickets(tenant_id, id) ON DELETE SET NULL'),
    );
  });
});
