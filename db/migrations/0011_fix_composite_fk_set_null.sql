-- BEGFLOW 2.0 — Migration 0011: Column-Targeted ON DELETE SET NULL for Composite Tenant FKs
-- Additive & idempotent. Does NOT modify migrations 0001..0010, existing data, grants, or RLS policies.
--
-- PostgreSQL target version: 16 (column-targeted ON DELETE SET NULL (<col>) requires PostgreSQL 15+).
--
-- Problem addressed:
--   Migrations 0004 and 0005 defined three composite foreign keys with bare ON DELETE SET NULL,
--   which instructs PostgreSQL to attempt setting BOTH tenant_id (NOT NULL) and the nullable column
--   to NULL if a referenced parent row is ever deleted by a migrator/maintenance role.
--
-- Affected relationships (tenant_id stays NOT NULL and preserved):
--   1. public.orders (tenant_id, assigned_membership_id) -> public.tenant_memberships (tenant_id, id)
--   2. public.order_status_history (tenant_id, actor_membership_id) -> public.tenant_memberships (tenant_id, id)
--   3. public.print_jobs (tenant_id, kitchen_ticket_id) -> public.kitchen_tickets (tenant_id, id)

DO $$
DECLARE
  v_spec RECORD;
  v_existing RECORD;
  v_src_cols TEXT[];
  v_ref_cols TEXT[];
  v_del_cols TEXT[];
  v_already_valid BOOLEAN;
  v_dropped_any BOOLEAN;
BEGIN
  FOR v_spec IN
    SELECT * FROM (VALUES
      ('orders',               'assigned_membership_id', 'tenant_memberships', 'orders_tenant_assigned_membership_fk'),
      ('order_status_history', 'actor_membership_id',    'tenant_memberships', 'order_status_history_tenant_actor_membership_fk'),
      ('print_jobs',           'kitchen_ticket_id',      'kitchen_tickets',    'print_jobs_tenant_kitchen_ticket_fk')
    ) AS t(src_table, nullable_col, ref_table, new_conname)
  LOOP
    v_already_valid := false;
    v_dropped_any := false;

    FOR v_existing IN
      SELECT c.oid, c.conname, c.conrelid, c.confrelid, c.conkey, c.confkey, c.confdeltype, c.confdelsetcols
      FROM pg_catalog.pg_constraint AS c
      JOIN pg_catalog.pg_class AS rel ON rel.oid = c.conrelid
      JOIN pg_catalog.pg_namespace AS ns ON ns.oid = rel.relnamespace
      JOIN pg_catalog.pg_class AS refrel ON refrel.oid = c.confrelid
      JOIN pg_catalog.pg_namespace AS refns ON refns.oid = refrel.relnamespace
      WHERE ns.nspname = 'public'
        AND rel.relname = v_spec.src_table
        AND refns.nspname = 'public'
        AND refrel.relname = v_spec.ref_table
        AND c.contype = 'f'
    LOOP
      SELECT pg_catalog.array_agg(a.attname::text ORDER BY k.ord)
      INTO v_src_cols
      FROM pg_catalog.unnest(v_existing.conkey) WITH ORDINALITY AS k(attnum, ord)
      JOIN pg_catalog.pg_attribute AS a
        ON a.attrelid = v_existing.conrelid AND a.attnum = k.attnum AND NOT a.attisdropped;

      SELECT pg_catalog.array_agg(a.attname::text ORDER BY k.ord)
      INTO v_ref_cols
      FROM pg_catalog.unnest(v_existing.confkey) WITH ORDINALITY AS k(attnum, ord)
      JOIN pg_catalog.pg_attribute AS a
        ON a.attrelid = v_existing.confrelid AND a.attnum = k.attnum AND NOT a.attisdropped;

      IF v_src_cols = ARRAY['tenant_id', v_spec.nullable_col]::text[]
         AND v_ref_cols = ARRAY['tenant_id', 'id']::text[]
      THEN
        SELECT pg_catalog.array_agg(a.attname::text ORDER BY k.ord)
        INTO v_del_cols
        FROM pg_catalog.unnest(v_existing.confdelsetcols) WITH ORDINALITY AS k(attnum, ord)
        JOIN pg_catalog.pg_attribute AS a
          ON a.attrelid = v_existing.conrelid AND a.attnum = k.attnum AND NOT a.attisdropped;

        IF v_existing.conname = v_spec.new_conname
           AND v_existing.confdeltype = 'n'
           AND v_del_cols = ARRAY[v_spec.nullable_col]::text[]
        THEN
          v_already_valid := true;
        ELSE
          EXECUTE pg_catalog.format(
            'ALTER TABLE public.%I DROP CONSTRAINT %I',
            v_spec.src_table,
            v_existing.conname
          );
          v_dropped_any := true;
        END IF;
      END IF;
    END LOOP;

    IF NOT v_already_valid THEN
      EXECUTE pg_catalog.format(
        'ALTER TABLE public.%I ADD CONSTRAINT %I FOREIGN KEY (tenant_id, %I) REFERENCES public.%I (tenant_id, id) ON DELETE SET NULL (%I)',
        v_spec.src_table,
        v_spec.new_conname,
        v_spec.nullable_col,
        v_spec.ref_table,
        v_spec.nullable_col
      );
    END IF;
  END LOOP;
END
$$;
