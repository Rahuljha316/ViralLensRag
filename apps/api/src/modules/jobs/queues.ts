import type { Queue } from 'pg-boss';
import { z } from 'zod';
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
      expireInSeconds: 900,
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
