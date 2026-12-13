import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

/** Repository root (apps/api/src/config -> ../../../../). */
export const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const ROOT_ENV_FILE = join(REPO_ROOT, '.env');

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

const logLevel = z
  .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
  .default('info');

/**
 * Root of the file store. A relative path is resolved against the repository root (where `.env`
 * lives), so the API and the worker always agree on it whatever their working directory.
 */
const storageDir = z
  .string()
  .min(1)
  .default('./storage')
  .transform((value) => resolve(REPO_ROOT, value));

export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
export const DEFAULT_OPENAI_MODEL = 'gpt-4o-mini';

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
  GEMINI_API_KEY: z.string().min(1),
  OPENAI_API_KEY: z.string().min(1).optional(),
  EMBEDDING_MODEL: z.string().min(1).default('voyage-4'),
  EMBEDDING_DIMENSIONS: z.coerce.number().int().pipe(z.literal(1024)).default(1024),
  GEMINI_MODEL: z.string().min(1).default(DEFAULT_GEMINI_MODEL),
  OPENAI_MODEL: z.string().min(1).default(DEFAULT_OPENAI_MODEL),
  STORAGE_DIR: z.string().min(1).default('./storage'),
  MAX_FILE_BYTES: positiveInt.default(50 * 1024 * 1024),
  MAX_PAGES: positiveInt.default(500),
  MAX_DOCUMENTS_PER_USER: positiveInt.default(50),
  MAX_STORAGE_BYTES_PER_USER: positiveInt.default(500 * 1024 * 1024),
});

/**
 * Upload transaction deadline and orphan grace period (PLAN.md §8). An upload promotes its file
 * before its transaction commits, so the sweeper must never age a file past the grace period
 * while that transaction can still commit. The API enforces the deadline (measured from the
 * promoted file's mtime) before COMMIT; both processes read both values and require the grace
 * period to be at least ten times the deadline, so neither can be configured alone into a race.
 */
export const MIN_GRACE_TO_DEADLINE_RATIO = 10;

const uploadTimingFields = {
  UPLOAD_TRANSACTION_TIMEOUT_SECONDS: z.coerce.number().int().min(5).max(600).default(60),
  /** Files younger than this are never swept. */
  ORPHAN_GRACE_MINUTES: positiveInt.default(60),
};

function checkUploadTiming(
  env: { UPLOAD_TRANSACTION_TIMEOUT_SECONDS: number; ORPHAN_GRACE_MINUTES: number },
  ctx: z.RefinementCtx,
): void {
  if (
    env.ORPHAN_GRACE_MINUTES * 60 <
    MIN_GRACE_TO_DEADLINE_RATIO * env.UPLOAD_TRANSACTION_TIMEOUT_SECONDS
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['ORPHAN_GRACE_MINUTES'],
      message: `must be at least ${MIN_GRACE_TO_DEADLINE_RATIO}x UPLOAD_TRANSACTION_TIMEOUT_SECONDS`,
    });
  }
}

const origin = z.url({ protocol: /^https?$/ }).transform((value, ctx) => {
  const parsed = new URL(value);
  if (parsed.origin !== value.replace(/\/$/, '')) {
    ctx.addIssue({ code: 'custom', message: 'must be an origin (scheme://host[:port]) only' });
    return z.NEVER;
  }
  return parsed.origin;
});

/**
 * HTTP and session settings for the API process (M1). Provider keys are not part of this schema:
 * they become required when the modules that use them are wired into the server (M3/M4).
 */
export const httpEnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    DATABASE_URL_RUNTIME: postgresUrl,
    API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    API_HOST: z.string().min(1).default('127.0.0.1'),
    /** Comma-separated origins allowed to make state-changing requests (the web app's origin). */
    APP_ORIGINS: z
      .string()
      .default('http://localhost:3000')
      .transform((value) =>
        value
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      )
      .pipe(z.array(origin).min(1)),
    /** Express `trust proxy`. The web app's /api rewrite reaches the API from loopback. */
    TRUST_PROXY: z.string().min(1).default('loopback'),
    /** Sliding session lifetime. The database caps a session TTL at 30 days. */
    SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(720).default(168),
    LOGIN_RATE_LIMIT_PER_15_MIN: positiveInt.default(10),
    SIGNUP_RATE_LIMIT_PER_HOUR: positiveInt.default(5),
    LOG_LEVEL: logLevel,
    // --- uploads and quotas (M2, PLAN.md §9) ---
    STORAGE_DIR: storageDir,
    MAX_FILE_BYTES: positiveInt.default(50 * 1024 * 1024),
    MAX_DOCUMENTS_PER_USER: positiveInt.default(50),
    MAX_STORAGE_BYTES_PER_USER: positiveInt.default(500 * 1024 * 1024),
    UPLOAD_RATE_LIMIT_PER_HOUR: positiveInt.default(30),
    ...uploadTimingFields,
  })
  .superRefine(checkUploadTiming);

/**
 * Ingestion settings (M3, PLAN.md §4, §9–10). The embedding model is recorded on every chunk;
 * retrieval filters on it, so changing it makes existing documents unsearchable until reprocessed.
 */
const ingestionFields = {
  EMBEDDING_PROVIDER: z.enum(['voyage']).default('voyage'),
  VOYAGE_API_KEY: z.string().min(1),
  EMBEDDING_MODEL: z.string().min(1).default('voyage-4'),
  /** Fixed by the chunks.embedding column type, vector(1024). */
  EMBEDDING_DIMENSIONS: z.coerce.number().int().pipe(z.literal(1024)).default(1024),
  EMBEDDING_BATCH_SIZE: z.coerce.number().int().min(1).max(1000).default(128),
  MAX_FILE_BYTES: positiveInt.default(50 * 1024 * 1024),
  MAX_PAGES: positiveInt.default(500),
  /** Wall-clock limit for parsing one PDF in its worker thread. */
  EXTRACT_TIMEOUT_SECONDS: z.coerce.number().int().min(5).max(600).default(180),
  /** Heap limit of the PDF worker thread. */
  EXTRACT_MAX_HEAP_MB: z.coerce.number().int().min(128).max(8192).default(1024),
};

/**
 * Settings for the worker process (M2: delete-file and orphan sweep; M3: ingestion;
 * M6: reconciliation).
 */
export const workerEnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    DATABASE_URL_RUNTIME: postgresUrl,
    LOG_LEVEL: logLevel,
    STORAGE_DIR: storageDir,
    ...uploadTimingFields,
    ...ingestionFields,
    /**
     * A queued/processing version untouched this long is re-sent to ingest. Longer than an
     * ingest job's 15-minute expiry, so a job that is merely slow is not duplicated.
     */
    RECONCILE_STALE_MINUTES: z.coerce.number().int().min(20).max(1440).default(30),
    /** A version still not processed this long after upload is failed (processing_failed). */
    RECONCILE_GIVE_UP_HOURS: z.coerce.number().int().min(1).max(720).default(24),
  })
  .superRefine(checkUploadTiming);

/**
 * Question answering in the API process (M4, PLAN.md §12). Parsed separately from httpEnvSchema
 * so the server can report missing provider keys on their own. EMBEDDING_MODEL must match the
 * worker's: retrieval searches only chunks recorded with this model.
 */
export const chatEnvSchema = z.object({
  EMBEDDING_PROVIDER: z.enum(['voyage']).default('voyage'),
  VOYAGE_API_KEY: z.string().min(1),
  EMBEDDING_MODEL: z.string().min(1).default('voyage-4'),
  EMBEDDING_DIMENSIONS: z.coerce.number().int().pipe(z.literal(1024)).default(1024),
  /** Primary LLM provider for every operation (rewrite, answer, support check): required. */
  GEMINI_API_KEY: z.string().min(1),
  GEMINI_MODEL: z.string().min(1).default(DEFAULT_GEMINI_MODEL),
  /**
   * Fallback LLM provider, optional. Called only when Gemini fails with a retryable error (429 or
   * quota, timeout, network, 5xx). Unset: Gemini works normally and such failures return 503.
   */
  OPENAI_API_KEY: z.string().min(1).optional(),
  OPENAI_MODEL: z.string().min(1).default(DEFAULT_OPENAI_MODEL),
  /** Output limit of an answer, for either provider (gpt-4o-mini allows at most 16,384). */
  LLM_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(1024).max(64_000).default(16_000),
  /** Per-call timeout, per provider: a fallback call gets its own timeout. */
  LLM_TIMEOUT_SECONDS: z.coerce.number().int().min(10).max(600).default(60),
  /** Candidates from each retriever before fusion (PLAN.md §12 step 4). */
  RETRIEVAL_CANDIDATES: z.coerce.number().int().min(1).max(200).default(50),
  /** Chunks kept after reciprocal rank fusion. */
  RETRIEVAL_TOP_K: z.coerce.number().int().min(1).max(50).default(10),
  RETRIEVAL_RRF_K: z.coerce.number().int().min(1).max(1000).default(60),
  /** Early exit: no full-text hit and best cosine similarity below this means "not found". */
  RETRIEVAL_MIN_SIMILARITY: z.coerce.number().min(-1).max(1).default(0.15),
  /** Estimated-token budget for the passages sent to the model. */
  CONTEXT_MAX_PASSAGE_TOKENS: z.coerce.number().int().min(1000).max(200_000).default(24_000),
  MAX_QUESTION_CHARS: z.coerce.number().int().min(100).max(8000).default(2000),
  CHAT_RATE_LIMIT_PER_HOUR: positiveInt.default(120),
});

export type ChatEnv = z.infer<typeof chatEnvSchema>;
export type HttpEnv = z.infer<typeof httpEnvSchema>;
export type WorkerEnv = z.infer<typeof workerEnvSchema>;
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
