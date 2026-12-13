import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Express } from 'express';
import type pg from 'pg';
import { PgBoss } from 'pg-boss';
import { createApp } from '../../src/app.js';
import type { AppConfig } from '../../src/config/appConfig.js';
import {
  JobSender,
  bossOptions,
  ensureQueues,
  type BossRole,
} from '../../src/modules/jobs/boss.js';
import { DEFAULT_INGEST_EXPIRE_SECONDS } from '../../src/modules/jobs/queues.js';
import { LocalDiskStorage } from '../../src/storage/LocalDiskStorage.js';
import { testEnv } from './db.js';
import { testConfig } from './http.js';

/** A fresh storage root in the OS temp directory. */
export async function tempStorage(): Promise<LocalDiskStorage> {
  const root = await mkdtemp(join(tmpdir(), 'rag-storage-'));
  const storage = new LocalDiskStorage(root);
  await storage.init();
  return storage;
}

export async function removeStorage(storage: LocalDiskStorage): Promise<void> {
  await rm(storage.root, { recursive: true, force: true });
}

/** pg-boss as app_runtime with the production options for `role` (see bossOptions). */
export async function startBoss(
  role: BossRole = 'api',
): Promise<{ boss: PgBoss; errors: unknown[] }> {
  const boss = new PgBoss({ ...bossOptions(testEnv.TEST_DATABASE_URL_RUNTIME, role), max: 2 });
  const errors: unknown[] = [];
  boss.on('error', (e: unknown) => errors.push(e));
  await boss.start();
  await ensureQueues(boss, { ingestExpireInSeconds: DEFAULT_INGEST_EXPIRE_SECONDS });
  return { boss, errors };
}

export function makeDocumentsApp(
  pool: pg.Pool,
  storage: LocalDiskStorage,
  jobs: JobSender,
  overrides: Partial<AppConfig> = {},
): Express {
  return createApp({ pool, config: testConfig(overrides), storage, jobs }).app;
}

/** A small byte string that passes the PDF magic-number check. */
export function pdfBytes(size = 200, fill = 'x'): Buffer {
  const header = Buffer.from('%PDF-1.7\n', 'latin1');
  if (size <= header.length) return header.subarray(0, size);
  return Buffer.concat([header, Buffer.alloc(size - header.length, fill)]);
}

export async function listStaging(storage: LocalDiskStorage): Promise<string[]> {
  return readdir(storage.stagingDir);
}

/** All object keys currently on disk. */
export async function listObjectKeys(storage: LocalDiskStorage): Promise<string[]> {
  const keys: string[] = [];
  for await (const o of storage.listObjects(Number.POSITIVE_INFINITY)) keys.push(o.key);
  return keys.sort();
}

export interface JobRow {
  id: string;
  name: string;
  data: Record<string, unknown>;
  singleton_key: string | null;
  state: string;
  dead_letter: string | null;
  retry_limit: number;
}

/** Jobs whose payload has `field` = `value`, read as app_runtime. */
export async function jobsWhere(pool: pg.Pool, field: string, value: string): Promise<JobRow[]> {
  const { rows } = await pool.query<JobRow>(
    `SELECT id, name, data, singleton_key, state, dead_letter, retry_limit
       FROM pgboss.job WHERE data ->> $1 = $2 ORDER BY created_on`,
    [field, value],
  );
  return rows;
}
