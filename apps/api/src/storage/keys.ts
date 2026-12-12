import { randomUUID } from 'node:crypto';

/**
 * Storage keys (PLAN.md §8, D12): `objects/<uuid>.pdf`, generated per version, globally unique and
 * immutable. Never derived from the filename or the user, never reused, never renamed. The same
 * pattern is enforced by the `document_versions.storage_key` CHECK constraint.
 */
export const STORAGE_KEY_PATTERN = /^objects\/[0-9a-f-]{36}\.pdf$/;

export function newStorageKey(): string {
  return `objects/${randomUUID()}.pdf`;
}

export function isStorageKey(value: unknown): value is string {
  return typeof value === 'string' && STORAGE_KEY_PATTERN.test(value);
}

export class InvalidStorageKeyError extends Error {
  override readonly name = 'InvalidStorageKeyError';
  constructor() {
    // The offending value is not included: it is untrusted input.
    super('invalid storage key');
  }
}

/** Throws unless `value` is a well-formed key. Every adapter method calls this first. */
export function assertStorageKey(value: unknown): asserts value is string {
  if (!isStorageKey(value)) throw new InvalidStorageKeyError();
}

/** The UUID part of a key (`objects/<uuid>.pdf` -> `<uuid>`). */
export function keyId(key: string): string {
  assertStorageKey(key);
  return key.slice('objects/'.length, -'.pdf'.length);
}
