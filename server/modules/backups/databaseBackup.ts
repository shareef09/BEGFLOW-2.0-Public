import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { encryptBackup, decryptBackup } from './encryption.ts';
import type { BackupStorageProvider, BackupUploadResult } from '../../../shared/types/contracts.ts';

const MAX_DUMP_BYTES = 512 * 1024 * 1024;

function postgresProcessEnv(databaseUrl: string): NodeJS.ProcessEnv {
  const url = new URL(databaseUrl);
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) {
    throw new Error('Backup requires a PostgreSQL DATABASE_URL.');
  }
  const result: NodeJS.ProcessEnv = {
    ...process.env,
    PGHOST: url.hostname,
    PGPORT: url.port || '5432',
    PGDATABASE: decodeURIComponent(url.pathname.replace(/^\//, '')),
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGCONNECT_TIMEOUT: '10',
  };
  const sslmode = url.searchParams.get('sslmode');
  if (sslmode) result.PGSSLMODE = sslmode;
  return result;
}

function runBinary(binary: string, args: string[], env: NodeJS.ProcessEnv, input?: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let bytes = 0;
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_DUMP_BYTES) {
        child.kill('SIGTERM');
        reject(new Error('Database backup exceeds the 512 MiB safety limit.'));
        return;
      }
      stdout.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', (error) => reject(new Error(`Unable to start ${binary}: ${error.message}`)));
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`${binary} failed (exit ${code}): ${Buffer.concat(stderr).toString('utf8').slice(-4000)}`));
      } else {
        resolve(Buffer.concat(stdout));
      }
    });
    if (input) child.stdin.end(input);
    else child.stdin.end();
  });
}

export interface CreateDatabaseBackupInput {
  databaseUrl: string;
  encryptionKey: string;
  storage: BackupStorageProvider;
  createdAt?: Date;
}

export interface CreatedDatabaseBackup {
  storage: BackupUploadResult;
  plaintextSha256: string;
  dumpFormat: 'postgres_custom';
}

export async function createDatabaseBackup(input: CreateDatabaseBackupInput): Promise<CreatedDatabaseBackup> {
  if (!input.databaseUrl || !input.encryptionKey) {
    throw new Error('Database URL and backup encryption key are required.');
  }
  const dump = await runBinary('pg_dump', ['--format=custom', '--no-owner', '--no-acl', '--compress=6'], postgresProcessEnv(input.databaseUrl));
  if (dump.length === 0) throw new Error('pg_dump returned an empty backup.');
  const encrypted = encryptBackup(dump, input.encryptionKey);
  const digest = crypto.createHash('sha256').update(encrypted).digest('hex');
  const stamp = (input.createdAt ?? new Date()).toISOString().replace(/[:.]/g, '-');
  const storageKey = `database/${stamp}-${crypto.randomUUID()}.bfenc`;
  const stored = await input.storage.upload(storageKey, encrypted, digest);
  return {
    storage: stored,
    plaintextSha256: crypto.createHash('sha256').update(dump).digest('hex'),
    dumpFormat: 'postgres_custom',
  };
}

/**
 * Verifies decryption, authenticated integrity, and PostgreSQL custom-dump readability.
 * This is a non-destructive validation; it does not restore or modify a database.
 */
export async function validateDatabaseBackup(
  encryptedPayload: Uint8Array,
  encryptionKey: string,
): Promise<{ valid: true; sizeBytes: number; plaintextSha256: string }> {
  const dump = decryptBackup(encryptedPayload, encryptionKey);
  const listing = await runBinary('pg_restore', ['--list'], process.env, dump);
  if (!listing.toString('utf8').includes('Dumped from database version')) {
    throw new Error('Backup is not a readable PostgreSQL custom-format dump.');
  }
  return {
    valid: true,
    sizeBytes: dump.length,
    plaintextSha256: crypto.createHash('sha256').update(dump).digest('hex'),
  };
}
