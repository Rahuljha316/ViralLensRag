import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { limitsFor } from '../providers/embedding/rateLimit.js';
import { DEFAULT_MAX_BATCH_TOKENS } from '../providers/embedding/voyage.js';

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

/**
 * Optional provider endpoint override (`*_BASE_URL`). Unset in normal use: each client then uses
 * the provider's public endpoint. Set only to point a provider at a local stand-in, as the Docker
 * mock-provider override does, so tests never reach a real provider.
 */
const providerBaseUrl = z.url({ protocol: /^https?$/, error: 'must be an http(s) URL' }).optional();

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
export const DEFAULT_ANTHROPIC_MODEL = 'claude-opus-5-5';

/**
 * LLM providers for query rewriting, answer generation and support checking. Embeddings are
 * always Voyage AI and are not configured here.
 */
export const LLM_PROVIDERS = ['gemini', 'openai', 'anthropic'] as const;
export type LlmProviderName = (typeof LLM_PROVIDERS)[number];

/** The API-key variable each LLM provider needs. Only the selected providers' keys are required. */
export const LLM_API_KEY_VARS = {
  gemini: 'GEMINI_API_KEY',
  openai: 'OPENAI_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
} as const satisfies Record<LlmProviderName, string>;

/** The model variable of each LLM provider. */
export const LLM_MODEL_VARS = {
  gemini: 'GEMINI_MODEL',
  openai: 'OPENAI_MODEL',
  anthropic: 'ANTHROPIC_MODEL',
} as const satisfies Record<LlmProviderName, string>;

export function isLlmProviderName(value: unknown): value is LlmProviderName {
  return typeof value === 'string' && (LLM_PROVIDERS as readonly string[]).includes(value);
}

/**
 * LLM provider selection (shared by the API's chat settings and the full app schema).
 *
 * - LLM_PROVIDER picks the provider for every LLM operation; default `gemini`.
 * - LLM_FALLBACK_PROVIDER is optional and empty by default: no fallback. A fallback is used only
 *   when it is named here; a key alone never enables one, so a provider is never switched silently.
 * - Every provider key is optional in the schema; checkLlmKeys requires the selected ones.
 */
const llmFields = {
  LLM_PROVIDER: z.enum(LLM_PROVIDERS).default('gemini'),
  LLM_FALLBACK_PROVIDER: z.enum(LLM_PROVIDERS).optional(),
  GEMINI_API_KEY: z.string().min(1).optional(),
  GEMINI_MODEL: z.string().min(1).default(DEFAULT_GEMINI_MODEL),
  OPENAI_API_KEY: z.string().min(1).optional(),
  OPENAI_MODEL: z.string().min(1).default(DEFAULT_OPENAI_MODEL),
  ANTHROPIC_API_KEY: z.string().min(1).optional(),
  ANTHROPIC_MODEL: z.string().min(1).default(DEFAULT_ANTHROPIC_MODEL),
  GEMINI_BASE_URL: providerBaseUrl,
  OPENAI_BASE_URL: providerBaseUrl,
  ANTHROPIC_BASE_URL: providerBaseUrl,
};

/**
 * Requires the API key of the selected provider and of the fallback provider, if one is named,
 * and refuses a fallback that is the primary itself. Runs even when other variables are invalid
 * (`when` below), so one startup error lists every missing key. Reads its input defensively: a
 * variable that failed its own validation is reported by that validation, not here.
 */
function checkLlmKeys(env: Record<string, unknown>, ctx: z.RefinementCtx): void {
  const primary = env.LLM_PROVIDER ?? 'gemini';
  if (!isLlmProviderName(primary)) return;
  const requireKey = (provider: LlmProviderName, setting: string): void => {
    const name = LLM_API_KEY_VARS[provider];
    if (typeof env[name] !== 'string' || env[name] === '') {
      ctx.addIssue({
        code: 'custom',
        path: [name],
        message: `is required (${setting}=${provider})`,
      });
    }
  };
  requireKey(primary, 'LLM_PROVIDER');
  const fallback = env.LLM_FALLBACK_PROVIDER;
  if (!isLlmProviderName(fallback)) return;
  if (fallback === primary) {
    ctx.addIssue({
      code: 'custom',
      path: ['LLM_FALLBACK_PROVIDER'],
      message: 'must differ from LLM_PROVIDER (leave it empty for no fallback)',
    });
    return;
  }
  requireKey(fallback, 'LLM_FALLBACK_PROVIDER');
}

const alwaysCheck = { when: () => true };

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
export const appEnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    DATABASE_URL_RUNTIME: postgresUrl,
    VOYAGE_API_KEY: z.string().min(1),
    EMBEDDING_MODEL: z.string().min(1).default('voyage-4'),
    EMBEDDING_DIMENSIONS: z.coerce.number().int().pipe(z.literal(1024)).default(1024),
    ...llmFields,
    STORAGE_DIR: z.string().min(1).default('./storage'),
    MAX_FILE_BYTES: positiveInt.default(50 * 1024 * 1024),
    MAX_PAGES: positiveInt.default(500),
    MAX_DOCUMENTS_PER_USER: positiveInt.default(50),
    MAX_STORAGE_BYTES_PER_USER: positiveInt.default(500 * 1024 * 1024),
  })
  .superRefine(checkLlmKeys, alwaysCheck);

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
 * The embedding provider's per-minute limits for the key. The API (queries) and the worker
 * (documents) share them through a database-backed limiter, so both processes must be given the
 * same values. The defaults fit Voyage usage tier 0 (3 requests and 10,000 tokens per minute),
 * with tokens kept below the limit as headroom; raise them for a higher usage tier.
 */
const embeddingRateFields = {
  EMBEDDING_RPM: z.coerce.number().int().min(1).max(1_000_000).default(3),
  EMBEDDING_TPM: z.coerce.number().int().min(100).max(1_000_000_000).default(9000),
};

/**
 * A batch must fit document embedding's share of the token limit (limitsFor), or it could never
 * be sent within the limit.
 */
function checkBatchTokens(
  env: { EMBEDDING_RPM: number; EMBEDDING_TPM: number; EMBEDDING_BATCH_MAX_TOKENS: number },
  ctx: z.RefinementCtx,
): void {
  const { tpm } = limitsFor({ rpm: env.EMBEDDING_RPM, tpm: env.EMBEDDING_TPM }, 'document');
  if (env.EMBEDDING_BATCH_MAX_TOKENS > tpm) {
    ctx.addIssue({
      code: 'custom',
      path: ['EMBEDDING_BATCH_MAX_TOKENS'],
      message: `must be at most ${tpm} (EMBEDDING_TPM minus the share kept for queries)`,
    });
  }
}

/**
 * The settings the ingest job expiry is derived from (ingestExpireFromEnv in queues.ts). Read by
 * both the worker and the API, so whichever process creates or updates the ingest queue gives it
 * the same expiry, and a job enqueued before the worker has started still gets the right one.
 */
const ingestJobFields = {
  /** Estimated tokens per embedding request (the estimate over-counts). */
  EMBEDDING_BATCH_MAX_TOKENS: z.coerce
    .number()
    .int()
    .min(100)
    .max(120_000)
    .default(DEFAULT_MAX_BATCH_TOKENS),
  ...embeddingRateFields,
  MAX_PAGES: positiveInt.default(500),
  /** Wall-clock limit for parsing one PDF in its worker thread. */
  EXTRACT_TIMEOUT_SECONDS: z.coerce.number().int().min(5).max(600).default(180),
};

/**
 * Ingestion settings (M3, PLAN.md §4, §9–10). The embedding model is recorded on every chunk;
 * retrieval filters on it, so changing it makes existing documents unsearchable until reprocessed.
 */
const ingestionFields = {
  EMBEDDING_PROVIDER: z.enum(['voyage']).default('voyage'),
  VOYAGE_API_KEY: z.string().min(1),
  VOYAGE_BASE_URL: providerBaseUrl,
  EMBEDDING_MODEL: z.string().min(1).default('voyage-4'),
  /** Fixed by the chunks.embedding column type, vector(1024). */
  EMBEDDING_DIMENSIONS: z.coerce.number().int().pipe(z.literal(1024)).default(1024),
  EMBEDDING_BATCH_SIZE: z.coerce.number().int().min(1).max(1000).default(128),
  ...ingestJobFields,
  MAX_FILE_BYTES: positiveInt.default(50 * 1024 * 1024),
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
     * A queued/processing version untouched this long is re-sent to ingest. A working ingest job
     * refreshes its version every minute and after each embedding batch, and a rate-limit pause
     * resumes within 10 minutes, so only a lost job (worker crash) goes stale. A re-sent job is
     * never a second concurrent one: the ingest queue holds one queued and one active job per
     * version at most, and activation is idempotent.
     */
    RECONCILE_STALE_MINUTES: z.coerce.number().int().min(20).max(1440).default(30),
    /** A version still not processed this long after upload is failed (processing_failed). */
    RECONCILE_GIVE_UP_HOURS: z.coerce.number().int().min(1).max(720).default(24),
    /** Optional liveness file for a container health check (heartbeat.ts); unset natively. */
    WORKER_HEARTBEAT_FILE: z.string().min(1).optional(),
  })
  .superRefine(checkUploadTiming)
  .superRefine(checkBatchTokens);

/**
 * Question answering in the API process (M4, PLAN.md §12). Parsed separately from httpEnvSchema
 * so the server can report missing provider keys on their own. EMBEDDING_MODEL must match the
 * worker's: retrieval searches only chunks recorded with this model.
 *
 * `chatEnvFields` is the schema without the provider-key check, for scripts that check keys
 * themselves (the evaluation's dry run needs none).
 */
export const chatEnvFields = z.object({
  EMBEDDING_PROVIDER: z.enum(['voyage']).default('voyage'),
  VOYAGE_API_KEY: z.string().min(1),
  VOYAGE_BASE_URL: providerBaseUrl,
  EMBEDDING_MODEL: z.string().min(1).default('voyage-4'),
  EMBEDDING_DIMENSIONS: z.coerce.number().int().pipe(z.literal(1024)).default(1024),
  /**
   * Shared with the worker: the embedding rate limits (embeddingRateFields), and the settings the
   * ingest queue expiry is derived from, which the API applies too when it creates the queue.
   */
  ...ingestJobFields,
  /**
   * LLM_PROVIDER (default gemini) handles every LLM operation (rewrite, answer, support check);
   * LLM_FALLBACK_PROVIDER, only when set, is called after a retryable failure of the primary
   * (429 or quota, timeout, network, 5xx). See llmFields.
   */
  ...llmFields,
  /** Output limit of an answer, for any provider (gpt-4o-mini allows at most 16,384). */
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

export const chatEnvSchema = chatEnvFields
  .superRefine(checkLlmKeys, alwaysCheck)
  .superRefine(checkBatchTokens);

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
      // A custom check names why a missing variable is required (for example the selected provider).
      const message = missing && issue.code !== 'custom' ? 'is required' : issue.message;
      return `  - ${key}: ${message}`;
    });
    throw new EnvError(`Invalid environment configuration:\n${lines.join('\n')}`);
  }
  return result.data;
}
