export interface DatabaseReadiness {
  configured: boolean;
  reachable: boolean;
  mode: 'postgresql' | 'not_configured';
}

/**
 * Readiness is based on an actual database probe, not merely the presence
 * of DATABASE_URL. The PostgreSQL pool enforces a connection timeout.
 */
export async function evaluateDatabaseReadiness(
  configured: boolean,
  probe: () => Promise<unknown>,
): Promise<DatabaseReadiness> {
  if (!configured) {
    return { configured: false, reachable: false, mode: 'not_configured' };
  }

  try {
    await probe();
    return { configured: true, reachable: true, mode: 'postgresql' };
  } catch {
    return { configured: true, reachable: false, mode: 'postgresql' };
  }
}
