import crypto from 'node:crypto';

const DEFAULT_SCRYPT_N = 32768;
const DEFAULT_SCRYPT_R = 8;
const DEFAULT_SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;

const SALT_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

function generateSalt(length = 16) {
  const bytes = crypto.randomBytes(length);
  let salt = '';
  for (let i = 0; i < length; i += 1) {
    salt += SALT_CHARS[bytes[i] % SALT_CHARS.length];
  }
  return salt;
}

/**
 * Generate a Werkzeug-compatible scrypt password hash so existing DB rows and
 * future Node/Python reads share the exact same format.
 */
export function hashPassword(password) {
  const salt = generateSalt(16);
  const derived = crypto.scryptSync(String(password), salt, SCRYPT_KEYLEN, {
    N: DEFAULT_SCRYPT_N,
    r: DEFAULT_SCRYPT_R,
    p: DEFAULT_SCRYPT_P,
    maxmem: 128 * 1024 * 1024,
  });
  return `scrypt:${DEFAULT_SCRYPT_N}:${DEFAULT_SCRYPT_R}:${DEFAULT_SCRYPT_P}$${salt}$${derived.toString('hex')}`;
}

/**
 * Verify Werkzeug scrypt or pbkdf2 hashes using constant-time comparison.
 */
export function verifyPassword(storedHash, candidatePassword) {
  if (!storedHash || typeof storedHash !== 'string' || typeof candidatePassword !== 'string') {
    return false;
  }
  const parts = storedHash.split('$');
  if (parts.length !== 3) return false;
  const [method, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;

  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const methodParts = method.split(':');

  try {
    if (methodParts[0] === 'scrypt') {
      const N = Number(methodParts[1] || DEFAULT_SCRYPT_N);
      const r = Number(methodParts[2] || DEFAULT_SCRYPT_R);
      const p = Number(methodParts[3] || DEFAULT_SCRYPT_P);
      const derived = crypto.scryptSync(candidatePassword, salt, expectedBuf.length, {
        N,
        r,
        p,
        maxmem: Math.max(128 * 1024 * 1024, 128 * N * r * 2),
      });
      return derived.length === expectedBuf.length && crypto.timingSafeEqual(derived, expectedBuf);
    }

    if (methodParts[0] === 'pbkdf2') {
      const digest = methodParts[1] || 'sha256';
      const iterations = Number(methodParts[2] || 600000);
      const derived = crypto.pbkdf2Sync(candidatePassword, salt, iterations, expectedBuf.length, digest);
      return derived.length === expectedBuf.length && crypto.timingSafeEqual(derived, expectedBuf);
    }
  } catch {
    return false;
  }

  return false;
}
