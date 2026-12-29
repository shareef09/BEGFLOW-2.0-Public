import crypto from 'node:crypto';
import { env } from '../server/config/env.ts';
import { LocalEncryptedBackupStorage } from '../server/modules/backups/localStorage.ts';
import { createDatabaseBackup, validateDatabaseBackup } from '../server/modules/backups/databaseBackup.ts';
import { restoreDatabaseBackup } from '../server/modules/backups/restore.ts';

function requireBackupConfiguration(): LocalEncryptedBackupStorage {
  if (!env.backupConfigured || !env.backupLocalDir || !env.backupEncryptionKey) {
    throw new Error('Set BACKUP_LOCAL_DIR and BACKUP_ENCRYPTION_KEY before running backup commands.');
  }
  return new LocalEncryptedBackupStorage(env.backupLocalDir);
}

async function main(): Promise<void> {
  const command = process.argv[2];
  const storage = requireBackupConfiguration();

  if (command === 'create') {
    if (!env.databaseUrl) throw new Error('DATABASE_URL is required to create a database backup.');
    const result = await createDatabaseBackup({
      databaseUrl: env.databaseUrl,
      encryptionKey: env.backupEncryptionKey,
      storage,
    });
    process.stdout.write(JSON.stringify({
      status: 'COMPLETED',
      storageKey: result.storage.storageKey,
      sizeBytes: result.storage.sizeBytes,
      encrypted: result.storage.encrypted,
      encryptedSha256: result.storage.sha256,
      plaintextSha256: result.plaintextSha256,
      dumpFormat: result.dumpFormat,
    }, null, 2) + '\\n');
    return;
  }

  if (command === 'restore') {
    if (!env.databaseUrl) throw new Error('DATABASE_URL is required to restore a database backup.');
    const storageKey = process.argv[3];
    const confirmIndex = process.argv.indexOf('--confirm-target');
    const confirmedTargetDatabase = confirmIndex >= 0 ? process.argv[confirmIndex + 1] : '';
    if (!storageKey || !confirmedTargetDatabase) {
      throw new Error('Restore requires: npm run backup:restore -- <storage-key> --confirm-target <exact-database-name>');
    }
    const encrypted = await storage.download(storageKey);
    const expectedChecksum = await storage.headChecksum(storageKey);
    if (!expectedChecksum || crypto.createHash('sha256').update(encrypted).digest('hex') !== expectedChecksum) {
      throw new Error('Stored backup checksum verification failed.');
    }
    const verified = await validateDatabaseBackup(encrypted, env.backupEncryptionKey);
    if (!verified.valid) throw new Error('Backup validation failed.');
    const result = await restoreDatabaseBackup({
      databaseUrl: env.databaseUrl,
      encryptedPayload: encrypted,
      encryptionKey: env.backupEncryptionKey,
      confirmedTargetDatabase,
    });
    process.stdout.write(JSON.stringify({ status: 'RESTORED', storageKey, ...result }, null, 2) + '\\n');
    return;
  }

  if (command === 'validate') {
    const storageKey = process.argv[3];
    if (!storageKey) throw new Error('Provide the backup storage key to validate.');
    const encrypted = await storage.download(storageKey);
    const expectedChecksum = await storage.headChecksum(storageKey);
    if (!expectedChecksum || crypto.createHash('sha256').update(encrypted).digest('hex') !== expectedChecksum) {
      throw new Error('Stored backup checksum verification failed.');
    }
    const result = await validateDatabaseBackup(encrypted, env.backupEncryptionKey);
    process.stdout.write(JSON.stringify({ status: 'VERIFIED', storageKey, ...result }, null, 2) + '\\n');
    return;
  }

  throw new Error('Usage: npm run backup:create | npm run backup:validate -- <storage-key> | npm run backup:restore -- <storage-key> --confirm-target <database-name>');
}

main().catch((error) => {
  process.stderr.write(`Backup command failed: ${error instanceof Error ? error.message : 'Unknown error'}\\n`);
  process.exitCode = 1;
});
