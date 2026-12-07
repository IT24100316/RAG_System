import crypto from "crypto";
import argon2 from "argon2";

export const ARGON2_SALT_LENGTH = 16;

export const ARGON2_HASH_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 65536,
  timeCost: 3,
  parallelism: 4,
  hashLength: 32,
  version: 0x13,
} as const;

/**
 * Hash a non-empty plaintext password using Argon2id with Python-compatible
 * parameters and a 16-byte cryptographically random salt (standard PHC format).
 */
export async function hashPassword(password: string): Promise<string> {
  if (typeof password !== "string" || password.length === 0) {
    throw new Error("Password must be a non-empty string.");
  }

  const salt = crypto.randomBytes(ARGON2_SALT_LENGTH);
  return argon2.hash(password, {
    ...ARGON2_HASH_OPTIONS,
    salt,
  });
}

/**
 * Safely verify a plaintext password against a stored Argon2 PHC hash.
 * Returns false (never throws) for empty inputs or malformed hashes.
 */
export async function verifyPassword(
  storedHash: string,
  password: string
): Promise<boolean> {
  if (
    typeof storedHash !== "string" ||
    storedHash.length === 0 ||
    typeof password !== "string" ||
    password.length === 0
  ) {
    return false;
  }

  try {
    return await argon2.verify(storedHash, password);
  } catch {
    return false;
  }
}
