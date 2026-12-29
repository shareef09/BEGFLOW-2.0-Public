import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type {
  BackupStorageProvider,
  BackupUploadResult,
} from '../../../shared/types/contracts.ts';

function validateStorageKey(storageKey: string): string {
  if (
    !storageKey ||
    storageKey.length > 240 ||
    storageKey.startsWith('/') ||
    storageKey.includes('\\') ||
    storageKey.split('/').some((part) => !part || part === '.' || part === '..' || !/^[a-zA-Z0-9._-]+$/.test(part))
  ) {
    throw new Error('Invalid backup storage key.');
  }
  return storageKey;
}

function sha256(payload: Uint8Array): string {
  return crypto.createHash('sha256').update(payload).digest('hex');
}

export class LocalEncryptedBackupStorage implements BackupStorageProvider {
  readonly providerType = 'local_encrypted' as const;
  private readonly root: string;

  constructor(rootDirectory: string) {
    if (!rootDirectory.trim() || !path.isAbsolute(rootDirectory)) {
      throw new Error('Backup directory must be configured as an absolute path.');
    }
    this.root = path.resolve(rootDirectory);
  }

  private resolveKey(storageKey: string): string {
    const safeKey = validateStorageKey(storageKey);
    const target = path.resolve(this.root, safeKey);
    if (!target.startsWith(this.root + path.sep)) {
      throw new Error('Backup storage key escapes the configured directory.');
    }
    return target;
  }

  async upload(storageKey: string, encryptedPayload: Uint8Array, expectedSha256: string): Promise<BackupUploadResult> {
    const target = this.resolveKey(storageKey);
    const actualSha256 = sha256(encryptedPayload);
    if (!/^[a-f0-9]{64}$/.test(expectedSha256) || actualSha256 !== expectedSha256) {
      throw new Error('Encrypted backup checksum does not match the supplied SHA-256.');
    }
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    const temporary = `${target}.${crypto.randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporary, encryptedPayload, { flag: 'wx', mode: 0o600 });
      await fs.rename(temporary, target);
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
    return {
      providerType: this.providerType,
      storageKey,
      sha256: actualSha256,
      sizeBytes: encryptedPayload.byteLength,
      encrypted: true,
      uploadedAt: new Date().toISOString(),
    };
  }

  async download(storageKey: string): Promise<Uint8Array> {
    return fs.readFile(this.resolveKey(storageKey));
  }

  async headChecksum(storageKey: string): Promise<string | null> {
    try {
      return sha256(await fs.readFile(this.resolveKey(storageKey)));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  async list(prefix = ''): Promise<string[]> {
    if (prefix && (prefix.startsWith('/') || prefix.includes('\\') || prefix.split('/').some((p) => p === '..' || p === '.'))) {
      throw new Error('Invalid backup prefix.');
    }
    const output: string[] = [];
    const walk = async (directory: string, relative: string): Promise<void> => {
      let entries;
      try {
        entries = await fs.readdir(directory, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
        const fullPath = path.join(directory, entry.name);
        if (entry.isDirectory()) await walk(fullPath, childRelative);
        else if (entry.isFile() && childRelative.startsWith(prefix)) output.push(childRelative);
      }
    };
    await walk(this.root, '');
    return output.sort();
  }

  async delete(storageKey: string): Promise<void> {
    await fs.rm(this.resolveKey(storageKey), { force: true });
  }
}
