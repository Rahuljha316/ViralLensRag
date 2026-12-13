import type { Queue } from 'pg-boss';
import { z } from 'zod';
import { limitsFor } from '../../providers/embedding/rateLimit.js';
import { DEFAULT_MAX_BATCH_TOKENS } from '../../providers/embedding/voyage.js';
import { STORAGE_KEY_PATTERN } from '../../storage/keys.js';

/**
 * Queues and their options (PLAN.md §7). Payloads carry ids and storage keys only, never document
 * content. Queue-level options are inherited by every job sent to the queue.
 */
export const QUEUE = {
  ingest: 'ingest',
  ingestDead: 'ingest-dead',
  deleteFile: 'delete-file',
  deleteFileDead: 'delete-file-dead',
  orphanSweep: 'orphan-sweep',
  reconcile: 'reconcile',
} as const;
export type QueueName = (typeof QUEUE)[keyof typeof QUEUE];

export interface QueueDefinition {
  name: QueueName;
  options: Omit<Queue, 'name'>;
}

/**
 * Estimated embedding tokens per PDF page, for sizing the ingest job. A dense text page is about
 * 500–600 tokens; a 500-page PDF is then about 300K tokens.
 */
export const ESTIMATED_TOKENS_PER_PAGE = 600;

export interface IngestTimingSettings {
  maxPages: number;
  extractTimeoutSeconds: number;
  /** The key's per-minute limits (EMBEDDING_RPM / EMBEDDING_TPM). */
  rpm: number;
  tpm: number;
  batchMaxTokens: number;
}

/** Lower and upper bounds of the ingest job expiry. */
const INGEST_EXPIRE_MIN_SECONDS = 15 * 60;
const INGEST_EXPIRE_MAX_SECONDS = 24 * 60 * 60;

/**
 * How long one ingest job may stay active (pg-boss `expireInSeconds`), derived from the limits.
 *
 * The largest allowed PDF (maxPages × ESTIMATED_TOKENS_PER_PAGE tokens) is embedded at document
 * embedding's share of the per-minute limits (limitsFor): its duration is the larger of the
 * token-bound and the request-bound time. Half as much again is added as margin (rate-limit
 * waits, estimates), plus the extraction time limit and five minutes for everything else.
 *
 * Defaults (500 pages, 3 RPM, 9K TPM, 6K tokens per batch): 300K tokens at 8K tokens/min is
 * 37.5 min, 50 requests at 2/min is 25 min, so 37.5 × 1.5 + 3 + 5 min ≈ 64 min.
 *
 * A job that expires anyway is retried by pg-boss (and embeds from the start again): slower,
 * never wrong, because activation is idempotent.
 */
export function ingestExpireInSeconds(s: IngestTimingSettings): number {
  const { rpm, tpm } = limitsFor({ rpm: s.rpm, tpm: s.tpm }, 'document');
  const tokens = s.maxPages * ESTIMATED_TOKENS_PER_PAGE;
  const requests = Math.ceil(tokens / s.batchMaxTokens);
  const embedMinutes = Math.max(tokens / tpm, requests / rpm);
  const seconds = Math.ceil(s.extractTimeoutSeconds + embedMinutes * 60 * 1.5 + 300);
  return Math.min(INGEST_EXPIRE_MAX_SECONDS, Math.max(INGEST_EXPIRE_MIN_SECONDS, seconds));
}

/** The ingest job expiry from the settings both the API and the worker read (ingestJobFields). */
export function ingestExpireFromEnv(env: {
  MAX_PAGES: number;
  EXTRACT_TIMEOUT_SECONDS: number;
  EMBEDDING_RPM: number;
  EMBEDDING_TPM: number;
  EMBEDDING_BATCH_MAX_TOKENS: number;
}): number {
  return ingestExpireInSeconds({
    maxPages: env.MAX_PAGES,
    extractTimeoutSeconds: env.EXTRACT_TIMEOUT_SECONDS,
    rpm: env.EMBEDDING_RPM,
    tpm: env.EMBEDDING_TPM,
    batchMaxTokens: env.EMBEDDING_BATCH_MAX_TOKENS,
  });
}

/** The ingest expiry for the default settings (the queue definition; tests and scripts). */
export const DEFAULT_INGEST_EXPIRE_SECONDS = ingestExpireInSeconds({
  maxPages: 500,
  extractTimeoutSeconds: 180,
  rpm: 3,
  tpm: 9000,
  batchMaxTokens: DEFAULT_MAX_BATCH_TOKENS,
});

/**
 * In creation order: a dead-letter queue must exist before the queue that names it.
 * No queue is partitioned: `partition: true` makes pg-boss create a table at runtime, which
 * app_runtime cannot do.
 */
export const QUEUE_DEFINITIONS: readonly QueueDefinition[] = [
  { name: QUEUE.ingestDead, options: { policy: 'standard', retryLimit: 3, retryBackoff: true } },
  {
    name: QUEUE.ingest,
    options: {
      // stately + singletonKey = versionId: at most one queued and one active job per version.
      policy: 'stately',
      retryLimit: 3,
      retryDelay: 30,
      retryBackoff: true,
      // Long enough for the largest PDF at the configured rate limits (ingestExpireInSeconds).
      expireInSeconds: DEFAULT_INGEST_EXPIRE_SECONDS,
      heartbeatSeconds: 30,
      deadLetter: QUEUE.ingestDead,
    },
  },
  { name: QUEUE.deleteFileDead, options: { policy: 'standard', retryLimit: 0 } },
  {
    name: QUEUE.deleteFile,
    options: {
      policy: 'standard',
      retryLimit: 10,
      retryDelay: 5,
      retryBackoff: true,
      retryDelayMax: 3600,
      deadLetter: QUEUE.deleteFileDead,
    },
  },
  {
    name: QUEUE.orphanSweep,
    // exclusive: at most one sweep queued or running at a time.
    options: { policy: 'exclusive', retryLimit: 1, expireInSeconds: 1800 },
  },
  {
    name: QUEUE.reconcile,
    // exclusive: at most one reconciliation queued or running at a time (M6).
    options: { policy: 'exclusive', retryLimit: 1, expireInSeconds: 600 },
  },
];

/** Hourly, on the hour (PLAN.md §8). */
export const ORPHAN_SWEEP_CRON = '0 * * * *';
/** Every 10 minutes (PLAN.md §7). */
export const RECONCILE_CRON = '*/10 * * * *';

export const ingestPayloadSchema = z.strictObject({ userId: z.uuid(), versionId: z.uuid() });
export const deleteFilePayloadSchema = z.strictObject({
  storageKey: z.string().regex(STORAGE_KEY_PATTERN),
});

export type IngestPayload = z.infer<typeof ingestPayloadSchema>;
export type DeleteFilePayload = z.infer<typeof deleteFilePayloadSchema>;
