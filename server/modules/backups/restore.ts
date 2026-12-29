import { decryptBackup } from './encryption.ts';
import { spawn } from 'node:child_process';

function postgresEnv(databaseUrl: string): NodeJS.ProcessEnv {
  const url = new URL(databaseUrl);
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) {
    throw new Error('Restore requires a PostgreSQL DATABASE_URL.');
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PGHOST: url.hostname,
    PGPORT: url.port || '5432',
    PGDATABASE: decodeURIComponent(url.pathname.replace(/^\//, '')),
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGCONNECT_TIMEOUT: '10',
  };
  const sslmode = url.searchParams.get('sslmode');
  if (sslmode) env.PGSSLMODE = sslmode;
  return env;
}

/**
 * Destructively restores a verified custom-format dump into the explicitly confirmed
 * target database. Caller must enforce an out-of-band exact database-name confirmation.
 */
export async function restoreDatabaseBackup(input: {
  databaseUrl: string;
  encryptedPayload: Uint8Array;
  encryptionKey: string;
  confirmedTargetDatabase: string;
}): Promise<{ restored: true; targetDatabase: string }> {
  const targetEnv = postgresEnv(input.databaseUrl);
  const targetDatabase = targetEnv.PGDATABASE ?? '';
  if (!targetDatabase || input.confirmedTargetDatabase !== targetDatabase) {
    throw new Error('Restore blocked: exact target database name confirmation is required.');
  }
  const dump = decryptBackup(input.encryptedPayload, input.encryptionKey);
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      'pg_restore',
      ['--clean', '--if-exists', '--no-owner', '--no-acl', '--single-transaction', '--exit-on-error', '--dbname', targetDatabase, '-'],
      { env: targetEnv, stdio: ['pipe', 'ignore', 'pipe'] },
    );
    const stderr: Buffer[] = [];
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', (error) => reject(new Error(`Unable to start pg_restore: ${error.message}`)));
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(`pg_restore failed (exit ${code}): ${Buffer.concat(stderr).toString('utf8').slice(-4000)}`));
      else resolve();
    });
    child.stdin.end(dump);
  });
  return { restored: true, targetDatabase };
}
