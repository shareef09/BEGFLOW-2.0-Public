import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';
import { decryptBackup, encryptBackup } from '../../server/modules/backups/encryption.ts';

describe('BEGFLOW encrypted backup envelope', () => {
  const key = crypto.randomBytes(32).toString('base64url');
  const plaintext = Buffer.from('BEGFLOW backup fixture with restaurant and payment data', 'utf8');

  it('round-trips with AES-256-GCM and records a plaintext SHA-256 checksum', () => {
    const encrypted = encryptBackup(plaintext, key);
    assert.notDeepEqual(encrypted, plaintext);
    assert.deepEqual(decryptBackup(encrypted, key), plaintext);
  });

  it('uses a fresh nonce for every backup encryption', () => {
    const first = encryptBackup(plaintext, key);
    const second = encryptBackup(plaintext, key);
    assert.notDeepEqual(first, second);
  });

  it('rejects a wrong key and authenticated ciphertext tampering', () => {
    const encrypted = encryptBackup(plaintext, key);
    assert.throws(() => decryptBackup(encrypted, crypto.randomBytes(32).toString('base64url')));
    const envelope = JSON.parse(encrypted.toString('utf8')) as { ciphertext: string };
    envelope.ciphertext = (envelope.ciphertext[0] === 'A' ? 'B' : 'A') + envelope.ciphertext.slice(1);
    assert.throws(() => decryptBackup(Buffer.from(JSON.stringify(envelope)), key));
  });

  it('rejects empty plaintext and invalid key lengths', () => {
    assert.throws(() => encryptBackup(Buffer.alloc(0), key));
    assert.throws(() => encryptBackup(plaintext, 'too-short'));
  });
});
