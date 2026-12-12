import { randomBytes } from 'node:crypto';
import { hash, verify } from '@node-rs/argon2';

export interface PasswordHasher {
  hash(password: string): Promise<string>;
  /** Never throws: a malformed stored hash verifies as false. */
  verify(storedHash: string, password: string): Promise<boolean>;
}

/**
 * OWASP-recommended argon2id parameters (19 MiB, 2 iterations, 1 lane). argon2id is the library's
 * default algorithm (its `Algorithm` const enum cannot be imported under verbatimModuleSyntax);
 * the tests assert the `$argon2id$` prefix.
 */
const ARGON2_OPTIONS = {
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
} as const;

export const argon2Hasher: PasswordHasher = {
  hash: (password) => hash(password, ARGON2_OPTIONS),
  verify: async (storedHash, password) => {
    try {
      return await verify(storedHash, password);
    } catch {
      return false;
    }
  },
};

/**
 * Verifies a login attempt. When the email is unknown, the password is still verified, against a
 * dummy hash made with the same parameters, so response time does not reveal whether the email
 * exists (PLAN.md §6).
 */
export class CredentialVerifier {
  private dummyHash: Promise<string> | undefined;

  constructor(private readonly hasher: PasswordHasher) {}

  async verify(storedHash: string | undefined, password: string): Promise<boolean> {
    if (storedHash === undefined) {
      this.dummyHash ??= this.hasher.hash(randomBytes(32).toString('base64url'));
      await this.hasher.verify(await this.dummyHash, password);
      return false;
    }
    return this.hasher.verify(storedHash, password);
  }

  /** Computes the dummy hash ahead of the first login so that login is not slower. */
  async warmUp(): Promise<void> {
    this.dummyHash ??= this.hasher.hash(randomBytes(32).toString('base64url'));
    await this.dummyHash;
  }
}
