import { Pool, type PoolClient } from 'pg';
import { env } from '../config/env.ts';
import { uuidSchema } from '../../shared/validation/schemas.ts';

let appPool: Pool | null = null;

/**
 * Lazily creates the runtime PostgreSQL connection pool using the unprivileged
 * begflow_app role (NOINHERIT, NOBYPASSRLS). Never creates a pool when DATABASE_URL is empty.
 */
export function getAppPool(): Pool {
  if (!env.databaseUrl) {
    throw new Error('DATABASE_URL is not configured. Start local Docker PostgreSQL (Option A) to connect.');
  }
  if (!appPool) {
    appPool = new Pool({
      connectionString: env.databaseUrl,
      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
      application_name: 'begflow_api_app',
    });
  }
  return appPool;
}

export function isDatabaseConfigured(): boolean {
  return Boolean(env.databaseUrl);
}

/**
 * Executes a database callback strictly inside a tenant-scoped transaction.
 * Uses set_config('app.tenant_id', $1, true) where is_local=true guarantees
 * pooled connections NEVER leak tenant context to subsequent requests.
 */
export async function withTenantTx<T>(
  tenantId: string,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const safeTenantId = uuidSchema.parse(tenantId);
  const pool = getAppPool();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [safeTenantId]);
    await client.query("SELECT set_config('app.is_super_admin', 'false', true)");
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function closeAppPool(): Promise<void> {
  if (appPool) {
    await appPool.end();
    appPool = null;
  }
}
