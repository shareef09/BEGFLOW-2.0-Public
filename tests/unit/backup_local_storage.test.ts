import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { describe, it } from 'node:test';
import { LocalEncryptedBackupStorage } from '../../server/modules/backups/localStorage.ts';

describe('BEGFLOW local backup storage', () => {
  it('writes atomically, verifies checksum, lists, downloads and deletes encrypted payloads', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'begflow-backups-'));
    try {
      const storage = new LocalEncryptedBackupStorage(root);
      const payload = crypto.randomBytes(128);
      const digest = crypto.createHash('sha256').update(payload).digest('hex');
      const result = await storage.upload('daily/backup-001.bfenc', payload, digest);
      assert.equal(result.encrypted, true);
      assert.equal(result.sha256, digest);
      assert.deepEqual(Buffer.from(await storage.download(result.storageKey)), payload);
      assert.equal(await storage.headChecksum(result.storageKey), digest);
      assert.deepEqual(await storage.list('daily/'), ['daily/backup-001.bfenc']);
      await storage.delete(result.storageKey);
      assert.equal(await storage.headChecksum(result.storageKey), null);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('rejects checksum mismatch, relative roots and traversal keys', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'begflow-backups-'));
    try {
      assert.throws(() => new LocalEncryptedBackupStorage('relative/backups'));
      const storage = new LocalEncryptedBackupStorage(root);
      await assert.rejects(() => storage.upload('../escape', Buffer.from('x'), '0'.repeat(64)));
      await assert.rejects(() => storage.download('..\\escape'));
      await assert.rejects(() => storage.upload('valid/file', Buffer.from('x'), '0'.repeat(64)));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('does not follow symbolic links while listing backup files', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'begflow-backups-'));
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'begflow-outside-'));
    try {
      await fs.writeFile(path.join(outside, 'secret.txt'), 'not a backup');
      await fs.symlink(outside, path.join(root, 'linked'), 'dir');
      const storage = new LocalEncryptedBackupStorage(root);
      assert.deepEqual(await storage.list(), []);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(outside, { recursive: true, force: true });
    }
  });
});
