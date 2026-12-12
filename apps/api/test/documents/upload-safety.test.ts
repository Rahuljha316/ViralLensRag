// M2 review fixes: ambiguous commit, hard body limit for chunked uploads, sweeper/transaction race.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import type { UploadResponse } from '@app/shared';
import type { Express } from 'express';
import type { PoolClient } from 'pg';
import type { PgBoss } from 'pg-boss';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppConfig } from '../../src/config/appConfig.js';
import { withUser, type UserTx } from '../../src/db/withUser.js';
import { createLogger } from '../../src/logger.js';
import { lockUserUploads } from '../../src/modules/documents/repository.js';
import { JobSender } from '../../src/modules/jobs/boss.js';
import { runOrphanSweep } from '../../src/modules/jobs/handlers.js';
import type { IngestPayload } from '../../src/modules/jobs/queues.js';
import type { LocalDiskStorage } from '../../src/storage/LocalDiskStorage.js';
import { runtimePool } from '../helpers/db.js';
import {
  jobsWhere,
  listObjectKeys,
  listStaging,
  makeDocumentsApp,
  pdfBytes,
  removeStorage,
  startBoss,
  tempStorage,
} from '../helpers/documents.js';
import { APP_ORIGIN, signup, testConfig, type TestUser } from '../helpers/http.js';

const pool = runtimePool(6);
const logger = createLogger('silent');
let storage: LocalDiskStorage;
let boss: PgBoss;
let jobs: JobSender;
let app: Express;

beforeAll(async () => {
  storage = await tempStorage();
  ({ boss } = await startBoss('api'));
  jobs = new JobSender(boss);
  app = makeDocumentsApp(pool, storage, jobs);
});
afterAll(async () => {
  await boss.stop({ graceful: false });
  await pool.end();
  await removeStorage(storage);
});

function uploadsWith(overrides: Partial<AppConfig['uploads']>): Partial<AppConfig> {
  return { uploads: { ...testConfig().uploads, ...overrides } };
}

const upload = (a: Express, user: TestUser, file = pdfBytes()) =>
  request(a)
    .post('/api/documents')
    .set('Origin', APP_ORIGIN)
    .set('Cookie', user.cookie)
    .attach('file', file, { filename: 'a.pdf', contentType: 'application/pdf' });

async function rows(userId: string): Promise<{ d: number; v: number; keys: string[] }> {
  return withUser(pool, userId, async ({ client }) => {
    const { rows: r } = await client.query<{ d: number; v: number; keys: string[] | null }>(
      `SELECT (SELECT count(*)::int FROM documents) AS d,
              (SELECT count(*)::int FROM document_versions) AS v,
              (SELECT array_agg(storage_key) FROM document_versions) AS keys`,
    );
    const row = r[0];
    return { d: row?.d ?? -1, v: row?.v ?? -1, keys: row?.keys ?? [] };
  });
}

/**
 * Makes the next COMMIT on this transaction's connection report a connection error, either after
 * the server really committed ('committed') or without sending it at all ('not-sent', so the
 * transaction is rolled back). Either way the application cannot tell which happened.
 */
function breakNextCommit(client: PoolClient, mode: 'committed' | 'not-sent'): void {
  const original = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
  const patched = async (...args: unknown[]): Promise<unknown> => {
    if (args[0] === 'COMMIT') {
      (client as unknown as { query: unknown }).query = original; // one shot
      if (mode === 'committed') await original('COMMIT');
      throw new Error('Connection terminated unexpectedly');
    }
    return original(...args);
  };
  (client as unknown as { query: unknown }).query = patched;
}

describe('1. ambiguous commit outcome', () => {
  class AmbiguousCommit extends JobSender {
    constructor(private readonly mode: 'committed' | 'not-sent') {
      super(boss);
    }
    override async sendIngest(tx: UserTx, payload: IngestPayload): Promise<string | null> {
      const id = await super.sendIngest(tx, payload);
      breakNextCommit(tx.client, this.mode);
      return id;
    }
  }

  it('commit succeeded but the app saw a connection error: the referenced file is NOT deleted', async () => {
    const a = makeDocumentsApp(pool, storage, new AmbiguousCommit('committed'));
    const user = await signup(a);
    const res = await upload(a, user);
    expect(res.status).toBe(500);

    // The transaction did commit: the version, its job and its file must all exist.
    const state = await rows(user.id);
    expect(state).toMatchObject({ d: 1, v: 1 });
    const key = state.keys[0] ?? '';
    expect(await storage.exists(key)).toBe(true);
    expect(await listStaging(storage)).toEqual([]);

    // And the sweeper keeps it, because it is referenced.
    await runOrphanSweep({ storage, pool, logger, graceMs: 0 });
    expect(await storage.exists(key)).toBe(true);
  });

  it('commit never reached the server: the file is kept for the sweeper, which removes it once unreferenced', async () => {
    const a = makeDocumentsApp(pool, storage, new AmbiguousCommit('not-sent'));
    const user = await signup(a);
    const before = new Set(await listObjectKeys(storage));
    const res = await upload(a, user);
    expect(res.status).toBe(500);

    expect(await rows(user.id)).toMatchObject({ d: 0, v: 0 });
    const left = (await listObjectKeys(storage)).filter((k) => !before.has(k));
    expect(left).toHaveLength(1); // not deleted by the request: the outcome was unknown
    expect(await listStaging(storage)).toEqual([]);

    await runOrphanSweep({ storage, pool, logger, graceMs: 0 });
    expect(await storage.exists(left[0] ?? '')).toBe(false);
  });

  it('a failure before COMMIT is still a definite rollback: the file is deleted at once', async () => {
    class FailsBeforeCommit extends JobSender {
      override async sendIngest(tx: UserTx, payload: IngestPayload): Promise<string | null> {
        await super.sendIngest(tx, payload);
        throw new Error('fails before commit');
      }
    }
    const a = makeDocumentsApp(pool, storage, new FailsBeforeCommit(boss));
    const user = await signup(a);
    const before = await listObjectKeys(storage);
    expect((await upload(a, user)).status).toBe(500);
    expect(await listObjectKeys(storage)).toEqual(before);
  });
});

/** Raw server for streaming cases. */
async function withServer<T>(a: Express, fn: (port: number) => Promise<T>): Promise<T> {
  const server = http.createServer(a);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    return await fn((server.address() as AddressInfo).port);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => {
      server.close(() => {
        r();
      });
    });
  }
}

interface StreamResult {
  status: number | undefined;
  bytesWritten: number;
  stoppedEarly: boolean;
}

/**
 * Streams a chunked (no Content-Length) request: `head`, then up to `totalBytes` of `filler` in
 * 64 KiB chunks, honouring backpressure. Stops when the server responds or closes the connection.
 */
function streamChunked(
  port: number,
  user: TestUser,
  head: string,
  totalBytes: number,
): Promise<StreamResult> {
  const boundary = 'chunkedboundary';
  return new Promise((resolve) => {
    let status: number | undefined;
    let written = 0;
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      resolve({ status, bytesWritten: written, stoppedEarly: written < totalBytes });
    };
    const req = http.request({
      port,
      host: '127.0.0.1',
      method: 'POST',
      path: '/api/documents',
      headers: {
        Origin: APP_ORIGIN,
        Cookie: user.cookie,
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Transfer-Encoding': 'chunked',
      },
    });
    req.on('response', (res) => {
      status = res.statusCode;
      res.resume();
      res.on('end', () => {
        req.destroy();
        finish();
      });
    });
    req.on('error', finish);
    req.on('close', finish);
    req.write(head.replace(/BOUNDARY/g, boundary));
    const chunk = Buffer.alloc(64 * 1024, 'x');
    const pump = (): void => {
      while (!done && !req.destroyed && written < totalBytes) {
        written += chunk.length;
        if (!req.write(chunk)) {
          req.once('drain', pump);
          return;
        }
      }
      if (!done && !req.destroyed && written >= totalBytes) req.end();
    };
    pump();
  });
}

/**
 * The client sees the connection drop a moment before the server's cleanup has unlinked the
 * staging file; wait up to 2 s. A handler that never reaches its cleanup still fails this.
 */
async function expectStagingEmptied(): Promise<void> {
  for (let i = 0; i < 40 && (await listStaging(storage)).length > 0; i++) await sleep(50);
  expect(await listStaging(storage)).toEqual([]);
}

const FILE_HEAD =
  '--BOUNDARY\r\nContent-Disposition: form-data; name="file"; filename="big.pdf"\r\n' +
  'Content-Type: application/pdf\r\n\r\n%PDF-1.7\n';

describe('2. hard limit on the whole request body, without Content-Length', () => {
  const PLANNED = 64 * 1024 * 1024; // far beyond the 1 MiB + 64 KiB limit

  it('an oversized chunked file upload is cut off: 413 (or reset), reading stops, nothing stored', async () => {
    const user = await signup(app);
    const before = await listObjectKeys(storage);
    const result = await withServer(app, (port) => streamChunked(port, user, FILE_HEAD, PLANNED));

    expect(result.stoppedEarly).toBe(true);
    // Socket buffers absorb some data after the server stops reading; nowhere near the planned 64 MiB.
    expect(result.bytesWritten).toBeLessThan(24 * 1024 * 1024);
    if (result.status !== undefined) expect(result.status).toBe(413);
    await expectStagingEmptied();
    expect(await listObjectKeys(storage)).toEqual(before);
    expect(await rows(user.id)).toMatchObject({ d: 0, v: 0 });
  });

  it('an endless chunked body that is not a file (a huge field) is also cut off', async () => {
    const user = await signup(app);
    const head = '--BOUNDARY\r\nContent-Disposition: form-data; name="title"\r\n\r\n';
    const result = await withServer(app, (port) => streamChunked(port, user, head, PLANNED));
    expect(result.stoppedEarly).toBe(true);
    expect(result.bytesWritten).toBeLessThan(24 * 1024 * 1024);
    await expectStagingEmptied();
    expect(await rows(user.id)).toMatchObject({ d: 0, v: 0 });
  });

  it('a chunked upload within the limit still succeeds', async () => {
    const user = await signup(app);
    const status = await withServer(
      app,
      (port) =>
        new Promise<number>((resolve, reject) => {
          const req = http.request({
            port,
            host: '127.0.0.1',
            method: 'POST',
            path: '/api/documents',
            headers: {
              Origin: APP_ORIGIN,
              Cookie: user.cookie,
              'Content-Type': 'multipart/form-data; boundary=ok',
              'Transfer-Encoding': 'chunked',
            },
          });
          req.on('response', (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          });
          req.on('error', reject);
          req.write(FILE_HEAD.replace(/BOUNDARY/g, 'ok'));
          req.write(Buffer.alloc(500 * 1024, 'y'));
          req.end('\r\n--ok--\r\n');
        }),
    );
    expect(status).toBe(201);
    expect(await rows(user.id)).toMatchObject({ d: 1, v: 1 });
    await expectStagingEmptied();
  });
});

describe('3. upload transaction deadline vs the orphan sweeper', () => {
  /** Holds the upload transaction open after enqueueing, optionally running a sweep meanwhile. */
  class SlowTransaction extends JobSender {
    sweptDuringTransaction = false;
    constructor(
      private readonly holdMs: number,
      private readonly sweepGraceMs?: number,
    ) {
      super(boss);
    }
    override async sendIngest(tx: UserTx, payload: IngestPayload): Promise<string | null> {
      const id = await super.sendIngest(tx, payload);
      await sleep(this.holdMs);
      if (this.sweepGraceMs !== undefined) {
        // The worker sweeps while this transaction is still open (separate connection).
        await runOrphanSweep({ storage, pool, logger, graceMs: this.sweepGraceMs });
        this.sweptDuringTransaction = true;
      }
      return id;
    }
  }

  it('a transaction that outlives the sweeper grace period cannot commit a reference to a swept file', async () => {
    // Deadline 200 ms, grace 1.5 s: the transaction is held past the grace period, the sweeper
    // (seeing an old, unreferenced file) deletes it, and the upload must then roll back.
    const sender = new SlowTransaction(1600, 1500);
    const a = makeDocumentsApp(pool, storage, sender, uploadsWith({ transactionTimeoutMs: 200 }));
    const user = await signup(a);
    const res = await upload(a, user);

    expect(sender.sweptDuringTransaction).toBe(true);
    expect(res.status).toBe(503);
    expect((res.body as { error: { code: string } }).error.code).toBe('upload_timeout');
    // Invariant: never a committed version whose file is gone.
    const state = await rows(user.id);
    expect(state).toMatchObject({ d: 0, v: 0 });
    expect(await listStaging(storage)).toEqual([]);
  });

  it('within the deadline, a sweep during the transaction leaves the in-flight file alone and the upload commits', async () => {
    // Deadline 1 s, grace 10 s (the enforced 10x ratio): the in-flight file is younger than the
    // grace period for as long as its transaction may run.
    const sender = new SlowTransaction(300, 10_000);
    const a = makeDocumentsApp(pool, storage, sender, uploadsWith({ transactionTimeoutMs: 1000 }));
    const user = await signup(a);
    const res = await upload(a, user);

    expect(sender.sweptDuringTransaction).toBe(true);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const state = await rows(user.id);
    expect(await storage.exists(state.keys[0] ?? '')).toBe(true);
    const versionId = (res.body as UploadResponse).version.id;
    expect(await jobsWhere(pool, 'versionId', versionId)).toHaveLength(1);
  });

  it('a lock wait is cut off at the deadline by lock_timeout: 503, rolled back, file deleted', async () => {
    const a = makeDocumentsApp(pool, storage, jobs, uploadsWith({ transactionTimeoutMs: 800 }));
    const user = await signup(a);
    const before = await listObjectKeys(storage);

    // Another transaction of the same user holds the per-user upload lock throughout.
    let release!: () => void;
    const released = new Promise<void>((r) => {
      release = r;
    });
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => {
      locked = r;
    });
    const holder = withUser(pool, user.id, async (tx) => {
      await lockUserUploads(tx);
      locked();
      await released;
    });
    await isLocked;

    const started = Date.now();
    const res = await upload(a, user);
    release();
    await holder;

    expect(res.status).toBe(503);
    expect((res.body as { error: { code: string } }).error.code).toBe('upload_timeout');
    expect(Date.now() - started).toBeLessThan(5000);
    expect(await rows(user.id)).toMatchObject({ d: 0, v: 0 });
    expect(await listObjectKeys(storage)).toEqual(before);
    expect(await listStaging(storage)).toEqual([]);
  });
});
