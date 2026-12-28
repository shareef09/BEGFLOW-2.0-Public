import crypto from 'node:crypto';

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LEN = 64;
const SALT_BYTES = 16;

// Precomputed dummy scrypt hash for constant-time user-enumeration mitigation when email is unknown.
const DUMMY_SALT = crypto.randomBytes(SALT_BYTES);
const DUMMY_HASH_PROMISE = deriveScrypt('begflow-timing-dummy-password-do-not-use', DUMMY_SALT, SCRYPT_N, SCRYPT_R, SCRYPT_P);

function deriveScrypt(
  password: string,
  salt: Buffer,
  N: number,
  r: number,
  p: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(
      password,
      salt,
      KEY_LEN,
      { N, r, p, maxmem: 64 * 1024 * 1024 },
      (err, derivedKey) => {
        if (err) reject(err);
        else resolve(derivedKey);
      },
    );
  });
}

/**
 * Hashes a password with Node's built-in async scrypt and a unique random salt.
 * Encoded format: scrypt$N$r$p$saltBase64url$hashBase64url
 */
export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(SALT_BYTES);
  const derived = await deriveScrypt(password, salt, SCRYPT_N, SCRYPT_R, SCRYPT_P);
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64url')}$${derived.toString('base64url')}`;
}

/**
 * Verifies a password against an encoded scrypt hash using timing-safe equality.
 * Returns false (never throws) on malformed/placeholder hashes.
 */
export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  if (!storedHash || !storedHash.startsWith('scrypt$')) {
    return false;
  }
  const parts = storedHash.split('$');
  if (parts.length !== 6) {
    return false;
  }
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const isPowerOfTwo = (n: number) => n > 0 && (n & (n - 1)) === 0;
  if (
    !Number.isInteger(N) ||
    !Number.isInteger(r) ||
    !Number.isInteger(p) ||
    N < 1024 ||
    N > 131072 ||
    !isPowerOfTwo(N) ||
    r < 1 ||
    r > 32 ||
    p < 1 ||
    p > 4
  ) {
    return false;
  }
  try {
    const salt = Buffer.from(parts[4], 'base64url');
    const expected = Buffer.from(parts[5], 'base64url');
    if (salt.length < 8 || expected.length !== KEY_LEN) {
      return false;
    }
    const derived = await deriveScrypt(password, salt, N, r, p);
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

/**
 * Executes a real scrypt derivation against a dummy salt so unknown-email logins
 * take similar wall-clock time to known-email wrong-password logins.
 */
export async function consumeDummyPasswordVerification(password: string): Promise<void> {
  const dummyExpected = await DUMMY_HASH_PROMISE;
  const derived = await deriveScrypt(password, DUMMY_SALT, SCRYPT_N, SCRYPT_R, SCRYPT_P);
  crypto.timingSafeEqual(derived, dummyExpected);
}
