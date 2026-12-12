import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

/** Repository root `.env` (apps/api/src/config -> ../../../../.env). */
const ROOT_ENV_FILE = fileURLToPath(new URL('../../../../.env', import.meta.url));

/**
 * Loads the repository's `.env` into `process.env` if it exists. Variables that are already set
 * in the environment take precedence. Safe to call more than once.
 */
export function loadDotenv(file: string = ROOT_ENV_FILE): void {
  if (existsSync(file)) process.loadEnvFile(file);
}

const postgresUrl = z.url({
  protocol: /^postgres(ql)?$/,
  error: 'must be a postgres:// connection URL',
});

const positiveInt = z.coerce.number().int().positive();

/** Connections used by migrations (owner) and by the API/worker (runtime). */
export const dbEnvSchema = z.object({
  DATABASE_URL_OWNER: postgresUrl,
  DATABASE_URL_RUNTIME: postgresUrl,
});

/** Connections used by the test suite against the `rag_test` database. */
export const testDbEnvSchema = z.object({
  TEST_DATABASE_URL_OWNER: postgresUrl,
  TEST_DATABASE_URL_RUNTIME: postgresUrl,
});

/** Full configuration for the API and worker processes (used from M1 onwards). */
export const appEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL_RUNTIME: postgresUrl,
  VOYAGE_API_KEY: z.string().min(1),
  ANTHROPIC_API_KEY: z.string().min(1),
  EMBEDDING_MODEL: z.string().min(1).default('voyage-4'),
  EMBEDDING_DIMENSIONS: z.coerce.number().int().pipe(z.literal(1024)).default(1024),
  LLM_MODEL: z.string().min(1).default('claude-opus-5-5'),
  STORAGE_DIR: z.string().min(1).default('./storage'),
  MAX_FILE_BYTES: positiveInt.default(50 * 1024 * 1024),
  MAX_PAGES: positiveInt.default(500),
  MAX_DOCUMENTS_PER_USER: positiveInt.default(50),
  MAX_STORAGE_BYTES_PER_USER: positiveInt.default(500 * 1024 * 1024),
});

export type DbEnv = z.infer<typeof dbEnvSchema>;
export type TestDbEnv = z.infer<typeof testDbEnvSchema>;
export type AppEnv = z.infer<typeof appEnvSchema>;

export class EnvError extends Error {
  override readonly name = 'EnvError';
}

/**
 * Validates environment variables against a schema. The error lists variable names and problems
 * only, never values, so secrets cannot leak into logs.
 */
export function parseEnv<S extends z.ZodType>(
  schema: S,
  source: Record<string, string | undefined> = process.env,
): z.infer<S> {
  // Treat empty strings as unset so `KEY=` in .env falls back to defaults or fails as missing.
  const cleaned = Object.fromEntries(
    Object.entries(source).filter(([, value]) => value !== undefined && value !== ''),
  );
  const result = schema.safeParse(cleaned);
  if (!result.success) {
    const lines = result.error.issues.map((issue) => {
      const key = issue.path.join('.') || '(root)';
      const missing = issue.path.length === 1 && cleaned[String(issue.path[0])] === undefined;
      return `  - ${key}: ${missing ? 'is required' : issue.message}`;
    });
    throw new EnvError(`Invalid environment configuration:\n${lines.join('\n')}`);
  }
  return result.data;
}
