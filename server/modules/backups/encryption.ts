import crypto from 'node:crypto';

const ENVELOPE_VERSION = 'BEGFLOW_BACKUP_V1';
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

export interface EncryptedBackupEnvelope {
  version: typeof ENVELOPE_VERSION;
  algorithm: 'aes-256-gcm';
  nonce: string;
  tag: string;
  ciphertext: string;
  plaintextSha256: string;
}

function decodeKey(rawKey: string): Buffer {
  const value = rawKey.trim();
  let key: Buffer;
  if (/^[a-fA-F0-9]{64}$/.test(value)) {
    key = Buffer.from(value, 'hex');
  } else {
    key = Buffer.from(value, 'base64url');
  }
  if (key.length !== KEY_BYTES) {
    throw new Error('Backup encryption key must decode to exactly 32 bytes (64 hex characters or base64url).');
  }
  return key;
}

export function encryptBackup(plaintext: Uint8Array, rawKey: string): Buffer {
  if (plaintext.byteLength === 0) throw new Error('Refusing to encrypt an empty backup.');
  const key = decodeKey(rawKey);
  const nonce = crypto.randomBytes(NONCE_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const envelope: EncryptedBackupEnvelope = {
    version: ENVELOPE_VERSION,
    algorithm: 'aes-256-gcm',
    nonce: nonce.toString('base64url'),
    tag: cipher.getAuthTag().toString('base64url'),
    ciphertext: ciphertext.toString('base64url'),
    plaintextSha256: crypto.createHash('sha256').update(plaintext).digest('hex'),
  };
  return Buffer.from(JSON.stringify(envelope), 'utf8');
}

export function decryptBackup(encryptedEnvelope: Uint8Array, rawKey: string): Buffer {
  let envelope: EncryptedBackupEnvelope;
  try {
    envelope = JSON.parse(Buffer.from(encryptedEnvelope).toString('utf8')) as EncryptedBackupEnvelope;
  } catch {
    throw new Error('Backup envelope is not valid JSON.');
  }
  if (
    envelope.version !== ENVELOPE_VERSION ||
    envelope.algorithm !== 'aes-256-gcm' ||
    typeof envelope.nonce !== 'string' ||
    typeof envelope.tag !== 'string' ||
    typeof envelope.ciphertext !== 'string' ||
    typeof envelope.plaintextSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(envelope.plaintextSha256)
  ) {
    throw new Error('Unsupported or malformed backup envelope.');
  }
  const nonce = Buffer.from(envelope.nonce, 'base64url');
  const tag = Buffer.from(envelope.tag, 'base64url');
  if (nonce.length !== NONCE_BYTES || tag.length !== TAG_BYTES) {
    throw new Error('Backup envelope nonce or authentication tag is invalid.');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', decodeKey(rawKey), nonce, { authTagLength: TAG_BYTES });
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(envelope.ciphertext, 'base64url')),
    decipher.final(),
  ]);
  const digest = crypto.createHash('sha256').update(plaintext).digest('hex');
  if (!crypto.timingSafeEqual(Buffer.from(digest, 'hex'), Buffer.from(envelope.plaintextSha256, 'hex'))) {
    throw new Error('Backup plaintext checksum verification failed.');
  }
  return plaintext;
}
