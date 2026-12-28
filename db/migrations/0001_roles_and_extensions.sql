-- BEGFLOW 2.0 — Migration 0001: Extensions and Dedicated Database Roles
-- Execute using a superuser / local Docker admin account ONLY during initial bootstrap.
-- Runtime API MUST connect exclusively as begflow_app (NOINHERIT, NOBYPASSRLS).

CREATE EXTENSION IF NOT EXISTS pgcrypto;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'begflow_app') THEN
    CREATE ROLE begflow_app LOGIN NOINHERIT NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'begflow_migrator') THEN
    CREATE ROLE begflow_migrator NOLOGIN NOINHERIT NOSUPERUSER;
  END IF;
END
$$;

-- Never grant CREATE on public schema to runtime role.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM begflow_app;
GRANT USAGE ON SCHEMA public TO begflow_app;

-- Note: Set local dev password securely outside git history:
--   ALTER ROLE begflow_app WITH PASSWORD '<your_local_random_password>';
