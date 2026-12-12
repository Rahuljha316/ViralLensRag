import { createHash, randomBytes } from 'node:crypto';

/** A session token: 32 random bytes, sent to the browser as base64url (43 characters). */
const TOKEN_BYTES = 32;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export interface SessionToken {
  /** The value placed in the cookie. Never stored or logged. */
  readonly cookieValue: string;
  /** SHA-256 of the raw token bytes: the only form stored in the database. */
  readonly hash: Buffer;
}

export function newSessionToken(): SessionToken {
  const raw = randomBytes(TOKEN_BYTES);
  return { cookieValue: raw.toString('base64url'), hash: sha256(raw) };
}

/** Hashes a cookie value, or returns undefined if it cannot be a token we issued. */
export function hashCookieValue(value: unknown): Buffer | undefined {
  if (typeof value !== 'string' || !TOKEN_PATTERN.test(value)) return undefined;
  const raw = Buffer.from(value, 'base64url');
  if (raw.length !== TOKEN_BYTES || raw.toString('base64url') !== value) return undefined;
  return sha256(raw);
}

function sha256(data: Buffer): Buffer {
  return createHash('sha256').update(data).digest();
}
