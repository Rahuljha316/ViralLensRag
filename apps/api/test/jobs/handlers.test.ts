// M2: delete-file and orphan-sweep handlers (PLAN.md §8).
import { randomUUID } from 'node:crypto';
import { utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withUser } from '../../src/db/withUser.js';
import { createLogger } from '../../src/logger.js';
import { JobSender } from '../../src/modules/jobs/boss.js';
import { handleDeleteFile, runOrphanSweep } from '../../src/modules/jobs/handlers.js';
import { QUEUE } from '../../src/modules/jobs/queues.js';
import { registerWorkers } from '../../src/modules/jobs/worker.js';
import { newStorageKey } from '../../src/storage/keys.js';
import type { LocalDiskStorage } from '../../src/storage/LocalDiskStorage.js';
import { createUser, runtimePool, seedGraph } from '../helpers/db.js';
import {
  jobsWhere,
  listStaging,
  removeStorage,
  startBoss,
  tempStorage,
} from '../helpers/documents.js';
import { FakeEmbedder } from '../helpers/ingestion.js';

const pool = runtimePool(4);
const logger = createLogger('silent');
const HOUR = 3600 * 1000;
let storage: LocalDiskStorage;

beforeAll(async () => {
  storage = await tempStorage();
});
afterAll(async () => {
  await removeStorage(storage);
  await pool.end();
});

async function putObject(key = newStorageKey(), ageMs = 0): Promise<string> {
  const s = storage.newStagingFile();
  await writeFile(s.path, '%PDF-1.7');
  await storage.promote(s.path, key);
  if (ageMs) {
    const t = new Date(Date.now() - ageMs);
    await utimes(storage.pathFor(key), t, t);
  }
  return key;
}

async function putStaging(ageMs: number): Promise<string> {
  const s = storage.newStagingFile();
  await writeFile(s.path, 'partial');
  const t = new Date(Date.now() - ageMs);
  await utimes(s.path, t, t);
  return s.path;
}

describe('delete-file handler', () => {
  it('deletes the object for the key', async () => {
    const key = await putObject();
    await handleDeleteFile({ storage, logger }, { storageKey: key });
    expect(await storage.exists(key)).toBe(false);
  });

  it('a missing file counts as success (idempotent, duplicate jobs harmless)', async () => {
    const key = await putObject();
    await handleDeleteFile({ storage, logger }, { storageKey: key });
    await expect(
      handleDeleteFile({ storage, logger }, { storageKey: key }),
    ).resolves.toBeUndefined();
  });

  it.each([
    { storageKey: 'objects/../../etc/passwd' },
    { storageKey: '/etc/objects/x.pdf' },
    { storageKey: 42 },
    { key: newStorageKey() },
    { storageKey: newStorageKey(), userId: randomUUID() },
    null,
    'objects/x.pdf',
  ])('drops a malformed payload without deleting anything: %j', async (payload) => {
    const key = await putObject();
    await expect(handleDeleteFile({ storage, logger }, payload)).resolves.toBeUndefined();
    expect(await storage.exists(key)).toBe(true);
  });
});

describe('orphan sweep', () => {
  it('removes staging files older than the grace period and keeps young ones', async () => {
    const old = await putStaging(2 * HOUR);
    const young = await putStaging(5 * 60 * 1000);
    await runOrphanSweep({ storage, pool, logger, graceMs: HOUR });
    const left = await listStaging(storage);
    expect(left).not.toContain(old.split(/[\\/]/).pop());
    expect(left).toContain(young.split(/[\\/]/).pop());
    await storage.removeStaged(young);
  });

  it('deletes old unreferenced objects; keeps referenced ones and anything inside the grace period', async () => {
    const userId = await createUser(pool);
    const graph = await seedGraph(pool, userId, { withCitation: false });
    const referenced = await putObject(graph.storageKey, 3 * HOUR);
    const orphan = await putObject(newStorageKey(), 3 * HOUR);
    const young = await putObject(newStorageKey(), 10 * 60 * 1000);

    // Runs with no user context at all: only maint_referenced_storage_keys is consulted.
    const result = await runOrphanSweep({ storage, pool, logger, graceMs: HOUR, batchSize: 2 });

    expect(await storage.exists(referenced)).toBe(true);
    expect(await storage.exists(orphan)).toBe(false);
    expect(await storage.exists(young)).toBe(true);
    expect(result.objectsRemoved).toBeGreaterThanOrEqual(1);
  });

  it("a key referenced by another user's version is still kept (references are global)", async () => {
    const owner = await createUser(pool);
    const graph = await seedGraph(pool, owner, { withCitation: false });
    const key = await putObject(graph.storageKey, 3 * HOUR);
    await runOrphanSweep({ storage, pool, logger, graceMs: HOUR });
    expect(await storage.exists(key)).toBe(true);
  });

  it('deletes a file once its version releases the key', async () => {
    const userId = await createUser(pool);
    const graph = await seedGraph(pool, userId, { withCitation: false });
    const key = await putObject(graph.storageKey, 3 * HOUR);
    await withUser(pool, userId, async ({ client }) => {
      await client.query('UPDATE documents SET current_version_id = NULL WHERE id = $1', [
        graph.documentId,
      ]);
      await client.query(
        "UPDATE document_versions SET status = 'failed', storage_key = NULL WHERE id = $1",
        [graph.versionId],
      );
    });
    await runOrphanSweep({ storage, pool, logger, graceMs: HOUR });
    expect(await storage.exists(key)).toBe(false);
  });

  it('leaves files that are not storage objects alone', async () => {
    const foreign = join(storage.objectsDir, 'README.txt');
    await writeFile(foreign, 'x');
    const t = new Date(Date.now() - 5 * HOUR);
    await utimes(foreign, t, t);
    await runOrphanSweep({ storage, pool, logger, graceMs: HOUR });
    const { stat } = await import('node:fs/promises');
    await expect(stat(foreign)).resolves.toBeTruthy();
  });
});

describe('through pg-boss (worker registration)', () => {
  let boss: PgBoss;
  let errors: unknown[];
  beforeAll(async () => {
    ({ boss, errors } = await startBoss('worker'));
    await registerWorkers({
      boss,
      pool,
      storage,
      logger,
      orphanGraceMs: HOUR,
      embedder: new FakeEmbedder(),
      ingestLimits: {
        maxPages: 500,
        maxFileBytes: 1 << 20,
        extractTimeoutMs: 30_000,
        extractMaxHeapMb: 256,
      },
      reconcile: { staleAfterMs: 30 * 60_000, giveUpAfterMs: 24 * 3600_000 },
    });
  });
  afterAll(() => boss.stop({ graceful: false }));

  it('a committed delete-file job removes the file', async () => {
    const userId = await createUser(pool);
    const key = await putObject();
    await withUser(pool, userId, (tx) =>
      new JobSender(boss).sendDeleteFile(tx, { storageKey: key }),
    );
    await boss.drain(QUEUE.deleteFile, { timeoutSeconds: 20 });
    expect(await storage.exists(key)).toBe(false);
    const [job] = await jobsWhere(pool, 'storageKey', key);
    expect(job?.state).toBe('completed');
  });

  it('a duplicate delete-file job for an already deleted file completes', async () => {
    const userId = await createUser(pool);
    const key = newStorageKey();
    const sender = new JobSender(boss);
    await withUser(pool, userId, async (tx) => {
      await sender.sendDeleteFile(tx, { storageKey: key });
      await sender.sendDeleteFile(tx, { storageKey: key });
    });
    await boss.drain(QUEUE.deleteFile, { timeoutSeconds: 20 });
    const states = (await jobsWhere(pool, 'storageKey', key)).map((j) => j.state);
    expect(states).toEqual(['completed', 'completed']);
  });

  it('an orphan-sweep job runs the sweep', async () => {
    const orphan = await putObject(newStorageKey(), 3 * HOUR);
    await boss.send(QUEUE.orphanSweep, {});
    await boss.drain(QUEUE.orphanSweep, { timeoutSeconds: 20 });
    expect(await storage.exists(orphan)).toBe(false);
  });

  it('emitted no pg-boss errors', () => {
    expect(errors).toEqual([]);
  });
});

describe('persisted job failures (delete-file)', () => {
  const MARK = 'SENTINEL-DELETE-FILE-PATH-71ab';
  let boss: PgBoss;
  beforeAll(async () => {
    ({ boss } = await startBoss('worker'));
    // A storage whose delete fails the way fs does: message and `path` quote the location.
    const failing = Object.create(storage) as LocalDiskStorage;
    failing.delete = () =>
      Promise.reject(
        Object.assign(new Error(`EACCES: permission denied, unlink '${MARK}'`), {
          code: 'EACCES',
          errno: -13,
          syscall: 'unlink',
          path: MARK,
        }),
      );
    await registerWorkers({
      boss,
      pool,
      storage: failing,
      logger,
      orphanGraceMs: HOUR,
      embedder: new FakeEmbedder(),
      ingestLimits: {
        maxPages: 500,
        maxFileBytes: 1 << 20,
        extractTimeoutMs: 30_000,
        extractMaxHeapMb: 256,
      },
      reconcile: { staleAfterMs: 30 * 60_000, giveUpAfterMs: 24 * 3600_000 },
    });
  });
  afterAll(() => boss.stop({ graceful: false }));

  it('stores errno metadata, not the message or path; still dead-letters', async () => {
    const key = newStorageKey();
    await boss.send(QUEUE.deleteFile, { storageKey: key }, { retryLimit: 0 });
    await boss.drain(QUEUE.deleteFile, { timeoutSeconds: 20 });
    await boss.drain(QUEUE.deleteFileDead, { timeoutSeconds: 20 });
    const { rows } = await pool.query<{
      name: string;
      state: string;
      output: unknown;
      source_output: unknown;
    }>(
      `SELECT name, state, output, source_output FROM pgboss.job
        WHERE data ->> 'storageKey' = $1 ORDER BY created_on`,
      [key],
    );
    expect(rows.map((r) => [r.name, r.state])).toEqual([
      [QUEUE.deleteFile, 'failed'],
      [QUEUE.deleteFileDead, 'completed'],
    ]);
    expect(JSON.stringify(rows)).not.toContain(MARK);
    expect(rows[0]?.output).toMatchObject({
      name: 'JobFailure',
      message: 'Error (system)',
      code: 'EACCES',
      error: { category: 'system', code: 'EACCES', syscall: 'unlink' },
    });
  });
});
