import type { HttpEnv } from './env.js';

/** Upload limits (PLAN.md §9). */
export interface UploadConfig {
  maxFileBytes: number;
  maxDocumentsPerUser: number;
  /** Logical per-user quota over queued, processing and ready versions (D15). */
  maxStorageBytesPerUser: number;
  uploadRateLimitPerHour: number;
  /**
   * Upper bound on the time from a promoted file's mtime to the COMMIT of the transaction that
   * references it. Kept far below the orphan grace period (see env.ts).
   */
  transactionTimeoutMs: number;
}

/** Settings the Express app needs. Built from the environment, or directly in tests. */
export interface AppConfig {
  /** Secure cookies with the __Host- prefix. True in production. */
  secureCookies: boolean;
  /** Origins allowed to make state-changing requests. */
  appOrigins: readonly string[];
  /** Value for Express `trust proxy`. */
  trustProxy: boolean | number | string;
  sessionTtlHours: number;
  loginRateLimitPer15Min: number;
  signupRateLimitPerHour: number;
  uploads: UploadConfig;
}

export function parseTrustProxy(value: string): boolean | number | string {
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (/^\d+$/.test(value)) return Number(value);
  return value;
}

export function appConfigFromEnv(env: HttpEnv): AppConfig {
  return {
    secureCookies: env.NODE_ENV === 'production',
    appOrigins: env.APP_ORIGINS,
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    sessionTtlHours: env.SESSION_TTL_HOURS,
    loginRateLimitPer15Min: env.LOGIN_RATE_LIMIT_PER_15_MIN,
    signupRateLimitPerHour: env.SIGNUP_RATE_LIMIT_PER_HOUR,
    uploads: {
      maxFileBytes: env.MAX_FILE_BYTES,
      maxDocumentsPerUser: env.MAX_DOCUMENTS_PER_USER,
      maxStorageBytesPerUser: env.MAX_STORAGE_BYTES_PER_USER,
      uploadRateLimitPerHour: env.UPLOAD_RATE_LIMIT_PER_HOUR,
      transactionTimeoutMs: env.UPLOAD_TRANSACTION_TIMEOUT_SECONDS * 1000,
    },
  };
}
