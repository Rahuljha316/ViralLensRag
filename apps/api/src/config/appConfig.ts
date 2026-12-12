import type { ChatEnv, HttpEnv } from './env.js';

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

/** Question answering (PLAN.md §12). */
export interface ChatConfig {
  /** Candidates taken from each of vector and full-text search. */
  candidates: number;
  /** Chunks kept after fusion. */
  topK: number;
  /** Reciprocal rank fusion constant. */
  rrfK: number;
  /** Early exit floor on cosine similarity when full-text search found nothing. */
  minSimilarity: number;
  /** Estimated-token budget for passages sent to the model. */
  maxPassageTokens: number;
  maxQuestionChars: number;
  rateLimitPerHour: number;
}

export function chatConfigFromEnv(env: ChatEnv): ChatConfig {
  return {
    candidates: env.RETRIEVAL_CANDIDATES,
    topK: env.RETRIEVAL_TOP_K,
    rrfK: env.RETRIEVAL_RRF_K,
    minSimilarity: env.RETRIEVAL_MIN_SIMILARITY,
    maxPassageTokens: env.CONTEXT_MAX_PASSAGE_TOKENS,
    maxQuestionChars: env.MAX_QUESTION_CHARS,
    rateLimitPerHour: env.CHAT_RATE_LIMIT_PER_HOUR,
  };
}

export const DEFAULT_CHAT_CONFIG: ChatConfig = {
  candidates: 50,
  topK: 10,
  rrfK: 60,
  minSimilarity: 0.15,
  maxPassageTokens: 24_000,
  maxQuestionChars: 2000,
  rateLimitPerHour: 120,
};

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
  chat: ChatConfig;
}

export function parseTrustProxy(value: string): boolean | number | string {
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (/^\d+$/.test(value)) return Number(value);
  return value;
}

export function appConfigFromEnv(env: HttpEnv, chat: ChatConfig = DEFAULT_CHAT_CONFIG): AppConfig {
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
    chat,
  };
}
