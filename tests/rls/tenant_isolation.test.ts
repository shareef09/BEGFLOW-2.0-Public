import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, describe, it } from 'node:test';
import { Pool } from 'pg';
import { closeAppPool, withTenantTx } from '../../server/db/tenantContext.ts';
import { PostgresCatalogStore } from '../../server/modules/catalog/postgresStore.ts';
import { generateOpaqueToken, sha256Hex } from '../../server/modules/security/crypto.ts';
import { hashPassword } from '../../server/modules/security/password.ts';

/**
 * REAL PostgreSQL 16 Row Level Security (RLS) & Multi-Tenant Isolation Test Suite.
 *
 * Honesty Rule: These tests DO NOT execute inside environments without PostgreSQL.
 * Run against your local Docker PostgreSQL (Option A) connecting as unprivileged `begflow_app`:
 *   DATABASE_URL="postgres://begflow_app:<pw>@127.0.0.1:5432/begflow_dev" npm run test:rls
 */

const databaseUrl = process.env.DATABASE_URL;
const skipReason = databaseUrl
  ? undefined
  : 'PENDING: DATABASE_URL not set. Run on local Docker PostgreSQL (Option A) to execute real RLS proofs.';

// All 16 tenant-scoped + append-only audit tables protected by ENABLE + FORCE RLS.
const TENANT_AND_AUDIT_RLS_TABLES = [
  'tenants',
  'tenant_memberships',
  'staff_invites',
  'dining_tables',
  'menu_categories',
  'menu_items',
  'menu_item_variants',
  'orders',
  'order_items',
  'order_status_history',
  'payments',
  'kitchen_tickets',
  'print_bridge_devices',
  'printers',
  'print_jobs',
  'audit_logs',
] as const;

// Complete set of all 19 RLS-enabled tables (16 tenant/audit + 2 platform-only + shared rate-limit buckets).
const EXPECTED_RLS_TABLES = [
  ...TENANT_AND_AUDIT_RLS_TABLES,
  'backup_runs',
  'ai_diagnostic_reports',
  'rate_limit_buckets',
].sort();

// Tenant tables where begflow_app holds SELECT/INSERT/UPDATE (DELETE granted ONLY on
// menu_item_variants in migration 0014 for obsolete variant cleanup, still gated by FORCE RLS).
const TENANT_MUTABLE_TABLES = TENANT_AND_AUDIT_RLS_TABLES.filter(
  (t) => t !== 'audit_logs',
) as Exclude<(typeof TENANT_AND_AUDIT_RLS_TABLES)[number], 'audit_logs'>[];

const TENANT_SCOPED_DELETE_GRANTED_TABLES = new Set<string>(['menu_item_variants']);

const EXPECTED_RBAC_ROLES = [
  'ADMIN',
  'CASHIER',
  'KITCHEN_STAFF',
  'MANAGER',
  'ORDER_MANAGER',
  'OWNER',
  'SUPER_ADMIN',
  'WAITER',
] as const;

async function assertPgErrorCode(
  fn: () => Promise<unknown>,
  expectedCode: string,
  message: string,
): Promise<void> {
  await assert.rejects(
    fn,
    (err: unknown) => {
      const code = (err as { code?: string })?.code;
      assert.equal(code, expectedCode, `${message} (expected PG ${expectedCode}, got ${String(code)})`);
      return true;
    },
    message,
  );
}

describe('BEGFLOW Real PostgreSQL RLS Isolation Suite', { skip: skipReason }, () => {
  after(async () => {
    await closeAppPool();
  });

  it('1. verifies unprivileged role, ENABLE+FORCE RLS on all 19 tables, 8 RBAC roles, fail-closed unset/empty/malformed tenant_id, and privilege denials', async () => {
    const pool = new Pool({ connectionString: databaseUrl });
    const client = await pool.connect();
    try {
      // 1. Confirm runtime role is strictly unprivileged begflow_app
      const roleCheck = await client.query(
        'SELECT current_user, rolsuper, rolbypassrls, rolinherit FROM pg_roles WHERE rolname = current_user',
      );
      assert.equal(roleCheck.rows[0]?.current_user, 'begflow_app', 'Tests must connect as unprivileged begflow_app');
      assert.equal(roleCheck.rows[0]?.rolsuper, false, 'Runtime role must NOT be superuser');
      assert.equal(roleCheck.rows[0]?.rolbypassrls, false, 'Runtime role must NOT have BYPASSRLS');
      assert.equal(roleCheck.rows[0]?.rolinherit, false, 'Runtime role must NOT have INHERIT');

      // 2. Verify all 19 expected tables exist with BOTH ENABLE and FORCE ROW LEVEL SECURITY
      const rlsFlags = await client.query(
        `SELECT c.relname AS table_name, c.relrowsecurity, c.relforcerowsecurity
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname = ANY($1::text[])
         ORDER BY c.relname`,
        [EXPECTED_RLS_TABLES],
      );
      assert.equal(rlsFlags.rows.length, EXPECTED_RLS_TABLES.length, 'All 19 expected RLS tables must exist');
      for (const row of rlsFlags.rows) {
        assert.equal(row.relrowsecurity, true, `${row.table_name} must have ENABLE ROW LEVEL SECURITY`);
        assert.equal(row.relforcerowsecurity, true, `${row.table_name} must have FORCE ROW LEVEL SECURITY`);
      }

      // 3. Verify all 8 RBAC roles from migrations 0008 + 0009 are seeded
      const rolesRes = await client.query('SELECT key FROM roles ORDER BY key');
      const roleKeys = rolesRes.rows.map((r) => String(r.key));
      assert.deepEqual(roleKeys, [...EXPECTED_RBAC_ROLES]);

      // 4. Fail-closed: unset app.tenant_id returns 0 rows on ALL 16 tenant-scoped + audit tables
      await client.query('BEGIN');
      for (const tbl of TENANT_AND_AUDIT_RLS_TABLES) {
        const res = await client.query(`SELECT count(*)::int AS cnt FROM ${tbl}`);
        assert.equal(res.rows[0]?.cnt, 0, `Unset app.tenant_id must yield 0 rows on ${tbl}`);
      }
      await client.query('ROLLBACK');

      // 5. Fail-closed: empty string '' app.tenant_id returns 0 rows on ALL 16 tenant-scoped + audit tables
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id', '', true)");
      for (const tbl of TENANT_AND_AUDIT_RLS_TABLES) {
        const res = await client.query(`SELECT count(*)::int AS cnt FROM ${tbl}`);
        assert.equal(res.rows[0]?.cnt, 0, `Empty-string app.tenant_id must yield 0 rows on ${tbl}`);
      }
      await client.query('ROLLBACK');

      // 6. Malformed UUID in app.tenant_id fails closed (PG 22P02 invalid_text_representation)
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id', 'not-a-valid-uuid', true)");
      await assertPgErrorCode(
        () => client.query('SELECT count(*) FROM tenants'),
        '22P02',
        'Malformed UUID in app.tenant_id must fail closed with 22P02',
      );
      await client.query('ROLLBACK');

      // withTenantTx must also reject malformed UUID before executing any query
      await assert.rejects(
        () => withTenantTx('not-a-valid-uuid', async () => 'unreachable'),
        'withTenantTx must reject non-UUID tenantId',
      );

      // 7. Schema privilege denial: begflow_app must NOT create objects in schema public
      await client.query('BEGIN');
      await assertPgErrorCode(
        () => client.query('CREATE TABLE public.__begflow_should_fail (id int)'),
        '42501',
        'begflow_app must NOT have CREATE on schema public',
      );
      await client.query('ROLLBACK');

      // 8. Sensitive shared-table privilege denials (roles, role_permissions, payment_webhook_events)
      for (const [label, sql] of [
        ['INSERT roles', "INSERT INTO roles (key, description) VALUES ('EVIL', 'nope')"],
        ['UPDATE roles', "UPDATE roles SET description = 'tampered' WHERE key = 'WAITER'"],
        ['DELETE roles', "DELETE FROM roles WHERE key = 'WAITER'"],
        ['INSERT role_permissions', "INSERT INTO role_permissions (role_key, permission_key) VALUES ('WAITER', 'staff:manage')"],
        ['UPDATE role_permissions', "UPDATE role_permissions SET permission_key = 'staff:manage' WHERE role_key = 'WAITER'"],
        ['DELETE role_permissions', "DELETE FROM role_permissions WHERE role_key = 'WAITER'"],
        ['UPDATE payment_webhook_events', "UPDATE payment_webhook_events SET event_type = 'tampered' WHERE true"],
        ['DELETE payment_webhook_events', 'DELETE FROM payment_webhook_events WHERE true'],
      ] as const) {
        await client.query('BEGIN');
        await assertPgErrorCode(() => client.query(sql), '42501', `begflow_app denied ${label}`);
        await client.query('ROLLBACK');
      }

      // 9. Audit log immutability & DELETE denial on global identity/session tables
      for (const [label, sql] of [
        ['UPDATE audit_logs', "UPDATE audit_logs SET action = 'tampered' WHERE true"],
        ['DELETE audit_logs', 'DELETE FROM audit_logs WHERE true'],
        ['TRUNCATE audit_logs', 'TRUNCATE TABLE audit_logs'],
        ['DELETE users', 'DELETE FROM users WHERE true'],
        ['DELETE sessions', 'DELETE FROM sessions WHERE true'],
        ['DELETE refresh_tokens', 'DELETE FROM refresh_tokens WHERE true'],
        ['DELETE password_reset_tokens', 'DELETE FROM password_reset_tokens WHERE true'],
      ] as const) {
        await client.query('BEGIN');
        await assertPgErrorCode(() => client.query(sql), '42501', `begflow_app denied ${label}`);
        await client.query('ROLLBACK');
      }

      // 10. Platform-only tables must deny SELECT, INSERT, UPDATE, and DELETE to begflow_app
      for (const tbl of ['backup_runs', 'ai_diagnostic_reports'] as const) {
        for (const [op, sql] of [
          ['SELECT', `SELECT count(*) FROM ${tbl}`],
          [
            'INSERT',
            tbl === 'backup_runs'
              ? `INSERT INTO backup_runs (provider_type, storage_key, sha256_checksum, size_bytes, status) VALUES ('local_encrypted', 'k', 'abc', 1, 'COMPLETED')`
              : `INSERT INTO ai_diagnostic_reports (created_by_user_id, summary) VALUES (gen_random_uuid(), 'nope')`,
          ],
          ['UPDATE', `UPDATE ${tbl} SET id = id WHERE true`],
          ['DELETE', `DELETE FROM ${tbl} WHERE true`],
        ] as const) {
          await client.query('BEGIN');
          await assertPgErrorCode(() => client.query(sql), '42501', `begflow_app denied ${op} on ${tbl}`);
          await client.query('ROLLBACK');
        }
      }
    } finally {
      client.release();
      await pool.end();
    }
  });

  it('1B. verifies shared rate-limit buckets are FORCE-RLS protected and concurrent increments are atomic', async () => {
    const pool = new Pool({ connectionString: databaseUrl, max: 12 });
    const keyHash = crypto.createHash('sha256').update(crypto.randomUUID()).digest('hex');
    const increment = () => pool.query(
      `INSERT INTO rate_limit_buckets (key_hash, request_count, reset_at, updated_at)
       VALUES ($1, 1, now() + interval '1 minute', now())
       ON CONFLICT (key_hash) DO UPDATE
       SET request_count = rate_limit_buckets.request_count + 1,
           updated_at = now()
       RETURNING request_count`,
      [keyHash],
    );
    try {
      const results = await Promise.all(Array.from({ length: 20 }, () => increment()));
      const counts = results.map((r) => Number(r.rows[0]?.request_count)).sort((a, b) => a - b);
      assert.deepEqual(counts, Array.from({ length: 20 }, (_, i) => i + 1));
      const stored = await pool.query(
        'SELECT request_count FROM rate_limit_buckets WHERE key_hash = $1',
        [keyHash],
      );
      assert.equal(Number(stored.rows[0]?.request_count), 20);
    } finally {
      await pool.query('DELETE FROM rate_limit_buckets WHERE key_hash = $1', [keyHash]).catch(() => undefined);
      await pool.end();
    }
  });

  it('2. proves cross-tenant READ, INSERT, UPDATE, DELETE, and audit-log immutability across ALL 16 tenant/audit RLS tables for two separate restaurants', async () => {
    const store = new PostgresCatalogStore();
    const runTag = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const slugA = `rls-a-${runTag}`;
    const slugB = `rls-b-${runTag}`;
    const emailA = `owner-a-${runTag}@begflow-rls.local`;
    const emailB = `owner-b-${runTag}@begflow-rls.local`;
    const ownerHashA = await hashPassword('OwnerAPassword123');
    const ownerHashB = await hashPassword('OwnerBPassword123');

    // Onboard Restaurant A & Restaurant B via real FORCE RLS transaction path
    const tenantA = await store.onboardRestaurant({
      slug: slugA,
      legalName: 'RLS Test Restaurant A Pvt Ltd',
      displayName: 'RLS Restaurant A',
      ownerName: 'Owner A',
      ownerEmail: emailA,
      ownerPasswordHash: ownerHashA,
      gstRegistered: true,
      gstin: '36ABCDE1234F1Z5',
      defaultTaxRateBps: 500,
      requestId: `rls-req-a-${runTag}`,
    });

    // Duplicate email must fail 409 EMAIL_ALREADY_REGISTERED without modifying Owner A
    await assert.rejects(
      async () => {
        await store.onboardRestaurant({
          slug: `rls-dup-${runTag}`,
          legalName: 'Attacker Pvt Ltd',
          displayName: 'Attacker',
          ownerName: 'Overwritten',
          ownerEmail: emailA,
          ownerPasswordHash: await hashPassword('AttackerPassword123'),
          gstRegistered: false,
          defaultTaxRateBps: 500,
          requestId: `rls-req-dup-${runTag}`,
        });
      },
      (err: unknown) =>
        typeof err === 'object' &&
        err !== null &&
        'code' in err &&
        (err as { code?: string }).code === 'EMAIL_ALREADY_REGISTERED',
    );

    const tenantB = await store.onboardRestaurant({
      slug: slugB,
      legalName: 'RLS Test Restaurant B Pvt Ltd',
      displayName: 'RLS Restaurant B',
      ownerName: 'Owner B',
      ownerEmail: emailB,
      ownerPasswordHash: ownerHashB,
      gstRegistered: false,
      defaultTaxRateBps: 500,
      requestId: `rls-req-b-${runTag}`,
    });

    const actorA = {
      tenantId: tenantA.restaurant.id,
      userId: tenantA.ownerUser.id,
      membershipId: tenantA.membership.id,
      role: 'OWNER' as const,
      requestId: `rls-a-${runTag}`,
    };
    const actorB = {
      tenantId: tenantB.restaurant.id,
      userId: tenantB.ownerUser.id,
      membershipId: tenantB.membership.id,
      role: 'OWNER' as const,
      requestId: `rls-b-${runTag}`,
    };

    // Session creation & lookup under FORCE RLS
    const rawSessionToken = generateOpaqueToken(32);
    const tokenHash = sha256Hex(rawSessionToken);
    const csrfHash = sha256Hex(generateOpaqueToken(32));
    await store.createSession({
      userId: tenantA.ownerUser.id,
      tenantId: tenantA.restaurant.id,
      tokenHash,
      csrfTokenHash: csrfHash,
      role: 'OWNER',
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });
    const lookedUp = await store.findActiveSessionByTokenHash(tokenHash);
    assert.ok(lookedUp, 'findActiveSessionByTokenHash must succeed under FORCE RLS');
    assert.equal(lookedUp.tenantId, tenantA.restaurant.id);
    assert.equal(lookedUp.userName, 'Owner A');

    // Disabling GST clears stored gstin to null in PostgreSQL
    const updatedA = await store.updateRestaurantProfile(actorA, { gstRegistered: false });
    assert.equal(updatedA.gstRegistered, false);
    assert.equal(updatedA.gstin, null);

    // Seed Restaurant A catalog & invite via PostgresCatalogStore
    const catA = await store.createCategory(actorA, {
      name: 'Starters',
      sortOrder: 0,
      isActive: true,
    });
    const itemA = await store.createMenuItem(actorA, {
      categoryId: catA.id,
      name: 'Idli Roast',
      pricePaise: 12000,
      taxRateBps: 500,
      isVeg: true,
      isAvailable: true,
      sortOrder: 0,
    });
    const tableA = await store.createTable(actorA, {
      tableCode: 'T1',
      displayName: 'Table 1',
      seatingCapacity: 4,
    });
    const inviteA = await store.createStaffInvite(actorA, {
      email: `chef-a-${runTag}@begflow-rls.local`,
      fullName: 'Chef A',
      role: 'KITCHEN_STAFF',
      tokenHash: sha256Hex(generateOpaqueToken(32)),
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });

    // Seed Restaurant A records across remaining RLS tables (variants, orders, payments, kitchen, printers, audit_logs)
    const seededIds = await withTenantTx(tenantA.restaurant.id, async (tx) => {
      const varRes = await tx.query(
        `INSERT INTO menu_item_variants (tenant_id, menu_item_id, label, price_delta_paise, is_available)
         VALUES ($1, $2, 'Extra Ghee', 3000, true) RETURNING id`,
        [tenantA.restaurant.id, itemA.id],
      );
      const ordRes = await tx.query(
        `INSERT INTO orders (tenant_id, table_id, order_number, status, idempotency_key, subtotal_paise, cgst_paise, sgst_paise, total_paise, currency_code)
         VALUES ($1, $2, $3, 'PAID', $4, 12000, 300, 300, 12600, 'INR') RETURNING id`,
        [tenantA.restaurant.id, tableA.id, `ORD-${runTag}`, `idem-ord-${runTag}`],
      );
      const orderId = String(ordRes.rows[0].id);
      const oiRes = await tx.query(
        `INSERT INTO order_items (tenant_id, order_id, menu_item_id, item_name_snapshot, unit_price_paise_snapshot, tax_rate_bps_snapshot, quantity, line_subtotal_paise, line_tax_paise, line_total_paise)
         VALUES ($1, $2, $3, 'Idli Roast', 12000, 500, 1, 12000, 600, 12600) RETURNING id`,
        [tenantA.restaurant.id, orderId, itemA.id],
      );
      const oshRes = await tx.query(
        `INSERT INTO order_status_history (tenant_id, order_id, from_status, to_status, actor_type)
         VALUES ($1, $2, 'PAYMENT_PENDING', 'PAID', 'SYSTEM_WEBHOOK') RETURNING id`,
        [tenantA.restaurant.id, orderId],
      );
      const payRes = await tx.query(
        `INSERT INTO payments (tenant_id, order_id, provider, cf_order_id, amount_paise, currency_code, status)
         VALUES ($1, $2, 'CASHFREE', $3, 12600, 'INR', 'PAID') RETURNING id`,
        [tenantA.restaurant.id, orderId, `cf_${runTag}`],
      );
      const kotRes = await tx.query(
        `INSERT INTO kitchen_tickets (tenant_id, order_id, kot_number, status)
         VALUES ($1, $2, $3, 'QUEUED') RETURNING id`,
        [tenantA.restaurant.id, orderId, `KOT-${runTag}`],
      );
      const kotId = String(kotRes.rows[0].id);
      const brRes = await tx.query(
        `INSERT INTO print_bridge_devices (tenant_id, device_name, os_platform, device_token_hash)
         VALUES ($1, 'Counter PC', 'WINDOWS', $2) RETURNING id`,
        [tenantA.restaurant.id, sha256Hex(generateOpaqueToken(24))],
      );
      const bridgeId = String(brRes.rows[0].id);
      const prRes = await tx.query(
        `INSERT INTO printers (tenant_id, bridge_device_id, name, transport, endpoint_hint, paper_width_mm)
         VALUES ($1, $2, 'Kitchen Thermal', 'USB', 'USB001', 80) RETURNING id`,
        [tenantA.restaurant.id, bridgeId],
      );
      const printerId = String(prRes.rows[0].id);
      const pjRes = await tx.query(
        `INSERT INTO print_jobs (tenant_id, printer_id, kitchen_ticket_id, idempotency_key, payload_escpos_base64, status)
         VALUES ($1, $2, $3, $4, 'RVM=', 'QUEUED') RETURNING id`,
        [tenantA.restaurant.id, printerId, kotId, `idem-pj-${runTag}`],
      );
      const audRes = await tx.query(
        `SELECT id FROM audit_logs WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 1`,
        [tenantA.restaurant.id],
      );
      return {
        variantId: String(varRes.rows[0].id),
        orderId,
        orderItemId: String(oiRes.rows[0].id),
        orderStatusHistoryId: String(oshRes.rows[0].id),
        paymentId: String(payRes.rows[0].id),
        kitchenTicketId: kotId,
        bridgeDeviceId: bridgeId,
        printerId,
        printJobId: String(pjRes.rows[0].id),
        auditLogId: String(audRes.rows[0].id),
      };
    });

    // Seed one Restaurant B category to verify tenant_id reassignment via UPDATE is blocked
    const catB = await store.createCategory(actorB, {
      name: 'B Desserts',
      sortOrder: 0,
      isActive: true,
    });

    // A. Application-layer READ isolation via PostgresCatalogStore
    assert.equal((await store.listCategories(actorB)).length, 1, 'Tenant B sees only its own category');
    assert.equal((await store.listMenuItems(actorB)).length, 0);
    assert.equal((await store.listTables(actorB)).length, 0);
    assert.equal((await store.listStaffInvites(actorB)).length, 0);
    assert.equal((await store.listStaffMembers(actorB)).length, 1, 'Tenant B sees only its own owner membership');

    const rowIdsByTable: Record<(typeof TENANT_AND_AUDIT_RLS_TABLES)[number], string> = {
      tenants: tenantA.restaurant.id,
      tenant_memberships: tenantA.membership.id,
      staff_invites: inviteA.id,
      dining_tables: tableA.id,
      menu_categories: catA.id,
      menu_items: itemA.id,
      menu_item_variants: seededIds.variantId,
      orders: seededIds.orderId,
      order_items: seededIds.orderItemId,
      order_status_history: seededIds.orderStatusHistoryId,
      payments: seededIds.paymentId,
      kitchen_tickets: seededIds.kitchenTicketId,
      print_bridge_devices: seededIds.bridgeDeviceId,
      printers: seededIds.printerId,
      print_jobs: seededIds.printJobId,
      audit_logs: seededIds.auditLogId,
    };

    const pool = new Pool({ connectionString: databaseUrl });
    const client = await pool.connect();
    try {
      // B. Direct SQL cross-tenant READ isolation across ALL 16 tenant/audit RLS tables
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantB.restaurant.id]);
      for (const tbl of TENANT_AND_AUDIT_RLS_TABLES) {
        const col = tbl === 'tenants' ? 'id' : 'tenant_id';
        const leak = await client.query(
          `SELECT count(*)::int AS cnt FROM ${tbl} WHERE ${col} = $1`,
          [tenantA.restaurant.id],
        );
        assert.equal(leak.rows[0]?.cnt, 0, `Cross-tenant READ must return 0 rows on ${tbl}`);
      }
      await client.query('ROLLBACK');

      // C. Direct SQL cross-tenant INSERT isolation — RLS WITH CHECK must reject with PG 42501
      const crossInserts: Array<[string, string, unknown[]]> = [
        [
          'tenants',
          `INSERT INTO tenants (id, slug, legal_name, display_name) VALUES ($1, $2, 'Forged Co', 'Forged')`,
          [tenantA.restaurant.id, `forged-t-${runTag}`],
        ],
        [
          'tenant_memberships',
          `INSERT INTO tenant_memberships (tenant_id, user_id, role_key) VALUES ($1, $2, 'WAITER')`,
          [tenantA.restaurant.id, tenantB.ownerUser.id],
        ],
        [
          'staff_invites',
          `INSERT INTO staff_invites (tenant_id, email, full_name, role_key, invite_token_hash, invited_by_membership_id, expires_at)
           VALUES ($1, $2, 'Forged Staff', 'WAITER', $3, $4, now() + interval '1 day')`,
          [tenantA.restaurant.id, `forged-${runTag}@rls.local`, sha256Hex(generateOpaqueToken(24)), tenantA.membership.id],
        ],
        [
          'menu_categories',
          `INSERT INTO menu_categories (tenant_id, name, sort_order, is_active) VALUES ($1, 'Forged Cat', 0, true)`,
          [tenantA.restaurant.id],
        ],
        [
          'menu_items',
          `INSERT INTO menu_items (tenant_id, category_id, name, price_paise, tax_rate_bps) VALUES ($1, $2, 'Forged Item', 1000, 500)`,
          [tenantA.restaurant.id, catA.id],
        ],
        [
          'menu_item_variants',
          `INSERT INTO menu_item_variants (tenant_id, menu_item_id, label, price_delta_paise) VALUES ($1, $2, 'Forged Var', 100)`,
          [tenantA.restaurant.id, itemA.id],
        ],
        [
          'dining_tables',
          `INSERT INTO dining_tables (tenant_id, table_code, display_name, seating_capacity) VALUES ($1, 'HACK99', 'Forged Table', 2)`,
          [tenantA.restaurant.id],
        ],
        [
          'orders',
          `INSERT INTO orders (tenant_id, table_id, order_number, status, idempotency_key, subtotal_paise, cgst_paise, sgst_paise, total_paise, currency_code)
           VALUES ($1, $2, $3, 'DRAFT', $4, 1000, 25, 25, 1050, 'INR')`,
          [tenantA.restaurant.id, tableA.id, `FORGED-${runTag}`, `idem-f-${runTag}`],
        ],
        [
          'order_items',
          `INSERT INTO order_items (tenant_id, order_id, menu_item_id, item_name_snapshot, unit_price_paise_snapshot, tax_rate_bps_snapshot, quantity, line_subtotal_paise, line_tax_paise, line_total_paise)
           VALUES ($1, $2, $3, 'Forged', 1000, 500, 1, 1000, 50, 1050)`,
          [tenantA.restaurant.id, seededIds.orderId, itemA.id],
        ],
        [
          'order_status_history',
          `INSERT INTO order_status_history (tenant_id, order_id, from_status, to_status, actor_type)
           VALUES ($1, $2, 'PAID', 'CANCELLED', 'STAFF')`,
          [tenantA.restaurant.id, seededIds.orderId],
        ],
        [
          'payments',
          `INSERT INTO payments (tenant_id, order_id, provider, cf_order_id, amount_paise, currency_code, status)
           VALUES ($1, $2, 'CASHFREE', $3, 12600, 'INR', 'PAID')`,
          [tenantA.restaurant.id, seededIds.orderId, `cf_forged_${runTag}`],
        ],
        [
          'kitchen_tickets',
          `INSERT INTO kitchen_tickets (tenant_id, order_id, kot_number, status)
           VALUES ($1, $2, $3, 'QUEUED')`,
          [tenantA.restaurant.id, seededIds.orderId, `KOT-F-${runTag}`],
        ],
        [
          'print_bridge_devices',
          `INSERT INTO print_bridge_devices (tenant_id, device_name, os_platform, device_token_hash)
           VALUES ($1, 'Forged PC', 'WINDOWS', $2)`,
          [tenantA.restaurant.id, sha256Hex(generateOpaqueToken(24))],
        ],
        [
          'printers',
          `INSERT INTO printers (tenant_id, bridge_device_id, name, transport, endpoint_hint, paper_width_mm)
           VALUES ($1, $2, 'Forged Printer', 'USB', 'USB999', 80)`,
          [tenantA.restaurant.id, seededIds.bridgeDeviceId],
        ],
        [
          'print_jobs',
          `INSERT INTO print_jobs (tenant_id, printer_id, kitchen_ticket_id, idempotency_key, payload_escpos_base64, status)
           VALUES ($1, $2, $3, $4, 'RVM=', 'QUEUED')`,
          [tenantA.restaurant.id, seededIds.printerId, seededIds.kitchenTicketId, `idem-fpj-${runTag}`],
        ],
        [
          'audit_logs',
          `INSERT INTO audit_logs (tenant_id, action, entity_type, entity_id, request_id)
           VALUES ($1, 'FORGED_EVENT', 'TENANT', $2, 'rls-forged')`,
          [tenantA.restaurant.id, tenantA.restaurant.id],
        ],
      ];

      for (const [label, sql, params] of crossInserts) {
        await client.query('BEGIN');
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantB.restaurant.id]);
        await assertPgErrorCode(
          () => client.query(sql, params),
          '42501',
          `Cross-tenant INSERT with Restaurant A tenant_id must fail 42501 on ${label}`,
        );
        await client.query('ROLLBACK');
      }

      // D. Direct SQL cross-tenant UPDATE isolation across all 15 mutable RLS tables (must affect 0 rows)
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantB.restaurant.id]);
      for (const tbl of TENANT_MUTABLE_TABLES) {
        const res = await client.query(`UPDATE ${tbl} SET id = id WHERE id = $1`, [rowIdsByTable[tbl]]);
        assert.equal(res.rowCount, 0, `Tenant B UPDATE on Tenant A ${tbl} must affect 0 rows`);
      }
      await client.query('ROLLBACK');

      // Reassigning own row's tenant_id to Restaurant A must fail WITH CHECK (PG 42501)
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantB.restaurant.id]);
      await assertPgErrorCode(
        () =>
          client.query('UPDATE menu_categories SET tenant_id = $1 WHERE id = $2', [
            tenantA.restaurant.id,
            catB.id,
          ]),
        '42501',
        'Tenant B must NOT reassign its own category tenant_id to Tenant A',
      );
      await client.query('ROLLBACK');

      // E. Targeted audit_logs immutability against an ACTUAL Restaurant A row ID (as both B and A)
      for (const [label, scopeTenantId] of [
        ['Tenant B', tenantB.restaurant.id],
        ['Tenant A (owner)', tenantA.restaurant.id],
      ] as const) {
        await client.query('BEGIN');
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [scopeTenantId]);
        await client.query('SAVEPOINT audit_update_check');
        try {
          await assertPgErrorCode(
            () =>
              client.query("UPDATE audit_logs SET action = 'tampered' WHERE id = $1", [
                seededIds.auditLogId,
              ]),
            '42501',
            `${label} must NOT UPDATE actual audit_logs row`,
          );
        } finally {
          await client.query('ROLLBACK TO SAVEPOINT audit_update_check');
          await client.query('RELEASE SAVEPOINT audit_update_check');
        }
        await client.query('SAVEPOINT audit_delete_check');
        try {
          await assertPgErrorCode(
            () => client.query('DELETE FROM audit_logs WHERE id = $1', [seededIds.auditLogId]),
            '42501',
            `${label} must NOT DELETE actual audit_logs row`,
          );
        } finally {
          await client.query('ROLLBACK TO SAVEPOINT audit_delete_check');
          await client.query('RELEASE SAVEPOINT audit_delete_check');
        }
        await client.query('ROLLBACK');
      }

      // F. DELETE isolation across ALL 16 tables:
      //    - 15 tables have NO DELETE privilege for begflow_app -> must raise PG 42501.
      //    - menu_item_variants intentionally holds DELETE (migration 0014 for deleteItemVariant)
      //      -> FORCE RLS must block cross-tenant deletion (rowCount === 0).
      for (const tbl of TENANT_AND_AUDIT_RLS_TABLES) {
        await client.query('BEGIN');
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantB.restaurant.id]);
        if (TENANT_SCOPED_DELETE_GRANTED_TABLES.has(tbl)) {
          const delRes = await client.query(`DELETE FROM ${tbl} WHERE id = $1`, [rowIdsByTable[tbl]]);
          assert.equal(
            delRes.rowCount,
            0,
            `Cross-tenant DELETE on ${tbl} must affect 0 rows under FORCE RLS`,
          );
        } else {
          await assertPgErrorCode(
            () => client.query(`DELETE FROM ${tbl} WHERE id = $1`, [rowIdsByTable[tbl]]),
            '42501',
            `begflow_app must be strictly denied DELETE (42501) on ${tbl}`,
          );
        }
        await client.query('ROLLBACK');
      }

      // G. Confirm Restaurant A data is completely intact after all cross-tenant attacks
      const intactProfile = await store.getRestaurantProfile(actorA);
      const intactCats = await store.listCategories(actorA);
      const intactItems = await store.listMenuItems(actorA);
      const intactTables = await store.listTables(actorA);
      const intactVariantCount = await withTenantTx(tenantA.restaurant.id, async (tx) => {
        const res = await tx.query(
          'SELECT count(*)::int AS cnt FROM menu_item_variants WHERE id = $1',
          [seededIds.variantId],
        );
        return Number(res.rows[0]?.cnt ?? 0);
      });
      assert.equal(intactProfile.displayName, 'RLS Restaurant A');
      assert.equal(intactCats[0]?.name, 'Starters');
      assert.equal(intactItems[0]?.pricePaise, 12000);
      assert.equal(intactTables[0]?.displayName, 'Table 1');
      assert.equal(intactVariantCount, 1, 'Tenant A menu_item_variants row must remain intact');
    } finally {
      client.release();
      await pool.end();
      await store.revokeSessionByTokenHash(tokenHash);
    }
  });

  it('3. verifies pooled-connection tenant context resets cleanly after COMMIT and ROLLBACK (zero leakage across requests)', async () => {
    const store = new PostgresCatalogStore();
    const runTag = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const tenant = await store.onboardRestaurant({
      slug: `rls-pool-${runTag}`,
      legalName: 'RLS Pool Reset Pvt Ltd',
      displayName: 'RLS Pool Reset',
      ownerName: 'Pool Owner',
      ownerEmail: `pool-owner-${runTag}@begflow-rls.local`,
      ownerPasswordHash: await hashPassword('PoolOwnerPassword123'),
      gstRegistered: false,
      defaultTaxRateBps: 500,
      requestId: `rls-pool-${runTag}`,
    });

    const singlePool = new Pool({ connectionString: databaseUrl, max: 1 });
    try {
      // 1. After COMMIT, same backend PID must have cleared app.tenant_id and see 0 rows
      const c1 = await singlePool.connect();
      const pid1 = (await c1.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      await c1.query('BEGIN');
      await c1.query("SELECT set_config('app.tenant_id', $1, true)", [tenant.restaurant.id]);
      const seenA = await c1.query('SELECT count(*)::int AS cnt FROM tenants WHERE id = $1', [
        tenant.restaurant.id,
      ]);
      assert.equal(seenA.rows[0]?.cnt, 1, 'Tenant A row visible inside scoped transaction');
      await c1.query('COMMIT');
      c1.release();

      const c2 = await singlePool.connect();
      const pid2 = (await c2.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      assert.equal(pid2, pid1, 'Pool(max=1) must reuse the exact same PostgreSQL connection');
      const afterCommitSetting = (
        await c2.query("SELECT current_setting('app.tenant_id', true) AS val")
      ).rows[0].val;
      assert.ok(!afterCommitSetting, 'app.tenant_id must be empty/null after COMMIT');
      const afterCommitCount = await c2.query('SELECT count(*)::int AS cnt FROM tenants');
      assert.equal(afterCommitCount.rows[0]?.cnt, 0, 'Reused connection after COMMIT must see 0 tenants');

      // 2. After ROLLBACK, same backend PID must also clear app.tenant_id and see 0 rows
      await c2.query('BEGIN');
      await c2.query("SELECT set_config('app.tenant_id', $1, true)", [tenant.restaurant.id]);
      await c2.query('ROLLBACK');
      c2.release();

      const c3 = await singlePool.connect();
      const pid3 = (await c3.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      assert.equal(pid3, pid1, 'Pool(max=1) must reuse the exact same PostgreSQL connection after ROLLBACK');
      const afterRollbackSetting = (
        await c3.query("SELECT current_setting('app.tenant_id', true) AS val")
      ).rows[0].val;
      assert.ok(!afterRollbackSetting, 'app.tenant_id must be empty/null after ROLLBACK');
      const afterRollbackCount = await c3.query('SELECT count(*)::int AS cnt FROM tenants');
      assert.equal(afterRollbackCount.rows[0]?.cnt, 0, 'Reused connection after ROLLBACK must see 0 tenants');
      c3.release();
    } finally {
      await singlePool.end();
    }
  });

  it('4. verifies Phase 3 PostgreSQL auth flows under FORCE RLS with real scrypt hashes (refresh reuse, invite hierarchy, password change/reset, staff revocation, lockout reset)', async () => {
    const store = new PostgresCatalogStore();
    const runTag = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const ownerEmail = `p3-owner-${runTag}@begflow-rls.local`;

    const ownerOnboard = await store.onboardRestaurant({
      slug: `rls-p3-${runTag}`,
      legalName: 'RLS Phase 3 Bistro Pvt Ltd',
      displayName: 'RLS Phase 3 Bistro',
      ownerName: 'P3 Owner',
      ownerEmail,
      ownerPasswordHash: await hashPassword('P3OwnerPassword123'),
      gstRegistered: false,
      defaultTaxRateBps: 500,
      requestId: `rls-p3-onboard-${runTag}`,
    });
    const ownerActor = {
      tenantId: ownerOnboard.restaurant.id,
      userId: ownerOnboard.ownerUser.id,
      membershipId: ownerOnboard.membership.id,
      role: 'OWNER' as const,
      requestId: `rls-p3-${runTag}`,
    };

    // 1. Refresh-token rotation & replay/reuse detection
    const accessHash1 = sha256Hex(generateOpaqueToken(32));
    const refreshHash1 = sha256Hex(generateOpaqueToken(32));
    await store.createSession({
      userId: ownerOnboard.ownerUser.id,
      tenantId: ownerOnboard.restaurant.id,
      tokenHash: accessHash1,
      csrfTokenHash: sha256Hex(generateOpaqueToken(32)),
      role: 'OWNER',
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      refreshTokenHash: refreshHash1,
      refreshExpiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    });

    const accessHash2 = sha256Hex(generateOpaqueToken(32));
    const refreshHash2 = sha256Hex(generateOpaqueToken(32));
    const rotated = await store.rotateRefreshToken({
      presentedRefreshHash: refreshHash1,
      newRefreshHash: refreshHash2,
      newRefreshExpiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      newAccessTokenHash: accessHash2,
      newCsrfTokenHash: sha256Hex(generateOpaqueToken(32)),
      newAccessExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
      requestId: `rls-p3-rot-${runTag}`,
    });
    assert.equal(rotated.status, 'rotated');

    const replay = await store.rotateRefreshToken({
      presentedRefreshHash: refreshHash1,
      newRefreshHash: sha256Hex(generateOpaqueToken(32)),
      newRefreshExpiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      newAccessTokenHash: sha256Hex(generateOpaqueToken(32)),
      newCsrfTokenHash: sha256Hex(generateOpaqueToken(32)),
      newAccessExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
      requestId: `rls-p3-replay-${runTag}`,
    });
    assert.equal(replay.status, 'reused');
    assert.equal(await store.findActiveSessionByTokenHash(accessHash2), null, 'Reused token must revoke active session');

    // 2. Owner cannot self-deactivate (CANNOT_DEACTIVATE_SELF) and last active Owner cannot be demoted (LAST_OWNER_REQUIRED)
    await assert.rejects(
      () => store.setStaffActiveStatus(ownerActor, ownerOnboard.membership.id, false),
      (err: unknown) => (err as { code?: string })?.code === 'CANNOT_DEACTIVATE_SELF',
    );
    await assert.rejects(
      () => store.updateStaffRole(ownerActor, ownerOnboard.membership.id, 'MANAGER'),
      (err: unknown) => (err as { code?: string })?.code === 'LAST_OWNER_REQUIRED',
    );

    // 3. Atomic updateUserPassword keeps current session valid & revokes other device session + refresh
    const curAccess = sha256Hex(generateOpaqueToken(32));
    const otherAccess = sha256Hex(generateOpaqueToken(32));
    const otherRefresh = sha256Hex(generateOpaqueToken(32));
    const curSess = await store.createSession({
      userId: ownerOnboard.ownerUser.id,
      tenantId: ownerOnboard.restaurant.id,
      tokenHash: curAccess,
      csrfTokenHash: sha256Hex(generateOpaqueToken(32)),
      role: 'OWNER',
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });
    await store.createSession({
      userId: ownerOnboard.ownerUser.id,
      tenantId: ownerOnboard.restaurant.id,
      tokenHash: otherAccess,
      csrfTokenHash: sha256Hex(generateOpaqueToken(32)),
      role: 'OWNER',
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      refreshTokenHash: otherRefresh,
      refreshExpiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    });
    await store.updateUserPassword({
      actor: ownerActor,
      newPasswordHash: await hashPassword('P3NewOwnerPassword456'),
      currentSessionId: curSess.id,
    });
    assert.ok(await store.findActiveSessionByTokenHash(curAccess), 'Current session stays valid after password change');
    assert.equal(await store.findActiveSessionByTokenHash(otherAccess), null, 'Other session revoked after password change');

    // 4. ADMIN invite hierarchy & staff deactivation revoking sessions (exercises acceptStaffInvite under FORCE RLS)
    const adminInviteTokenHash = sha256Hex(generateOpaqueToken(32));
    await store.createStaffInvite(ownerActor, {
      email: `p3-admin1-${runTag}@begflow-rls.local`,
      fullName: 'P3 Admin 1',
      role: 'ADMIN',
      tokenHash: adminInviteTokenHash,
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });
    const adminJoined = await store.acceptStaffInvite({
      tokenHash: adminInviteTokenHash,
      passwordHash: await hashPassword('P3AdminPassword123'),
      requestId: `rls-p3-accept-${runTag}`,
    });
    const pendingAdmin2 = await store.createStaffInvite(ownerActor, {
      email: `p3-admin2-${runTag}@begflow-rls.local`,
      fullName: 'P3 Admin 2',
      role: 'ADMIN',
      tokenHash: sha256Hex(generateOpaqueToken(32)),
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });
    const adminActor = {
      tenantId: ownerOnboard.restaurant.id,
      userId: adminJoined.userId,
      membershipId: adminJoined.membershipId,
      role: 'ADMIN' as const,
      requestId: `rls-p3-admin-${runTag}`,
    };
    await assert.rejects(
      () => store.revokeStaffInvite(adminActor, pendingAdmin2.id),
      (err: unknown) => (err as { code?: string })?.code === 'ROLE_HIERARCHY_FORBIDDEN',
    );
    await assert.rejects(
      () => store.setStaffActiveStatus(adminActor, ownerOnboard.membership.id, false),
      (err: unknown) => (err as { code?: string })?.code === 'ROLE_HIERARCHY_FORBIDDEN',
    );
    await store.revokeStaffInvite(ownerActor, pendingAdmin2.id);

    const adminAccess = sha256Hex(generateOpaqueToken(32));
    await store.createSession({
      userId: adminJoined.userId,
      tenantId: ownerOnboard.restaurant.id,
      tokenHash: adminAccess,
      csrfTokenHash: sha256Hex(generateOpaqueToken(32)),
      role: 'ADMIN',
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });
    await store.setStaffActiveStatus(ownerActor, adminJoined.membershipId, false);
    assert.equal(await store.findActiveSessionByTokenHash(adminAccess), null, 'Deactivated staff session must be revoked');

    // 5. Issuing a 2nd password reset token invalidates the 1st unused token
    const rstHash1 = sha256Hex(generateOpaqueToken(32));
    const rstHash2 = sha256Hex(generateOpaqueToken(32));
    await store.createPasswordResetToken({
      userId: ownerOnboard.ownerUser.id,
      tokenHash: rstHash1,
      expiresAt: new Date(Date.now() + 30 * 60 * 1000),
    });
    await store.createPasswordResetToken({
      userId: ownerOnboard.ownerUser.id,
      tokenHash: rstHash2,
      expiresAt: new Date(Date.now() + 30 * 60 * 1000),
    });
    const oldConsumed = await store.consumePasswordResetAndUpdateHash({
      tokenHash: rstHash1,
      newPasswordHash: await hashPassword('SupersededPassword123'),
      requestId: `rls-p3-rst-old-${runTag}`,
    });
    assert.equal(oldConsumed, null, 'Superseded reset token must be rejected');

    const newConsumed = await store.consumePasswordResetAndUpdateHash({
      tokenHash: rstHash2,
      newPasswordHash: await hashPassword('LatestResetPassword789'),
      requestId: `rls-p3-rst-new-${runTag}`,
    });
    assert.ok(newConsumed, 'Latest reset token must succeed');

    // 6. Expired lockout counter resets to 1 instead of immediately re-locking on 1 typo
    const pool = new Pool({ connectionString: databaseUrl });
    try {
      await pool.query(
        `UPDATE users SET failed_login_attempts = 5, locked_until = now() - interval '1 second' WHERE id = $1`,
        [ownerOnboard.ownerUser.id],
      );
    } finally {
      await pool.end();
    }
    const failAfterExpiry = await store.recordLoginFailure(
      ownerOnboard.ownerUser.id,
      5,
      15 * 60 * 1000,
    );
    assert.equal(failAfterExpiry.lockedUntil, null, 'First typo after lockout expiry must not immediately re-lock');

    await store.revokeSessionByTokenHash(curAccess);
  });

  it('5. verifies Step 2C FORCE RLS blockers end-to-end (helper privileges, login membership lookup, invite preview, atomic acceptStaffInvite, null-tenant audit fail-closed)', async () => {
    const store = new PostgresCatalogStore();
    const runTag = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;

    const pool = new Pool({ connectionString: databaseUrl });
    try {
      // 1. Verify all 3 migration 0010 SECURITY DEFINER helpers have pinned search_path & least-privilege EXECUTE
      const helperNames = [
        'bf_lookup_active_membership_for_login',
        'bf_lookup_public_invite_preview',
        'bf_resolve_invite_tenant',
      ];
      const procRes = await pool.query(
        `SELECT p.oid, p.proname, p.prosecdef, p.proconfig,
                has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
                has_function_privilege('begflow_app', p.oid, 'EXECUTE') AS app_exec
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.proname = ANY($1::text[])
         ORDER BY p.proname`,
        [helperNames],
      );
      assert.equal(procRes.rows.length, 3, 'All 3 migration 0010 helper functions must exist');
      for (const row of procRes.rows) {
        assert.equal(row.prosecdef, true, `${row.proname} must be SECURITY DEFINER`);
        assert.ok(
          Array.isArray(row.proconfig) && row.proconfig.includes('search_path=pg_catalog'),
          `${row.proname} must pin search_path=pg_catalog`,
        );
        assert.equal(row.public_exec, false, `${row.proname} must NOT be executable by PUBLIC`);
        assert.equal(row.app_exec, true, `${row.proname} must be executable by begflow_app`);
      }

      // Onboard two separate restaurants for cross-tenant Step 2C regression checks
      const slugA = `s2c-a-${runTag}`;
      const slugB = `s2c-b-${runTag}`;
      const tenantA = await store.onboardRestaurant({
        slug: slugA,
        legalName: 'Step 2C Restaurant A Pvt Ltd',
        displayName: 'Step 2C Bistro A',
        ownerName: 'Owner 2C A',
        ownerEmail: `s2c-owner-a-${runTag}@begflow-rls.local`,
        ownerPasswordHash: await hashPassword('Owner2CAPass123'),
        gstRegistered: false,
        defaultTaxRateBps: 500,
        requestId: `s2c-onb-a-${runTag}`,
      });
      const tenantB = await store.onboardRestaurant({
        slug: slugB,
        legalName: 'Step 2C Restaurant B Pvt Ltd',
        displayName: 'Step 2C Bistro B',
        ownerName: 'Owner 2C B',
        ownerEmail: `s2c-owner-b-${runTag}@begflow-rls.local`,
        ownerPasswordHash: await hashPassword('Owner2CBPass123'),
        gstRegistered: false,
        defaultTaxRateBps: 500,
        requestId: `s2c-onb-b-${runTag}`,
      });
      const actorA = {
        tenantId: tenantA.restaurant.id,
        userId: tenantA.ownerUser.id,
        membershipId: tenantA.membership.id,
        role: 'OWNER' as const,
        requestId: `s2c-act-a-${runTag}`,
      };

      // 2. Blocker 1: findActiveMembershipForLogin
      const loginBySlug = await store.findActiveMembershipForLogin(
        tenantA.ownerUser.id,
        `  ${slugA.toUpperCase()}  `,
      );
      assert.ok(loginBySlug, 'Valid login lookup by slug must succeed under FORCE RLS');
      assert.equal(loginBySlug.tenantId, tenantA.restaurant.id);
      assert.equal(loginBySlug.tenantSlug, slugA);
      assert.equal(loginBySlug.role, 'OWNER');

      const loginNoSlug = await store.findActiveMembershipForLogin(tenantA.ownerUser.id);
      assert.ok(loginNoSlug, 'Valid login lookup without slug must succeed under FORCE RLS');
      assert.equal(loginNoSlug.tenantId, tenantA.restaurant.id);

      const loginWrongSlug = await store.findActiveMembershipForLogin(tenantA.ownerUser.id, slugB);
      assert.equal(loginWrongSlug, null, 'User A must NOT resolve membership in Restaurant B');
      assert.equal(await store.findActiveMembershipForLogin('not-a-uuid', slugA), null);

      // 3. Blocker 2: getPublicInvitePreview (valid, expired, revoked, accepted, invalid)
      const validRawToken = generateOpaqueToken(32);
      const validHash = sha256Hex(validRawToken);
      const validInvite = await store.createStaffInvite(actorA, {
        email: `s2c-waiter-${runTag}@begflow-rls.local`,
        fullName: 'Waiter 2C',
        role: 'WAITER',
        tokenHash: validHash,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      });

      const revokedHash = sha256Hex(generateOpaqueToken(32));
      const revokedInvite = await store.createStaffInvite(actorA, {
        email: `s2c-revoked-${runTag}@begflow-rls.local`,
        fullName: 'Revoked 2C',
        role: 'CASHIER',
        tokenHash: revokedHash,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      });
      await store.revokeStaffInvite(actorA, revokedInvite.id);

      const expiredHash = sha256Hex(generateOpaqueToken(32));
      await store.createStaffInvite(actorA, {
        email: `s2c-expired-${runTag}@begflow-rls.local`,
        fullName: 'Expired 2C',
        role: 'WAITER',
        tokenHash: expiredHash,
        expiresAt: new Date(Date.now() - 60 * 1000),
      });

      const preview = await store.getPublicInvitePreview(validHash);
      assert.ok(preview, 'Valid invite preview must succeed under FORCE RLS');
      assert.equal(preview.tenantSlug, slugA);
      assert.equal(preview.restaurantName, 'Step 2C Bistro A');
      assert.equal(preview.role, 'WAITER');
      assert.equal('inviteTokenHash' in preview, false);
      assert.equal('tenantId' in preview, false);
      assert.equal('id' in preview, false);
      assert.equal(await store.getPublicInvitePreview(revokedHash), null, 'Revoked invite preview must return null');
      assert.equal(await store.getPublicInvitePreview(expiredHash), null, 'Expired invite preview must return null');
      assert.equal(await store.getPublicInvitePreview(sha256Hex(generateOpaqueToken(32))), null);

      // Confirm direct SELECT on staff_invites without app.tenant_id is still strictly 0 rows
      const noCtxInvites = await pool.query('SELECT count(*)::int AS cnt FROM staff_invites');
      assert.equal(noCtxInvites.rows[0]?.cnt, 0, 'staff_invites FORCE RLS must stay fail-closed');

      // 4. Blocker 3: acceptStaffInvite (cross-tenant DB isolation, expired/revoked/reused, success, deactivated login)
      const clientB = await pool.connect();
      try {
        await clientB.query('BEGIN');
        await clientB.query("SELECT set_config('app.tenant_id', $1, true)", [tenantB.restaurant.id]);
        const crossLock = await clientB.query(
          `SELECT id FROM staff_invites WHERE id = $1`,
          [validInvite.id],
        );
        assert.equal(crossLock.rowCount, 0, 'Restaurant B must NOT read or lock Restaurant A invite');
        await clientB.query('ROLLBACK');
      } finally {
        clientB.release();
      }

      await assert.rejects(
        () =>
          store.acceptStaffInvite({
            tokenHash: revokedHash,
            passwordHash: 'unused-hash',
            requestId: `s2c-acc-rev-${runTag}`,
          }),
        (err: unknown) => (err as { code?: string })?.code === 'INVITE_EXPIRED_OR_USED',
      );
      await assert.rejects(
        () =>
          store.acceptStaffInvite({
            tokenHash: expiredHash,
            passwordHash: 'unused-hash',
            requestId: `s2c-acc-exp-${runTag}`,
          }),
        (err: unknown) => (err as { code?: string })?.code === 'INVITE_EXPIRED_OR_USED',
      );
      await assert.rejects(
        () =>
          store.acceptStaffInvite({
            tokenHash: sha256Hex(generateOpaqueToken(32)),
            passwordHash: 'unused-hash',
            requestId: `s2c-acc-miss-${runTag}`,
          }),
        (err: unknown) => (err as { code?: string })?.code === 'INVITE_INVALID',
      );

      const accepted = await store.acceptStaffInvite({
        tokenHash: validHash,
        fullName: 'Waiter 2C Joined',
        passwordHash: await hashPassword('Waiter2CPass123'),
        requestId: `s2c-acc-ok-${runTag}`,
      });
      assert.equal(accepted.tenantId, tenantA.restaurant.id, 'Invite must bind strictly to Restaurant A');
      assert.equal(accepted.tenantSlug, slugA);
      assert.equal(accepted.role, 'WAITER');

      // Accepted invite can no longer be previewed or re-accepted
      assert.equal(await store.getPublicInvitePreview(validHash), null);
      await assert.rejects(
        () =>
          store.acceptStaffInvite({
            tokenHash: validHash,
            passwordHash: 'unused-hash',
            requestId: `s2c-acc-reuse-${runTag}`,
          }),
        (err: unknown) => (err as { code?: string })?.code === 'INVITE_EXPIRED_OR_USED',
      );

      // Deactivated membership must return null from findActiveMembershipForLogin
      await store.setStaffActiveStatus(actorA, accepted.membershipId, false);
      assert.equal(await store.findActiveMembershipForLogin(accepted.userId, slugA), null);

      // 5. Blocker 4: null-tenant appendAuditLog fails closed; direct NULL insert still denied 42501; tenant-scoped works
      await assert.rejects(
        () =>
          store.appendAuditLog({
            tenantId: null,
            actorUserId: tenantA.ownerUser.id,
            actorRole: null,
            action: 'NULL_TENANT_SHOULD_FAIL',
            entityType: 'system',
            entityId: null,
            metadata: {},
            requestId: `s2c-null-aud-${runTag}`,
          }),
        (err: unknown) => {
          const e = err as { statusCode?: number; code?: string };
          assert.equal(e.statusCode, 403);
          assert.equal(e.code, 'AUDIT_TENANT_REQUIRED');
          return true;
        },
      );

      await assertPgErrorCode(
        () =>
          pool.query(
            `INSERT INTO audit_logs (tenant_id, action, entity_type, request_id)
             VALUES (NULL, 'RAW_NULL_SHOULD_FAIL', 'system', $1)`,
            [`s2c-raw-null-${runTag}`],
          ),
        '42501',
        'Direct NULL tenant_id INSERT into audit_logs must remain denied by FORCE RLS',
      );

      const scopedAudit = await store.appendAuditLog({
        tenantId: tenantA.restaurant.id,
        actorUserId: tenantA.ownerUser.id,
        actorRole: 'OWNER',
        action: 'STEP2C_TENANT_AUDIT_OK',
        entityType: 'tenant',
        entityId: tenantA.restaurant.id,
        metadata: { check: 'ok' },
        requestId: `s2c-ok-aud-${runTag}`,
      });
      assert.equal(scopedAudit.tenantId, tenantA.restaurant.id);

      const tenantBAuditClient = await pool.connect();
      try {
        await tenantBAuditClient.query('BEGIN');
        await tenantBAuditClient.query("SELECT set_config('app.tenant_id', $1, true)", [tenantB.restaurant.id]);
        const leakAudit = await tenantBAuditClient.query(
          `SELECT count(*)::int AS cnt FROM audit_logs WHERE id = $1`,
          [scopedAudit.id],
        );
        assert.equal(leakAudit.rows[0]?.cnt, 0, 'Restaurant B must NOT read Restaurant A audit row');
        await tenantBAuditClient.query('ROLLBACK');
      } finally {
        tenantBAuditClient.release();
      }
    } finally {
      await pool.end();
    }
  });

  it('6. verifies Step 2D composite FKs use column-targeted ON DELETE SET NULL (<nullable_col>), preserve cross-tenant 23503, and allow NULL nullable FKs', async () => {
    const store = new PostgresCatalogStore();
    const runTag = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const pool = new Pool({ connectionString: databaseUrl });

    try {
      // 1. Inspect pg_constraint metadata for all 3 fixed composite FKs (PostgreSQL 15+/16 confdelsetcols)
      const fkSpecs = [
        {
          srcTable: 'orders',
          nullableCol: 'assigned_membership_id',
          refTable: 'tenant_memberships',
          conName: 'orders_tenant_assigned_membership_fk',
        },
        {
          srcTable: 'order_status_history',
          nullableCol: 'actor_membership_id',
          refTable: 'tenant_memberships',
          conName: 'order_status_history_tenant_actor_membership_fk',
        },
        {
          srcTable: 'print_jobs',
          nullableCol: 'kitchen_ticket_id',
          refTable: 'kitchen_tickets',
          conName: 'print_jobs_tenant_kitchen_ticket_fk',
        },
      ] as const;

      for (const spec of fkSpecs) {
        const res = await pool.query(
          `SELECT
             c.conname,
             c.confdeltype,
             (
               SELECT array_agg(a.attname::text ORDER BY k.ord)
               FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
               JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum AND NOT a.attisdropped
             ) AS src_cols,
             (
               SELECT array_agg(a.attname::text ORDER BY k.ord)
               FROM unnest(c.confkey) WITH ORDINALITY AS k(attnum, ord)
               JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.attnum AND NOT a.attisdropped
             ) AS ref_cols,
             (
               SELECT array_agg(a.attname::text ORDER BY k.ord)
               FROM unnest(c.confdelsetcols) WITH ORDINALITY AS k(attnum, ord)
               JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum AND NOT a.attisdropped
             ) AS del_set_cols,
             pg_get_constraintdef(c.oid) AS def
           FROM pg_constraint c
           JOIN pg_class rel ON rel.oid = c.conrelid
           JOIN pg_namespace ns ON ns.oid = rel.relnamespace
           JOIN pg_class refrel ON refrel.oid = c.confrelid
           JOIN pg_namespace refns ON refns.oid = refrel.relnamespace
           WHERE ns.nspname = 'public'
             AND rel.relname = $1
             AND refns.nspname = 'public'
             AND refrel.relname = $2
             AND c.contype = 'f'`,
          [spec.srcTable, spec.refTable],
        );

        const matching = res.rows.filter(
          (r) =>
            Array.isArray(r.src_cols) &&
            r.src_cols.length === 2 &&
            r.src_cols[0] === 'tenant_id' &&
            r.src_cols[1] === spec.nullableCol,
        );
        assert.equal(matching.length, 1, `Expected exactly one composite FK on ${spec.srcTable}(tenant_id, ${spec.nullableCol})`);
        const fk = matching[0];
        assert.equal(fk.conname, spec.conName);
        assert.equal(fk.confdeltype, 'n', `${spec.conName} must use ON DELETE SET NULL`);
        assert.deepEqual(fk.ref_cols, ['tenant_id', 'id']);
        assert.deepEqual(
          fk.del_set_cols,
          [spec.nullableCol],
          `${spec.conName} confdelsetcols must target ONLY ${spec.nullableCol}, never tenant_id`,
        );
        assert.ok(
          String(fk.def).includes(`ON DELETE SET NULL (${spec.nullableCol})`),
          `${spec.conName} definition must include column-targeted ON DELETE SET NULL (${spec.nullableCol})`,
        );
      }

      // 2. Verify cross-tenant composite FK rejection (23503) and NULL nullable FK acceptance (MATCH SIMPLE)
      const tenantA = await store.onboardRestaurant({
        slug: `s2d-a-${runTag}`,
        legalName: 'Step 2D Restaurant A',
        displayName: 'Step 2D A',
        ownerName: 'Owner 2D A',
        ownerEmail: `s2d-owner-a-${runTag}@begflow-rls.local`,
        ownerPasswordHash: await hashPassword('Owner2DAPass123'),
        gstRegistered: false,
        defaultTaxRateBps: 500,
        requestId: `s2d-a-${runTag}`,
      });
      const tenantB = await store.onboardRestaurant({
        slug: `s2d-b-${runTag}`,
        legalName: 'Step 2D Restaurant B',
        displayName: 'Step 2D B',
        ownerName: 'Owner 2D B',
        ownerEmail: `s2d-owner-b-${runTag}@begflow-rls.local`,
        ownerPasswordHash: await hashPassword('Owner2DBPass123'),
        gstRegistered: false,
        defaultTaxRateBps: 500,
        requestId: `s2d-b-${runTag}`,
      });

      const actorA = {
        tenantId: tenantA.restaurant.id,
        userId: tenantA.ownerUser.id,
        membershipId: tenantA.membership.id,
        role: 'OWNER' as const,
        requestId: `s2d-act-a-${runTag}`,
      };
      const actorB = {
        tenantId: tenantB.restaurant.id,
        userId: tenantB.ownerUser.id,
        membershipId: tenantB.membership.id,
        role: 'OWNER' as const,
        requestId: `s2d-act-b-${runTag}`,
      };

      const tableA = await store.createTable(actorA, {
        tableCode: 'T1',
        displayName: 'Table 1',
        seatingCapacity: 4,
      });
      const tableB = await store.createTable(actorB, {
        tableCode: 'T1',
        displayName: 'Table 1',
        seatingCapacity: 4,
      });

      // Seed a Restaurant B kitchen ticket to test cross-tenant print_jobs rejection
      const kotB = await withTenantTx(tenantB.restaurant.id, async (tx) => {
        const ordB = await tx.query(
          `INSERT INTO orders (tenant_id, table_id, order_number, status, idempotency_key, subtotal_paise, cgst_paise, sgst_paise, total_paise, currency_code)
           VALUES ($1, $2, $3, 'PAID', $4, 1000, 0, 0, 1000, 'INR') RETURNING id`,
          [tenantB.restaurant.id, tableB.id, `ORD-B-${runTag}`, `idem-b-${runTag}`],
        );
        const kot = await tx.query(
          `INSERT INTO kitchen_tickets (tenant_id, order_id, kot_number, status)
           VALUES ($1, $2, $3, 'QUEUED') RETURNING id`,
          [tenantB.restaurant.id, ordB.rows[0].id, `KOT-B-${runTag}`],
        );
        return String(kot.rows[0].id);
      });

      await withTenantTx(tenantA.restaurant.id, async (tx) => {
        const brA = await tx.query(
          `INSERT INTO print_bridge_devices (tenant_id, device_name, os_platform, device_token_hash)
           VALUES ($1, 'Counter PC', 'WINDOWS', $2) RETURNING id`,
          [tenantA.restaurant.id, sha256Hex(generateOpaqueToken(24))],
        );
        const prA = await tx.query(
          `INSERT INTO printers (tenant_id, bridge_device_id, name, transport, endpoint_hint, paper_width_mm)
           VALUES ($1, $2, 'Main Printer', 'USB', 'USB001', 80) RETURNING id`,
          [tenantA.restaurant.id, brA.rows[0].id],
        );

        // Cross-tenant FK references must fail with PG 23503 inside tenant A
        await tx.query('SAVEPOINT sp_cross_ord');
        await assertPgErrorCode(
          () =>
            tx.query(
              `INSERT INTO orders (tenant_id, table_id, order_number, status, idempotency_key, assigned_membership_id, subtotal_paise, cgst_paise, sgst_paise, total_paise, currency_code)
               VALUES ($1, $2, $3, 'PAID', $4, $5, 1000, 0, 0, 1000, 'INR')`,
              [tenantA.restaurant.id, tableA.id, `ORD-X-${runTag}`, `idem-x-${runTag}`, tenantB.membership.id],
            ),
          '23503',
          'orders.assigned_membership_id must reject cross-tenant membership',
        );
        await tx.query('ROLLBACK TO SAVEPOINT sp_cross_ord');

        // Valid NULL nullable FK on orders succeeds (MATCH SIMPLE)
        const ordA = await tx.query(
          `INSERT INTO orders (tenant_id, table_id, order_number, status, idempotency_key, assigned_membership_id, subtotal_paise, cgst_paise, sgst_paise, total_paise, currency_code)
           VALUES ($1, $2, $3, 'PAID', $4, NULL, 1000, 0, 0, 1000, 'INR') RETURNING id`,
          [tenantA.restaurant.id, tableA.id, `ORD-A-${runTag}`, `idem-a-${runTag}`],
        );
        const orderIdA = String(ordA.rows[0].id);

        await tx.query('SAVEPOINT sp_cross_osh');
        await assertPgErrorCode(
          () =>
            tx.query(
              `INSERT INTO order_status_history (tenant_id, order_id, from_status, to_status, actor_membership_id, actor_type)
               VALUES ($1, $2, 'PAYMENT_PENDING', 'PAID', $3, 'STAFF')`,
              [tenantA.restaurant.id, orderIdA, tenantB.membership.id],
            ),
          '23503',
          'order_status_history.actor_membership_id must reject cross-tenant membership',
        );
        await tx.query('ROLLBACK TO SAVEPOINT sp_cross_osh');

        // Valid NULL actor_membership_id succeeds (e.g. webhook transition)
        await tx.query(
          `INSERT INTO order_status_history (tenant_id, order_id, from_status, to_status, actor_membership_id, actor_type)
           VALUES ($1, $2, 'PAYMENT_PENDING', 'PAID', NULL, 'SYSTEM_WEBHOOK')`,
          [tenantA.restaurant.id, orderIdA],
        );

        await tx.query('SAVEPOINT sp_cross_pj');
        await assertPgErrorCode(
          () =>
            tx.query(
              `INSERT INTO print_jobs (tenant_id, printer_id, kitchen_ticket_id, idempotency_key, payload_escpos_base64, status)
               VALUES ($1, $2, $3, $4, 'RVM=', 'QUEUED')`,
              [tenantA.restaurant.id, prA.rows[0].id, kotB, `idem-pjx-${runTag}`],
            ),
          '23503',
          'print_jobs.kitchen_ticket_id must reject cross-tenant kitchen ticket',
        );
        await tx.query('ROLLBACK TO SAVEPOINT sp_cross_pj');

        // Valid NULL kitchen_ticket_id succeeds
        await tx.query(
          `INSERT INTO print_jobs (tenant_id, printer_id, kitchen_ticket_id, idempotency_key, payload_escpos_base64, status)
           VALUES ($1, $2, NULL, $3, 'RVM=', 'QUEUED')`,
          [tenantA.restaurant.id, prA.rows[0].id, `idem-pj0-${runTag}`],
        );

        // Runtime role begflow_app must still lack DELETE on parent tables
        await tx.query('SAVEPOINT sp_no_del_mem');
        await assertPgErrorCode(
          () => tx.query('DELETE FROM tenant_memberships WHERE id = $1', [tenantA.membership.id]),
          '42501',
          'begflow_app must remain denied DELETE on tenant_memberships',
        );
        await tx.query('ROLLBACK TO SAVEPOINT sp_no_del_mem');
      });
    } finally {
      await pool.end();
    }
  });

  it(
    '7. verifies parent DELETE under migrator role sets ONLY the nullable FK column to NULL while preserving tenant_id',
    {
      skip: process.env.MIGRATOR_DATABASE_URL
        ? undefined
        : 'PENDING: MIGRATOR_DATABASE_URL not set. Provide a local dev migrator connection to test actual parent DELETE behavior.',
    },
    async () => {
      const store = new PostgresCatalogStore();
      const runTag = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
      const tenant = await store.onboardRestaurant({
        slug: `s2d-del-${runTag}`,
        legalName: 'Step 2D Delete Test',
        displayName: 'Step 2D Delete',
        ownerName: 'Owner 2D Del',
        ownerEmail: `s2d-del-owner-${runTag}@begflow-rls.local`,
        ownerPasswordHash: await hashPassword('Owner2DDelPass123'),
        gstRegistered: false,
        defaultTaxRateBps: 500,
        requestId: `s2d-del-${runTag}`,
      });
      const actor = {
        tenantId: tenant.restaurant.id,
        userId: tenant.ownerUser.id,
        membershipId: tenant.membership.id,
        role: 'OWNER' as const,
        requestId: `s2d-del-act-${runTag}`,
      };
      const invHash = sha256Hex(generateOpaqueToken(32));
      await store.createStaffInvite(actor, {
        email: `s2d-del-staff-${runTag}@begflow-rls.local`,
        fullName: 'Temp Staff',
        role: 'WAITER',
        tokenHash: invHash,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      });
      const staff = await store.acceptStaffInvite({
        tokenHash: invHash,
        passwordHash: await hashPassword('TempStaffPass123'),
        requestId: `s2d-del-acc-${runTag}`,
      });
      const table = await store.createTable(actor, {
        tableCode: 'D1',
        displayName: 'Delete Table',
        seatingCapacity: 2,
      });

      const ids = await withTenantTx(tenant.restaurant.id, async (tx) => {
        const ord = await tx.query(
          `INSERT INTO orders (tenant_id, table_id, order_number, status, idempotency_key, assigned_membership_id, subtotal_paise, cgst_paise, sgst_paise, total_paise, currency_code)
           VALUES ($1, $2, $3, 'PAID', $4, $5, 1000, 0, 0, 1000, 'INR') RETURNING id`,
          [tenant.restaurant.id, table.id, `ORD-D-${runTag}`, `idem-d-${runTag}`, staff.membershipId],
        );
        const orderId = String(ord.rows[0].id);
        const osh = await tx.query(
          `INSERT INTO order_status_history (tenant_id, order_id, from_status, to_status, actor_membership_id, actor_type)
           VALUES ($1, $2, 'PAYMENT_PENDING', 'PAID', $3, 'STAFF') RETURNING id`,
          [tenant.restaurant.id, orderId, staff.membershipId],
        );
        const kot = await tx.query(
          `INSERT INTO kitchen_tickets (tenant_id, order_id, kot_number, status)
           VALUES ($1, $2, $3, 'QUEUED') RETURNING id`,
          [tenant.restaurant.id, orderId, `KOT-D-${runTag}`],
        );
        const br = await tx.query(
          `INSERT INTO print_bridge_devices (tenant_id, device_name, os_platform, device_token_hash)
           VALUES ($1, 'Temp Bridge', 'LINUX', $2) RETURNING id`,
          [tenant.restaurant.id, sha256Hex(generateOpaqueToken(24))],
        );
        const pr = await tx.query(
          `INSERT INTO printers (tenant_id, bridge_device_id, name, transport, endpoint_hint, paper_width_mm)
           VALUES ($1, $2, 'Temp Printer', 'USB', 'USB001', 80) RETURNING id`,
          [tenant.restaurant.id, br.rows[0].id],
        );
        const pj = await tx.query(
          `INSERT INTO print_jobs (tenant_id, printer_id, kitchen_ticket_id, idempotency_key, payload_escpos_base64, status)
           VALUES ($1, $2, $3, $4, 'RVM=', 'QUEUED') RETURNING id`,
          [tenant.restaurant.id, pr.rows[0].id, kot.rows[0].id, `idem-pjd-${runTag}`],
        );
        return {
          orderId,
          oshId: String(osh.rows[0].id),
          kotId: String(kot.rows[0].id),
          pjId: String(pj.rows[0].id),
        };
      });

      const migPool = new Pool({ connectionString: process.env.MIGRATOR_DATABASE_URL });
      try {
        await migPool.query('DELETE FROM tenant_memberships WHERE id = $1 AND tenant_id = $2', [
          staff.membershipId,
          tenant.restaurant.id,
        ]);
        await migPool.query('DELETE FROM kitchen_tickets WHERE id = $1 AND tenant_id = $2', [
          ids.kotId,
          tenant.restaurant.id,
        ]);

        const ordAfter = (
          await migPool.query('SELECT tenant_id, assigned_membership_id FROM orders WHERE id = $1', [ids.orderId])
        ).rows[0];
        assert.equal(ordAfter.tenant_id, tenant.restaurant.id);
        assert.equal(ordAfter.assigned_membership_id, null);

        const oshAfter = (
          await migPool.query('SELECT tenant_id, actor_membership_id FROM order_status_history WHERE id = $1', [
            ids.oshId,
          ])
        ).rows[0];
        assert.equal(oshAfter.tenant_id, tenant.restaurant.id);
        assert.equal(oshAfter.actor_membership_id, null);

        const pjAfter = (
          await migPool.query('SELECT tenant_id, kitchen_ticket_id FROM print_jobs WHERE id = $1', [ids.pjId])
        ).rows[0];
        assert.equal(pjAfter.tenant_id, tenant.restaurant.id);
        assert.equal(pjAfter.kitchen_ticket_id, null);
      } finally {
        await migPool.end();
      }
    },
  );

  it('8. verifies Step 3A migration 0012 worldwide tenant columns and non-INR currency persistence under FORCE RLS', async () => {
    const store = new PostgresCatalogStore();
    const runTag = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const uk = await store.onboardRestaurant({
      slug: `rls-world-gb-${runTag}`,
      legalName: 'RLS Soho Table Ltd',
      displayName: 'RLS Soho Table',
      ownerName: 'UK Owner',
      ownerEmail: `uk-owner-${runTag}@begflow-rls.local`,
      ownerPasswordHash: await hashPassword('UkOwnerPassword123'),
      countryCode: 'GB',
      currencyCode: 'GBP',
      timeZone: 'Europe/London',
      contactPhone: '+442079460958',
      addressLine: '14 Soho Square',
      city: 'London',
      postalCode: 'W1D 3QL',
      taxRegistered: true,
      taxName: 'VAT',
      taxId: 'GB123456789',
      taxInclusive: true,
      defaultTaxRateBps: 2000,
      requestId: `rls-world-gb-${runTag}`,
    });

    assert.equal(uk.restaurant.countryCode, 'GB');
    assert.equal(uk.restaurant.currencyCode, 'GBP');
    assert.equal(uk.restaurant.timeZone, 'Europe/London');
    assert.equal(uk.restaurant.contactPhone, '+442079460958');
    assert.equal(uk.restaurant.taxRegistered, true);
    assert.equal(uk.restaurant.taxName, 'VAT');
    assert.equal(uk.restaurant.taxId, 'GB123456789');
    assert.equal(uk.restaurant.taxInclusive, true);
    assert.equal(uk.restaurant.defaultTaxRateBps, 2000);
    assert.equal(uk.restaurant.gstin, null);
    assert.equal(uk.restaurant.gstRegistered, false);

    const ae = await store.onboardRestaurant({
      slug: `rls-world-ae-${runTag}`,
      legalName: 'RLS Dubai Kitchen FZ-LLC',
      displayName: 'RLS Dubai Kitchen',
      ownerName: 'AE Owner',
      ownerEmail: `ae-owner-${runTag}@begflow-rls.local`,
      ownerPasswordHash: await hashPassword('AeOwnerPassword123'),
      countryCode: 'AE',
      currencyCode: 'AED',
      timeZone: 'Asia/Dubai',
      contactPhone: '+971501234567',
      city: 'Dubai',
      state: 'Dubai',
      taxRegistered: true,
      taxName: 'VAT',
      taxId: '100234567800003',
      taxInclusive: true,
      defaultTaxRateBps: 500,
      requestId: `rls-world-ae-${runTag}`,
    });

    assert.equal(ae.restaurant.postalCode, null);
    const aeActor = {
      tenantId: ae.restaurant.id,
      userId: ae.ownerUser.id,
      membershipId: ae.membership.id,
      role: 'OWNER' as const,
      requestId: `rls-world-check-${runTag}`,
    };
    const aeProfile = await store.getRestaurantProfile(aeActor);
    assert.equal(aeProfile.currencyCode, 'AED');
    assert.equal(aeProfile.taxId, '100234567800003');

    const pool = new Pool({ connectionString: databaseUrl });
    try {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [ae.restaurant.id]);
        const leakCheck = await client.query('SELECT id FROM tenants WHERE id = $1', [uk.restaurant.id]);
        assert.equal(leakCheck.rowCount, 0, 'AE tenant must not read GB tenant row');
        await client.query('ROLLBACK');
      } finally {
        client.release();
      }
    } finally {
      await pool.end();
    }
  });

  it('9. verifies Step 3B migration 0013 non-INR orders/payments currencies and >2800 bps menu tax rates under FORCE RLS', async () => {
    const store = new PostgresCatalogStore();
    const runTag = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const us = await store.onboardRestaurant({
      slug: `rls-money-us-${runTag}`,
      legalName: 'RLS Harbor Grill LLC',
      displayName: 'RLS Harbor Grill',
      ownerName: 'US Owner',
      ownerEmail: `us-owner-${runTag}@begflow-rls.local`,
      ownerPasswordHash: await hashPassword('UsOwnerPassword123'),
      countryCode: 'US',
      currencyCode: 'USD',
      timeZone: 'America/New_York',
      contactPhone: '+12125550101',
      taxRegistered: true,
      taxName: 'Sales Tax',
      taxInclusive: false,
      defaultTaxRateBps: 888,
      requestId: `rls-money-us-${runTag}`,
    });

    const usActor = {
      tenantId: us.restaurant.id,
      userId: us.ownerUser.id,
      membershipId: us.membership.id,
      role: 'OWNER' as const,
      requestId: `rls-money-menu-${runTag}`,
    };
    const cat = await store.createCategory(usActor, { name: 'Mains', sortOrder: 0, isActive: true });
    const item = await store.createMenuItem(usActor, {
      categoryId: cat.id,
      name: 'High Tax Special',
      pricePaise: 2500,
      taxRateBps: 3000,
      isVeg: false,
      isAvailable: true,
      sortOrder: 0,
    });
    assert.equal(item.taxRateBps, 3000);

    const tbl = await store.createTable(usActor, {
      tableCode: 'U1',
      displayName: 'Table U1',
      seatingCapacity: 4,
    });

    await withTenantTx(us.restaurant.id, async (tx) => {
      const ord = await tx.query(
        `INSERT INTO orders (tenant_id, table_id, order_number, status, idempotency_key, subtotal_paise, cgst_paise, sgst_paise, total_paise, currency_code)
         VALUES ($1, $2, $3, 'PAYMENT_PENDING', $4, 2500, 750, 0, 3250, 'USD')
         RETURNING id, currency_code`,
        [us.restaurant.id, tbl.id, `ORD-US-${runTag}`, `idem-us-${runTag}`],
      );
      assert.equal(String(ord.rows[0].currency_code).trim(), 'USD');

      const pay = await tx.query(
        `INSERT INTO payments (tenant_id, order_id, provider, cf_order_id, amount_paise, currency_code, status)
         VALUES ($1, $2, 'CASHFREE', $3, 3250, 'USD', 'PENDING')
         RETURNING currency_code`,
        [us.restaurant.id, ord.rows[0].id, `cf-us-${runTag}`],
      );
      assert.equal(String(pay.rows[0].currency_code).trim(), 'USD');
    });
  });

  it('10. verifies migrations 0014 & 0016 ENABLE+FORCE RLS, provider resolver helper privileges, cross-tenant isolation, and multi-restaurant owner access', async () => {
    const store = new PostgresCatalogStore();
    const runTag = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const pool = new Pool({ connectionString: databaseUrl });

    try {
      // 1. Both additive tenant tables from 0014 & 0016 MUST have ENABLE + FORCE RLS
      const rlsRes = await pool.query(
        `SELECT c.relname AS table_name, c.relrowsecurity, c.relforcerowsecurity
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public'
           AND c.relname = ANY($1::text[])
         ORDER BY c.relname`,
        [['menu_item_addons', 'tenant_payment_settings']],
      );
      assert.equal(rlsRes.rows.length, 2, 'menu_item_addons and tenant_payment_settings must exist');
      for (const row of rlsRes.rows) {
        assert.equal(row.relrowsecurity, true, `${row.table_name} must have ENABLE ROW LEVEL SECURITY`);
        assert.equal(row.relforcerowsecurity, true, `${row.table_name} must have FORCE ROW LEVEL SECURITY`);
      }

      // 2. Verify migrations 0015 & 0016 SECURITY DEFINER webhook tenant resolvers
      const fnRes = await pool.query(
        `SELECT p.proname, p.prosecdef, p.proconfig,
                has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
                has_function_privilege('begflow_app', p.oid, 'EXECUTE') AS app_exec
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public'
           AND p.proname = ANY($1::text[])
         ORDER BY p.proname`,
        [['bf_resolve_payment_tenant', 'bf_resolve_payment_tenant_by_provider']],
      );
      assert.equal(fnRes.rows.length, 2, 'Both payment webhook tenant resolver functions must exist');
      for (const row of fnRes.rows) {
        assert.equal(row.prosecdef, true, `${row.proname} must be SECURITY DEFINER`);
        assert.ok(
          Array.isArray(row.proconfig) && row.proconfig.includes('search_path=pg_catalog'),
          `${row.proname} must pin search_path=pg_catalog`,
        );
        assert.equal(row.public_exec, false, `${row.proname} must NOT be executable by PUBLIC`);
        assert.equal(row.app_exec, true, `${row.proname} must be executable by begflow_app`);
      }

      // 3. Fail-closed unset/empty app.tenant_id on menu_item_addons and tenant_payment_settings
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        for (const tbl of ['menu_item_addons', 'tenant_payment_settings'] as const) {
          const cnt = await client.query(`SELECT count(*)::int AS cnt FROM ${tbl}`);
          assert.equal(cnt.rows[0]?.cnt, 0, `Unset app.tenant_id must return 0 rows on ${tbl}`);
        }
        await client.query('ROLLBACK');

        await client.query('BEGIN');
        await client.query("SELECT set_config('app.tenant_id', '', true)");
        for (const tbl of ['menu_item_addons', 'tenant_payment_settings'] as const) {
          const cnt = await client.query(`SELECT count(*)::int AS cnt FROM ${tbl}`);
          assert.equal(cnt.rows[0]?.cnt, 0, `Empty app.tenant_id must return 0 rows on ${tbl}`);
        }
        await client.query('ROLLBACK');
      } finally {
        client.release();
      }

      // 4. Create 3 global restaurants (DE/EUR, JP/JPY, US/USD) and test cross-tenant isolation on 0014/0016 tables
      const tenantA = await store.onboardRestaurant({
        slug: `rls16-de-${runTag}`,
        legalName: 'RLS16 Berlin GmbH',
        displayName: 'RLS16 Berlin',
        ownerName: 'Owner DE',
        ownerEmail: `rls16-de-${runTag}@begflow-rls.local`,
        ownerPasswordHash: await hashPassword('Owner16DePass123'),
        countryCode: 'DE',
        currencyCode: 'EUR',
        timeZone: 'Europe/Berlin',
        taxRegistered: true,
        taxName: 'VAT',
        taxInclusive: true,
        defaultTaxRateBps: 700,
        requestId: `rls16-de-${runTag}`,
      });
      const tenantB = await store.onboardRestaurant({
        slug: `rls16-jp-${runTag}`,
        legalName: 'RLS16 Tokyo KK',
        displayName: 'RLS16 Tokyo',
        ownerName: 'Owner JP',
        ownerEmail: `rls16-jp-${runTag}@begflow-rls.local`,
        ownerPasswordHash: await hashPassword('Owner16JpPass123'),
        countryCode: 'JP',
        currencyCode: 'JPY',
        timeZone: 'Asia/Tokyo',
        taxRegistered: true,
        taxName: 'Consumption Tax',
        taxInclusive: false,
        defaultTaxRateBps: 1000,
        requestId: `rls16-jp-${runTag}`,
      });
      const tenantC = await store.onboardRestaurant({
        slug: `rls16-us-${runTag}`,
        legalName: 'RLS16 Harbor LLC',
        displayName: 'RLS16 Harbor',
        ownerName: 'Owner US',
        ownerEmail: `rls16-us-${runTag}@begflow-rls.local`,
        ownerPasswordHash: await hashPassword('Owner16UsPass123'),
        countryCode: 'US',
        currencyCode: 'USD',
        timeZone: 'America/New_York',
        taxRegistered: true,
        taxName: 'Sales Tax',
        taxInclusive: false,
        defaultTaxRateBps: 875,
        requestId: `rls16-us-${runTag}`,
      });

      const actorA = {
        tenantId: tenantA.restaurant.id,
        userId: tenantA.ownerUser.id,
        membershipId: tenantA.membership.id,
        role: 'OWNER' as const,
        requestId: `rls16-act-a-${runTag}`,
      };
      const catA = await store.createCategory(actorA, { name: 'Pasta', sortOrder: 0, isActive: true });
      const itemA = await store.createMenuItem(actorA, {
        categoryId: catA.id,
        name: 'Truffle Pasta',
        pricePaise: 1500,
        taxRateBps: 700,
        isVeg: true,
        isAvailable: true,
        sortOrder: 0,
      });

      const addonIdA = await withTenantTx(tenantA.restaurant.id, async (tx) => {
        const res = await tx.query(
          `INSERT INTO menu_item_addons (tenant_id, menu_item_id, name, price_paise, is_available)
           VALUES ($1, $2, 'Extra Truffle', 350, true) RETURNING id`,
          [tenantA.restaurant.id, itemA.id],
        );
        await tx.query(
          `INSERT INTO tenant_payment_settings (tenant_id, preferred_provider, enabled_providers)
           VALUES ($1, 'STRIPE', ARRAY['STRIPE']::text[])`,
          [tenantA.restaurant.id],
        );
        return String(res.rows[0].id);
      });

      // Verify Tenant B cannot read, insert into, update, or delete Tenant A's 0014/0016 rows
      const cB = await pool.connect();
      try {
        await cB.query('BEGIN');
        await cB.query("SELECT set_config('app.tenant_id', $1, true)", [tenantB.restaurant.id]);
        assert.equal(
          (await cB.query('SELECT count(*)::int AS cnt FROM menu_item_addons WHERE id = $1', [addonIdA])).rows[0].cnt,
          0,
        );
        assert.equal(
          (
            await cB.query(
              'SELECT count(*)::int AS cnt FROM tenant_payment_settings WHERE tenant_id = $1',
              [tenantA.restaurant.id],
            )
          ).rows[0].cnt,
          0,
        );
        const delAddon = await cB.query('DELETE FROM menu_item_addons WHERE id = $1', [addonIdA]);
        assert.equal(delAddon.rowCount, 0, 'Cross-tenant DELETE on menu_item_addons must affect 0 rows');

        await cB.query('SAVEPOINT sp_ins_tps');
        await assertPgErrorCode(
          () =>
            cB.query(
              `INSERT INTO tenant_payment_settings (tenant_id, preferred_provider, enabled_providers)
               VALUES ($1, 'PAYPAL', ARRAY['PAYPAL']::text[])`,
              [tenantA.restaurant.id],
            ),
          '42501',
          'Cross-tenant INSERT on tenant_payment_settings must fail 42501',
        );
        await cB.query('ROLLBACK TO SAVEPOINT sp_ins_tps');

        await cB.query('SAVEPOINT sp_del_tps');
        await assertPgErrorCode(
          () => cB.query('DELETE FROM tenant_payment_settings WHERE tenant_id = $1', [tenantA.restaurant.id]),
          '42501',
          'begflow_app must be denied DELETE on tenant_payment_settings',
        );
        await cB.query('ROLLBACK TO SAVEPOINT sp_del_tps');
        await cB.query('ROLLBACK');
      } finally {
        cB.release();
      }

      // 5. Multi-restaurant owner access: assign Owner A to Restaurant B via staff invite (or tenant B owner membership),
      //    then confirm Owner A can resolve ONLY assigned slugs (A and B), NEVER unassigned Restaurant C.
      await withTenantTx(tenantB.restaurant.id, async (tx) => {
        await tx.query(
          `INSERT INTO tenant_memberships (tenant_id, user_id, role_key, is_active)
           VALUES ($1, $2, 'OWNER', true)`,
          [tenantB.restaurant.id, tenantA.ownerUser.id],
        );
      });
      const loginA = await store.findActiveMembershipForLogin(tenantA.ownerUser.id, tenantA.restaurant.slug);
      const loginB = await store.findActiveMembershipForLogin(tenantA.ownerUser.id, tenantB.restaurant.slug);
      const loginC = await store.findActiveMembershipForLogin(tenantA.ownerUser.id, tenantC.restaurant.slug);
      assert.equal(loginA?.tenantId, tenantA.restaurant.id, 'Multi-restaurant owner resolves assigned Tenant A');
      assert.equal(loginB?.tenantId, tenantB.restaurant.id, 'Multi-restaurant owner resolves assigned Tenant B');
      assert.equal(loginC, null, 'Multi-restaurant owner must NOT resolve unassigned Tenant C');
    } finally {
      await pool.end();
    }
  });

  it('11. verifies migration 0017 Phase 6A KDS schema, FOR UPDATE optimistic concurrency, cross-tenant kitchen isolation, and column-targeted ON DELETE SET NULL', async () => {
    const store = new PostgresCatalogStore();
    const runTag = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const pool = new Pool({ connectionString: databaseUrl });

    try {
      // 1. Inspect migration 0017 composite FK metadata & version check constraint
      const fkRes = await pool.query(
        `SELECT
           c.conname,
           c.confdeltype,
           (
             SELECT array_agg(a.attname::text ORDER BY k.ord)
             FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
             JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum AND NOT a.attisdropped
           ) AS src_cols,
           (
             SELECT array_agg(a.attname::text ORDER BY k.ord)
             FROM unnest(c.confdelsetcols) WITH ORDINALITY AS k(attnum, ord)
             JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum AND NOT a.attisdropped
           ) AS del_set_cols
         FROM pg_constraint c
         JOIN pg_class rel ON rel.oid = c.conrelid
         JOIN pg_namespace ns ON ns.oid = rel.relnamespace
         WHERE ns.nspname = 'public'
           AND rel.relname = 'kitchen_tickets'
           AND c.conname = 'kitchen_tickets_tenant_accepted_by_fk'`,
      );
      assert.equal(fkRes.rows.length, 1, 'kitchen_tickets_tenant_accepted_by_fk must exist');
      assert.equal(fkRes.rows[0].confdeltype, 'n');
      assert.deepEqual(fkRes.rows[0].src_cols, ['tenant_id', 'accepted_by_membership_id']);
      assert.deepEqual(fkRes.rows[0].del_set_cols, ['accepted_by_membership_id']);

      const verChk = await pool.query(
        `SELECT pg_get_constraintdef(c.oid) AS def
         FROM pg_constraint c
         JOIN pg_class rel ON rel.oid = c.conrelid
         JOIN pg_namespace ns ON ns.oid = rel.relnamespace
         WHERE ns.nspname = 'public'
           AND rel.relname = 'kitchen_tickets'
           AND c.conname = 'kitchen_tickets_version_positive_chk'`,
      );
      assert.equal(verChk.rows.length, 1, 'kitchen_tickets_version_positive_chk must exist');

      // 2. Onboard DE (Europe/Berlin) and JP (Asia/Tokyo) restaurants + kitchen staff
      const de = await store.onboardRestaurant({
        slug: `rls-kds-de-${runTag}`,
        legalName: 'KDS Berlin GmbH',
        displayName: 'KDS Berlin',
        ownerName: 'DE Owner',
        ownerEmail: `kds-de-owner-${runTag}@begflow-rls.local`,
        ownerPasswordHash: await hashPassword('KdsDeOwner123'),
        countryCode: 'DE',
        currencyCode: 'EUR',
        timeZone: 'Europe/Berlin',
        taxRegistered: true,
        taxName: 'VAT',
        defaultTaxRateBps: 700,
        requestId: `kds-de-onb-${runTag}`,
      });
      const jp = await store.onboardRestaurant({
        slug: `rls-kds-jp-${runTag}`,
        legalName: 'KDS Tokyo KK',
        displayName: 'KDS Tokyo',
        ownerName: 'JP Owner',
        ownerEmail: `kds-jp-owner-${runTag}@begflow-rls.local`,
        ownerPasswordHash: await hashPassword('KdsJpOwner123'),
        countryCode: 'JP',
        currencyCode: 'JPY',
        timeZone: 'Asia/Tokyo',
        taxRegistered: true,
        taxName: 'Consumption Tax',
        defaultTaxRateBps: 1000,
        requestId: `kds-jp-onb-${runTag}`,
      });

      const deOwner = {
        tenantId: de.restaurant.id,
        userId: de.ownerUser.id,
        membershipId: de.membership.id,
        role: 'OWNER' as const,
        requestId: `kds-de-act-${runTag}`,
      };
      const chefHash = sha256Hex(generateOpaqueToken(32));
      await store.createStaffInvite(deOwner, {
        email: `kds-de-chef-${runTag}@begflow-rls.local`,
        fullName: 'Chef DE',
        role: 'KITCHEN_STAFF',
        tokenHash: chefHash,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      });
      const chefDe = await store.acceptStaffInvite({
        tokenHash: chefHash,
        passwordHash: await hashPassword('ChefDePass123'),
        requestId: `kds-de-chef-acc-${runTag}`,
      });
      const chefDeActor = {
        tenantId: de.restaurant.id,
        userId: chefDe.userId,
        membershipId: chefDe.membershipId,
        role: 'KITCHEN_STAFF' as const,
        requestId: `kds-de-chef-act-${runTag}`,
      };
      const jpOwnerActor = {
        tenantId: jp.restaurant.id,
        userId: jp.ownerUser.id,
        membershipId: jp.membership.id,
        role: 'OWNER' as const,
        requestId: `kds-jp-act-${runTag}`,
      };

      const catDe = await store.createCategory(deOwner, { name: 'Mains', sortOrder: 0, isActive: true });
      const itemDe = await store.createMenuItem(deOwner, {
        categoryId: catDe.id,
        name: 'Schnitzel',
        pricePaise: 1600,
        taxRateBps: 700,
        isVeg: false,
        isAvailable: true,
        sortOrder: 0,
      });
      const tblDe = await store.createTable(deOwner, {
        tableCode: 'K1',
        displayName: 'Kitchen 1',
        seatingCapacity: 4,
      });

      // Seed one PAYMENT_PENDING order (must be excluded) and one PAID order (must enter KDS)
      const { unpaidId, paidId } = await withTenantTx(de.restaurant.id, async (tx) => {
        const u = await tx.query(
          `INSERT INTO orders (tenant_id, table_id, order_number, status, idempotency_key, subtotal_paise, cgst_paise, sgst_paise, total_paise, currency_code)
           VALUES ($1, $2, $3, 'PAYMENT_PENDING', $4, 1600, 112, 0, 1712, 'EUR') RETURNING id`,
          [de.restaurant.id, tblDe.id, `KDS-U-${runTag}`, `idem-kdsu-${runTag}`],
        );
        const p = await tx.query(
          `INSERT INTO orders (tenant_id, table_id, order_number, status, idempotency_key, subtotal_paise, cgst_paise, sgst_paise, total_paise, currency_code)
           VALUES ($1, $2, $3, 'PAID', $4, 1600, 112, 0, 1712, 'EUR') RETURNING id`,
          [de.restaurant.id, tblDe.id, `KDS-P-${runTag}`, `idem-kdsp-${runTag}`],
        );
        await tx.query(
          `INSERT INTO order_items (tenant_id, order_id, menu_item_id, item_name_snapshot, unit_price_paise_snapshot, tax_rate_bps_snapshot, quantity, line_subtotal_paise, line_tax_paise, line_total_paise, notes)
           VALUES ($1, $2, $3, 'Schnitzel', 1600, 700, 1, 1600, 112, 1712, 'Lemon on side')`,
          [de.restaurant.id, p.rows[0].id, itemDe.id],
        );
        return { unpaidId: String(u.rows[0].id), paidId: String(p.rows[0].id) };
      });

      // Unpaid order MUST NOT enter KDS
      const boardBefore = await store.listKdsTickets(chefDeActor);
      assert.equal(boardBefore.tickets.some((t) => t.orderId === unpaidId), false);
      assert.equal(boardBefore.tickets.some((t) => t.orderId === paidId), true);
      await assert.rejects(
        () => store.transitionKdsTicket(chefDeActor, unpaidId, { action: 'ACCEPT' }),
        (err: unknown) => (err as { code?: string })?.code === 'ORDER_NOT_KDS_ELIGIBLE',
      );

      // Cross-tenant KDS isolation: JP tenant sees 0 DE tickets and gets 404 on DE ticket ID
      const jpBoard = await store.listKdsTickets(jpOwnerActor);
      assert.equal(jpBoard.tickets.length, 0);
      await assert.rejects(
        () => store.getKdsTicketByOrderId(jpOwnerActor, paidId),
        (err: unknown) => (err as { code?: string })?.code === 'ORDER_NOT_FOUND',
      );

      // Real PostgreSQL FOR UPDATE + optimistic concurrency: parallel ACCEPT with expectedVersion=1
      const results = await Promise.allSettled([
        store.transitionKdsTicket(chefDeActor, paidId, { action: 'ACCEPT', expectedVersion: 1 }),
        store.transitionKdsTicket(chefDeActor, paidId, { action: 'ACCEPT', expectedVersion: 1 }),
      ]);
      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      assert.equal(fulfilled.length, 1, 'Exactly one concurrent ACCEPT must succeed under FOR UPDATE');
      assert.equal(rejected.length, 1, 'Exactly one concurrent ACCEPT must conflict');
      const errCode = ((rejected[0] as PromiseRejectedResult).reason as { code?: string })?.code;
      assert.equal(errCode, 'KDS_VERSION_CONFLICT');

      // Advance ACCEPTED -> PREPARING -> READY
      const prep = await store.transitionKdsTicket(chefDeActor, paidId, {
        action: 'START_PREPARING',
        expectedVersion: 2,
      });
      assert.equal(prep.stage, 'PREPARING');
      assert.equal(prep.version, 3);
      const ready = await store.transitionKdsTicket(chefDeActor, paidId, {
        action: 'MARK_READY',
        expectedVersion: 3,
      });
      assert.equal(ready.stage, 'READY');
      assert.equal(ready.version, 4);
      assert.equal(ready.acceptedByMembershipId, chefDe.membershipId);

      // Cross-tenant kitchen_tickets FK check: JP cannot set accepted_by_membership_id to DE chef
      await withTenantTx(de.restaurant.id, async (tx) => {
        await tx.query('SAVEPOINT sp_cross_kt_fk');
        await assertPgErrorCode(
          () =>
            tx.query(
              `UPDATE kitchen_tickets SET accepted_by_membership_id = $1 WHERE tenant_id = $2 AND order_id = $3`,
              [jp.membership.id, de.restaurant.id, paidId],
            ),
          '23503',
          'kitchen_tickets.accepted_by_membership_id must reject cross-tenant membership',
        );
        await tx.query('ROLLBACK TO SAVEPOINT sp_cross_kt_fk');
      });

      // When MIGRATOR_DATABASE_URL is provided, prove parent DELETE nulls ONLY accepted_by_membership_id
      if (process.env.MIGRATOR_DATABASE_URL) {
        const migPool = new Pool({ connectionString: process.env.MIGRATOR_DATABASE_URL });
        try {
          await migPool.query(
            `UPDATE orders SET assigned_membership_id = NULL WHERE tenant_id = $1 AND id = $2`,
            [de.restaurant.id, paidId],
          );
          await migPool.query(
            `DELETE FROM tenant_memberships WHERE tenant_id = $1 AND id = $2`,
            [de.restaurant.id, chefDe.membershipId],
          );
          const ktAfter = (
            await migPool.query(
              `SELECT tenant_id, accepted_by_membership_id FROM kitchen_tickets WHERE order_id = $1`,
              [paidId],
            )
          ).rows[0];
          assert.equal(ktAfter.tenant_id, de.restaurant.id, 'tenant_id must remain intact');
          assert.equal(ktAfter.accepted_by_membership_id, null, 'accepted_by_membership_id must be set NULL');
        } finally {
          await migPool.end();
        }
      }
    } finally {
      await pool.end();
    }
  });

  it('12. verifies real PostgreSQL payment uniqueness, 23505 providerPaymentId collision handling, and concurrent webhook idempotency under FORCE RLS', async () => {
    const store = new PostgresCatalogStore();
    const runTag = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;

    const de = await store.onboardRestaurant({
      slug: `rls-pay-de-${runTag}`,
      legalName: 'Pay Test Berlin GmbH',
      displayName: 'Pay Test Berlin',
      ownerName: 'Pay Owner',
      ownerEmail: `pay-owner-${runTag}@begflow-rls.local`,
      ownerPasswordHash: await hashPassword('PayOwnerPass123'),
      countryCode: 'DE',
      currencyCode: 'EUR',
      timeZone: 'Europe/Berlin',
      taxRegistered: true,
      taxName: 'VAT',
      defaultTaxRateBps: 700,
      requestId: `pay-onb-${runTag}`,
    });
    const actor = {
      tenantId: de.restaurant.id,
      userId: de.ownerUser.id,
      membershipId: de.membership.id,
      role: 'OWNER' as const,
      requestId: `pay-act-${runTag}`,
    };
    const tbl = await store.createTable(actor, {
      tableCode: 'P1',
      displayName: 'Pay Table 1',
      seatingCapacity: 4,
    });

    const { order1Id, order2Id, order3Id, pay1Id, pay2Id, pay3Id, provOrd1, provOrd2, provOrd3 } =
      await withTenantTx(de.restaurant.id, async (tx) => {
        const makeOrdAndPay = async (suffix: string) => {
          const o = await tx.query(
            `INSERT INTO orders (tenant_id, table_id, order_number, status, idempotency_key, subtotal_paise, cgst_paise, sgst_paise, total_paise, currency_code)
             VALUES ($1, $2, $3, 'PAYMENT_PENDING', $4, 2000, 140, 0, 2140, 'EUR') RETURNING id`,
            [de.restaurant.id, tbl.id, `PAY-${suffix}-${runTag}`, `idem-pay-${suffix}-${runTag}`],
          );
          const pOrd = `cs_rls_${suffix}_${runTag}`;
          const p = await tx.query(
            `INSERT INTO payments (tenant_id, order_id, provider, cf_order_id, amount_paise, currency_code, status)
             VALUES ($1, $2, 'STRIPE', $3, 2140, 'EUR', 'PENDING') RETURNING id`,
            [de.restaurant.id, o.rows[0].id, pOrd],
          );
          return { orderId: String(o.rows[0].id), paymentId: String(p.rows[0].id), provOrd: pOrd };
        };
        const r1 = await makeOrdAndPay('1');
        const r2 = await makeOrdAndPay('2');
        const r3 = await makeOrdAndPay('3');
        return {
          order1Id: r1.orderId,
          order2Id: r2.orderId,
          order3Id: r3.orderId,
          pay1Id: r1.paymentId,
          pay2Id: r2.paymentId,
          pay3Id: r3.paymentId,
          provOrd1: r1.provOrd,
          provOrd2: r2.provOrd,
          provOrd3: r3.provOrd,
        };
      });

    const sharedProviderPaymentId = `pi_shared_${runTag}`;

    // 1. Concurrent identical webhooks for Order 1 -> exactly 1 PROCESSED, 1 IGNORED_DUPLICATE
    const [whA, whB] = await Promise.all([
      store.processVerifiedPaymentWebhook({
        provider: 'STRIPE',
        eventId: `evt_dup_${runTag}`,
        eventType: 'checkout.session.completed',
        payloadSha256: sha256Hex('dup-payload'),
        providerOrderId: provOrd1,
        providerPaymentId: sharedProviderPaymentId,
        incomingPaymentStatus: 'PAID',
        incomingEventKind: 'PAYMENT',
        reportedAmountMinor: 2140,
        reportedCurrencyCode: 'EUR',
        paymentMethodSummary: 'card',
        failureReason: null,
        s2sVerified: true,
        requestId: `wh-a-${runTag}`,
      }),
      store.processVerifiedPaymentWebhook({
        provider: 'STRIPE',
        eventId: `evt_dup_${runTag}`,
        eventType: 'checkout.session.completed',
        payloadSha256: sha256Hex('dup-payload'),
        providerOrderId: provOrd1,
        providerPaymentId: sharedProviderPaymentId,
        incomingPaymentStatus: 'PAID',
        incomingEventKind: 'PAYMENT',
        reportedAmountMinor: 2140,
        reportedCurrencyCode: 'EUR',
        paymentMethodSummary: 'card',
        failureReason: null,
        s2sVerified: true,
        requestId: `wh-b-${runTag}`,
      }),
    ]);
    const procStatuses = [whA.processingStatus, whB.processingStatus].sort();
    assert.deepEqual(procStatuses, ['IGNORED_DUPLICATE', 'PROCESSED']);

    const pool = new Pool({ connectionString: databaseUrl });
    try {
      await withTenantTx(de.restaurant.id, async (tx) => {
        const histCnt = await tx.query(
          `SELECT count(*)::int AS cnt FROM order_status_history WHERE order_id = $1 AND to_status = 'PAID'`,
          [order1Id],
        );
        assert.equal(histCnt.rows[0].cnt, 1, 'Duplicate concurrent webhook must write exactly 1 PAID history row');
        const ktCnt = await tx.query(
          `SELECT count(*)::int AS cnt FROM kitchen_tickets WHERE order_id = $1`,
          [order1Id],
        );
        assert.equal(ktCnt.rows[0].cnt, 1, 'Duplicate concurrent webhook must create exactly 1 kitchen ticket');
      });
    } finally {
      await pool.end();
    }

    // 2. Duplicate providerPaymentId collision on Order 2 webhook -> clean FAILED (NO 23505 crash) & Order 2 stays PAYMENT_PENDING
    const collideWh = await store.processVerifiedPaymentWebhook({
      provider: 'STRIPE',
      eventId: `evt_collide_${runTag}`,
      eventType: 'checkout.session.completed',
      payloadSha256: sha256Hex('collide-payload'),
      providerOrderId: provOrd2,
      providerPaymentId: sharedProviderPaymentId,
      incomingPaymentStatus: 'PAID',
      incomingEventKind: 'PAYMENT',
      reportedAmountMinor: 2140,
      reportedCurrencyCode: 'EUR',
      paymentMethodSummary: 'card',
      failureReason: null,
      s2sVerified: true,
      requestId: `wh-col-${runTag}`,
    });
    assert.equal(collideWh.processingStatus, 'FAILED');
    assert.equal(collideWh.orderStatus, 'PAYMENT_PENDING');
    assert.equal(collideWh.paymentStatus, 'PENDING');
    assert.equal(collideWh.paymentId, pay2Id);
    assert.match(String(collideWh.reason), /Duplicate gateway payment ID/i);

    const ord2After = await store.getOrderById(actor, order2Id);
    assert.equal(ord2After.status, 'PAYMENT_PENDING');
    const audits = await store.listAuditLogs(actor, 50);
    assert.ok(
      audits.some((a) => a.action === 'PAYMENT_WEBHOOK_DUPLICATE_PAYMENT_ID' && a.entityId === pay2Id),
      'Duplicate providerPaymentId webhook must emit PAYMENT_WEBHOOK_DUPLICATE_PAYMENT_ID audit log',
    );

    // 3. Duplicate providerPaymentId collision during S2S reconciliation on Order 3 -> 409 DUPLICATE_PROVIDER_PAYMENT_ID
    await assert.rejects(
      () =>
        store.applyVerifiedPaymentVerification({
          scope: { tenantId: de.restaurant.id, orderId: order3Id, tableId: tbl.id },
          paymentId: pay3Id,
          verifiedStatus: 'PAID',
          providerPaymentId: sharedProviderPaymentId,
          paymentMethodSummary: 'card',
          failureReason: null,
          amountMinorVerified: 2140,
          currencyCodeVerified: 'EUR',
          verifiedAt: new Date().toISOString(),
          actorType: 'STAFF',
          actorUserId: actor.userId,
          actorMembershipId: actor.membershipId,
          actorRole: actor.role,
          requestId: `rec-col-${runTag}`,
        }),
      (err: unknown) => {
        const e = err as { statusCode?: number; code?: string };
        assert.equal(e.statusCode, 409);
        assert.equal(e.code, 'DUPLICATE_PROVIDER_PAYMENT_ID');
        return true;
      },
    );
    const ord3After = await store.getOrderById(actor, order3Id);
    assert.equal(ord3After.status, 'PAYMENT_PENDING');
    assert.ok(pay1Id !== pay2Id && pay2Id !== pay3Id && provOrd3.length > 0);
  });

  it('13. verifies Phase 6B migration 0018, bf_resolve_print_bridge_device helper privileges, cross-tenant print isolation, and FOR UPDATE SKIP LOCKED claims', async () => {
    const store = new PostgresCatalogStore();
    const runTag = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const pool = new Pool({ connectionString: databaseUrl });

    try {
      // 1. Verify SECURITY DEFINER helper privileges and search_path=pg_catalog
      const fnCheck = await pool.query(
        `SELECT p.prosecdef, p.proconfig,
                has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
                has_function_privilege('begflow_app', p.oid, 'EXECUTE') AS app_exec
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.proname = 'bf_resolve_print_bridge_device'`,
      );
      assert.equal(fnCheck.rowCount, 1, 'bf_resolve_print_bridge_device must exist');
      assert.equal(fnCheck.rows[0].prosecdef, true);
      assert.ok(Array.isArray(fnCheck.rows[0].proconfig) && fnCheck.rows[0].proconfig.includes('search_path=pg_catalog'));
      assert.equal(fnCheck.rows[0].public_exec, false);
      assert.equal(fnCheck.rows[0].app_exec, true);

      // 2. Verify FORCE RLS remains active on all 3 printer tables
      const rlsCheck = await pool.query(
        `SELECT relname, relrowsecurity, relforcerowsecurity
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public'
           AND c.relname = ANY(ARRAY['print_bridge_devices','printers','print_jobs'])
         ORDER BY relname`,
      );
      assert.equal(rlsCheck.rowCount, 3);
      for (const r of rlsCheck.rows) {
        assert.equal(r.relrowsecurity, true);
        assert.equal(r.relforcerowsecurity, true);
      }

      // 3. Onboard Tenant A & Tenant B
      const tA = await store.onboardRestaurant({
        slug: `rls-pr-a-${runTag}`,
        legalName: 'Print A Ltd',
        displayName: 'Print A Bistro',
        ownerName: 'Owner A',
        ownerEmail: `pr-a-${runTag}@begflow-rls.local`,
        ownerPasswordHash: await hashPassword('PrintAPass123'),
        countryCode: 'GB',
        currencyCode: 'GBP',
        timeZone: 'Europe/London',
        defaultTaxRateBps: 2000,
        requestId: `pr-onb-a-${runTag}`,
      });
      const tB = await store.onboardRestaurant({
        slug: `rls-pr-b-${runTag}`,
        legalName: 'Print B Ltd',
        displayName: 'Print B Bistro',
        ownerName: 'Owner B',
        ownerEmail: `pr-b-${runTag}@begflow-rls.local`,
        ownerPasswordHash: await hashPassword('PrintBPass123'),
        countryCode: 'DE',
        currencyCode: 'EUR',
        timeZone: 'Europe/Berlin',
        defaultTaxRateBps: 1900,
        requestId: `pr-onb-b-${runTag}`,
      });

      const actorA = {
        tenantId: tA.restaurant.id,
        userId: tA.ownerUser.id,
        membershipId: tA.membership.id,
        role: 'OWNER' as const,
        requestId: `pr-act-a-${runTag}`,
      };
      const actorB = {
        tenantId: tB.restaurant.id,
        userId: tB.ownerUser.id,
        membershipId: tB.membership.id,
        role: 'OWNER' as const,
        requestId: `pr-act-b-${runTag}`,
      };

      const provA = await store.registerPrintBridgeDevice(actorA, {
        deviceName: 'Kitchen Host A',
        osPlatform: 'LINUX',
        tokenTtlDays: 30,
      });
      const authA = await store.authenticatePrintBridgeToken(sha256Hex(provA.deviceToken));
      assert.ok(authA);
      assert.equal(authA.tenantId, tA.restaurant.id);
      assert.equal(authA.deviceId, provA.device.id);

      const printerA = await store.createPrinter(actorA, {
        bridgeDeviceId: provA.device.id,
        name: 'Thermal A',
        transport: 'WIFI_LAN',
        driverProtocol: 'NETWORK_RAW_9100',
        endpointHint: '192.168.1.40:9100',
        paperWidthMm: 80,
        copies: 1,
        isDefaultKitchen: true,
        isActive: true,
      });

      // Cross-tenant printer creation referencing Tenant A bridge device must fail 404
      await assert.rejects(
        () =>
          store.createPrinter(actorB, {
            bridgeDeviceId: provA.device.id,
            name: 'Spoof Printer B',
            transport: 'USB',
            driverProtocol: 'ESCPOS',
            endpointHint: 'USB001',
            paperWidthMm: 80,
            copies: 1,
            isDefaultKitchen: true,
            isActive: true,
          }),
        (err: unknown) => (err as { statusCode?: number })?.statusCode === 404,
      );

      // Test slip queued -> concurrent claims return job to ONLY ONE caller (FOR UPDATE SKIP LOCKED)
      const slipJob = await store.createPrinterTestSlipJob(actorA, printerA.id);
      assert.equal(slipJob.status, 'QUEUED');

      const [c1, c2] = await Promise.all([
        store.claimPrintJobsForDevice(authA, 5),
        store.claimPrintJobsForDevice(authA, 5),
      ]);
      assert.equal(c1.length + c2.length, 1, 'Concurrent claims must claim test slip exactly once');

      const acked = await store.acknowledgePrintJob(authA, slipJob.id, {
        outcome: 'PRINTED',
        driverStatus: 'OK',
      });
      assert.equal(acked.status, 'PRINTED');

      // Paid order with order_items -> enqueueKitchenPrintJob exercises order_items ORDER BY id ASC,
      // kitchen ticket creation, PAID marker, zero price/tax leakage, and idempotent replay under FORCE RLS.
      const catA = await store.createCategory(actorA, { name: 'Mains', sortOrder: 0, isActive: true });
      const itemA = await store.createMenuItem(actorA, {
        categoryId: catA.id,
        name: 'Fish and Chips',
        pricePaise: 1450,
        taxRateBps: 2000,
        isVeg: false,
        isAvailable: true,
        sortOrder: 0,
      });
      const tableA = await store.createTable(actorA, {
        tableCode: 'P1',
        displayName: 'Printer Table 1',
        seatingCapacity: 4,
      });
      const paidOrderId = await withTenantTx(tA.restaurant.id, async (tx) => {
        const o = await tx.query(
          `INSERT INTO orders (tenant_id, table_id, order_number, status, idempotency_key, subtotal_paise, cgst_paise, sgst_paise, total_paise, currency_code)
           VALUES ($1, $2, $3, 'PAID', $4, 1450, 290, 0, 1740, 'GBP') RETURNING id`,
          [tA.restaurant.id, tableA.id, `ORD-PR-${runTag}`, `idem-pr-${runTag}`],
        );
        await tx.query(
          `INSERT INTO order_items (tenant_id, order_id, menu_item_id, item_name_snapshot, unit_price_paise_snapshot, tax_rate_bps_snapshot, quantity, line_subtotal_paise, line_tax_paise, line_total_paise, notes)
           VALUES ($1, $2, $3, 'Fish and Chips', 1450, 2000, 1, 1450, 290, 1740, 'Extra tartar')`,
          [tA.restaurant.id, o.rows[0].id, itemA.id],
        );
        return String(o.rows[0].id);
      });
      const kotEnq1 = await store.enqueueKitchenPrintJob(actorA, {
        orderId: paidOrderId,
        printerId: printerA.id,
        idempotencyKey: `kot-rls-${runTag}`,
        reprint: false,
      });
      assert.equal(kotEnq1.idempotentReplay, false);
      assert.equal(kotEnq1.job.status, 'QUEUED');
      assert.match(String(kotEnq1.job.ticketText), /\[ PAID \]/);
      assert.match(String(kotEnq1.job.ticketText), /Fish and Chips/);
      assert.doesNotMatch(String(kotEnq1.job.ticketText), /subtotal|tax|14\.50|17\.40|\bGBP\b|£/i);
      const kotEnq2 = await store.enqueueKitchenPrintJob(actorA, {
        orderId: paidOrderId,
        printerId: printerA.id,
        idempotencyKey: `kot-rls-${runTag}`,
        reprint: false,
      });
      assert.equal(kotEnq2.idempotentReplay, true);
      assert.equal(kotEnq2.job.id, kotEnq1.job.id);

      // Revoke invalidates token lookup immediately
      await store.revokePrintBridgeDevice(actorA, provA.device.id);
      assert.equal(await store.authenticatePrintBridgeToken(sha256Hex(provA.deviceToken)), null);
    } finally {
      await pool.end();
    }
  });
});

