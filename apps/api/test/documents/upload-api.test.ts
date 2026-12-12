// M2: upload, quotas, replacement uploads and document listing through the HTTP API.
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { DocumentListResponse, UploadResponse } from '@app/shared';
import type { Express } from 'express';
import type { PgBoss } from 'pg-boss';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withUser } from '../../src/db/withUser.js';
import { sanitizeFilename, titleFromFilename } from '../../src/modules/documents/routes.js';
import { JobSender } from '../../src/modules/jobs/boss.js';
import { QUEUE } from '../../src/modules/jobs/queues.js';
import type { UserTx } from '../../src/db/withUser.js';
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
import { APP_ORIGIN, signup, type TestUser } from '../helpers/http.js';

const pool = runtimePool(6);
let storage: LocalDiskStorage;
let boss: PgBoss;
let bossErrors: unknown[];
let jobs: JobSender;
let app: Express;

const MAX_FILE = 1024 * 1024; // testConfig default

beforeAll(async () => {
  storage = await tempStorage();
  ({ boss, errors: bossErrors } = await startBoss('api'));
  jobs = new JobSender(boss);
  app = makeDocumentsApp(pool, storage, jobs);
});
afterAll(async () => {
  await boss.stop({ graceful: false });
  await pool.end();
  await removeStorage(storage);
});

function upload(
  user: TestUser | undefined,
  file: Buffer | undefined,
  opts: { app?: Express; filename?: string; title?: string; documentId?: string } = {},
) {
  const path = opts.documentId ? `/api/documents/${opts.documentId}/versions` : '/api/documents';
  let req = request(opts.app ?? app)
    .post(path)
    .set('Origin', APP_ORIGIN);
  if (user) req = req.set('Cookie', user.cookie);
  if (opts.title !== undefined) req = req.field('title', opts.title);
  if (file)
    req = req.attach('file', file, {
      filename: opts.filename ?? 'report.pdf',
      contentType: 'application/pdf',
    });
  return req;
}

const list = (user: TestUser, a: Express = app) =>
  request(a).get('/api/documents').set('Cookie', user.cookie);

async function versionRow(userId: string, versionId: string) {
  return withUser(pool, userId, async ({ client }) => {
    const { rows } = await client.query<{
      status: string;
      storage_key: string | null;
      size_bytes: string;
      version_no: number;
      filename: string;
    }>(
      'SELECT status, storage_key, size_bytes, version_no, filename FROM document_versions WHERE id = $1',
      [versionId],
    );
    return rows[0];
  });
}

async function countRows(userId: string) {
  return withUser(pool, userId, async ({ client }) => {
    const { rows } = await client.query<{ d: number; v: number }>(
      'SELECT (SELECT count(*)::int FROM documents) AS d, (SELECT count(*)::int FROM document_versions) AS v',
    );
    return rows[0] ?? { d: -1, v: -1 };
  });
}

async function expectNoStaging(): Promise<void> {
  expect(await listStaging(storage)).toEqual([]);
}

describe('POST /api/documents (new document)', () => {
  it('stores the PDF under a fresh key, creates a queued version and enqueues ingest in the same transaction', async () => {
    const user = await signup(app);
    const file = pdfBytes(5000);
    const res = await upload(user, file, { filename: 'Q3 report.pdf' });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const body = res.body as UploadResponse;
    expect(body.document).toMatchObject({ title: 'Q3 report', currentVersion: null });
    expect(body.version).toMatchObject({
      versionNo: 1,
      filename: 'Q3 report.pdf',
      sizeBytes: 5000,
      status: 'queued',
      pageCount: null,
      errorCode: null,
      skippedPages: [],
    });
    expect(body.document.latestVersion?.id).toBe(body.version.id);
    // Never exposed: storage keys and owner ids.
    expect(JSON.stringify(body)).not.toMatch(/objects\/|storage_?key|user_?id/i);

    const row = await versionRow(user.id, body.version.id);
    expect(row?.storage_key).toMatch(/^objects\/[0-9a-f-]{36}\.pdf$/);
    expect(row?.storage_key).not.toContain('report');
    expect(await storage.exists(row?.storage_key ?? '')).toBe(true);
    const { readFile } = await import('node:fs/promises');
    expect((await readFile(storage.pathFor(row?.storage_key ?? ''))).equals(file)).toBe(true);

    const ingest = await jobsWhere(pool, 'versionId', body.version.id);
    expect(ingest).toHaveLength(1);
    expect(ingest[0]).toMatchObject({
      name: QUEUE.ingest,
      singleton_key: body.version.id,
      data: { userId: user.id, versionId: body.version.id },
    });
    // Payload carries ids only.
    expect(Object.keys(ingest[0]?.data ?? {}).sort()).toEqual(['userId', 'versionId']);
    await expectNoStaging();
  });

  it('uses the title field when given', async () => {
    const user = await signup(app);
    const res = await upload(user, pdfBytes(), { title: '  Board minutes  ' });
    expect(res.status).toBe(201);
    expect((res.body as UploadResponse).document.title).toBe('Board minutes');
  });

  it('stores only the last path segment of the filename', async () => {
    const user = await signup(app);
    const res = await upload(user, pdfBytes(), { filename: '..\\..\\evil/name.pdf' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect((res.body as UploadResponse).version.filename).toBe('name.pdf');
  });

  it('a raw control character in the part header is a malformed upload: 400, nothing stored', async () => {
    const user = await signup(app);
    const res = await upload(user, pdfBytes(), { filename: 'na\u0007me.pdf' });
    expect(res.status).toBe(400);
    expect(await countRows(user.id)).toEqual({ d: 0, v: 0 });
    await expectNoStaging();
  });

  it.each([
    ['../../etc/passwd', 'passwd'],
    ['C:\\Users\\x\\report.pdf', 'report.pdf'],
    ['na\u0000me\u0007.pdf', 'name.pdf'],
    ['\u202e', '\u202e'],
    ['', 'document.pdf'],
    ['   ', 'document.pdf'],
    ['a/', 'document.pdf'],
    ['x'.repeat(300), 'x'.repeat(255)],
  ])('sanitizeFilename(%j) = %j', (input, expected) => {
    expect(sanitizeFilename(input)).toBe(expected);
  });

  it.each([
    ['report.pdf', 'report'],
    ['REPORT.PDF', 'REPORT'],
    ['.pdf', 'Untitled document'],
    ['notes', 'notes'],
  ])('titleFromFilename(%j) = %j', (input, expected) => {
    expect(titleFromFilename(input)).toBe(expected);
  });

  it('keeps UTF-8 filenames intact', async () => {
    const user = await signup(app);
    const res = await upload(user, pdfBytes(), { filename: 'Bericht für März.pdf' });
    expect(res.status).toBe(201);
    expect((res.body as UploadResponse).version.filename).toBe('Bericht für März.pdf');
  });
});

describe('upload rejections (nothing stored, nothing queued)', () => {
  async function expectNothingStored(user: TestUser): Promise<void> {
    expect(await countRows(user.id)).toEqual({ d: 0, v: 0 });
    await expectNoStaging();
  }

  it('401 without a session, before the body is read', async () => {
    const before = await listObjectKeys(storage);
    const res = await upload(undefined, pdfBytes());
    expect(res.status).toBe(401);
    expect(await listObjectKeys(storage)).toEqual(before);
    await expectNoStaging();
  });

  it('403 from a foreign origin', async () => {
    const user = await signup(app);
    const res = await request(app)
      .post('/api/documents')
      .set('Origin', 'https://evil.example')
      .set('Cookie', user.cookie)
      .attach('file', pdfBytes(), 'a.pdf');
    expect(res.status).toBe(403);
    await expectNothingStored(user);
  });

  it('415 for a non-multipart body', async () => {
    const user = await signup(app);
    const res = await request(app)
      .post('/api/documents')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', user.cookie)
      .set('Content-Type', 'application/pdf')
      .send(pdfBytes());
    expect(res.status).toBe(415);
    expect((res.body as { error: { code: string } }).error.code).toBe('unsupported_media_type');
    await expectNothingStored(user);
  });

  it('400 invalid_file for a non-PDF (magic bytes, not the declared type)', async () => {
    const user = await signup(app);
    const res = await upload(user, Buffer.from('<html>not a pdf</html>'), { filename: 'x.pdf' });
    expect(res.status).toBe(400);
    expect((res.body as { error: { code: string } }).error.code).toBe('invalid_file');
    await expectNothingStored(user);
  });

  it('400 invalid_file for a file whose %PDF- marker is not at offset 0', async () => {
    const user = await signup(app);
    const res = await upload(user, Buffer.concat([Buffer.from(' '), pdfBytes()]));
    expect(res.status).toBe(400);
    await expectNothingStored(user);
  });

  it('400 for an empty file', async () => {
    const user = await signup(app);
    const res = await upload(user, Buffer.alloc(0));
    expect(res.status).toBe(400);
    await expectNothingStored(user);
  });

  it('400 when no file is sent', async () => {
    const user = await signup(app);
    const res = await upload(user, undefined, { title: 'x' });
    expect(res.status).toBe(400);
    await expectNothingStored(user);
  });

  it('400 for a file in the wrong field', async () => {
    const user = await signup(app);
    const res = await request(app)
      .post('/api/documents')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', user.cookie)
      .attach('document', pdfBytes(), 'a.pdf');
    expect(res.status).toBe(400);
    await expectNothingStored(user);
  });

  it('400 for two files', async () => {
    const user = await signup(app);
    const res = await request(app)
      .post('/api/documents')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', user.cookie)
      .attach('file', pdfBytes(), 'a.pdf')
      .attach('file', pdfBytes(), 'b.pdf');
    expect(res.status).toBe(400);
    await expectNothingStored(user);
  });

  it.each([
    ['unknown field', 'userId', randomUUID()],
    ['overlong title', 'title', 'x'.repeat(501)],
    ['blank title', 'title', '   '],
  ])('400 for %s', async (_name, field, value) => {
    const user = await signup(app);
    const res = await request(app)
      .post('/api/documents')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', user.cookie)
      .field(field, value)
      .attach('file', pdfBytes(), 'a.pdf');
    expect(res.status).toBe(400);
    await expectNothingStored(user);
  });

  it('413 when the streamed file exceeds the limit; the partial staging file is removed', async () => {
    const user = await signup(app);
    const res = await upload(user, pdfBytes(MAX_FILE + 1));
    expect(res.status).toBe(413);
    expect((res.body as { error: { code: string } }).error.code).toBe('payload_too_large');
    await expectNothingStored(user);
  });

  it('accepts a file of exactly the limit', async () => {
    const user = await signup(app);
    const res = await upload(user, pdfBytes(MAX_FILE));
    expect(res.status).toBe(201);
  });
});

/** Raw HTTP for cases supertest cannot express (declared length, client abort). */
async function withServer<T>(fn: (port: number) => Promise<T>): Promise<T> {
  const server = http.createServer(app);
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

describe('raw HTTP cases', () => {
  it('413 from the Content-Length pre-check, before any of the body is stored', async () => {
    const user = await signup(app);
    const status = await withServer(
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
              'Content-Type': 'multipart/form-data; boundary=xyz',
              'Content-Length': String(500 * 1024 * 1024),
            },
          });
          req.on('response', (res) => {
            resolve(res.statusCode ?? 0);
            res.resume();
            req.destroy();
          });
          req.on('error', reject);
          req.write('--xyz\r\n'); // a few bytes only; the rest is never sent
        }),
    );
    expect(status).toBe(413);
    expect(await countRows(user.id)).toEqual({ d: 0, v: 0 });
    await expectNoStaging();
  });

  it('a client that aborts mid-upload leaves no staging file, no object and no rows', async () => {
    const user = await signup(app);
    const objectsBefore = await listObjectKeys(storage);
    await withServer(async (port) => {
      await new Promise<void>((resolve) => {
        const boundary = 'abortboundary';
        const req = http.request({
          port,
          host: '127.0.0.1',
          method: 'POST',
          path: '/api/documents',
          headers: {
            Origin: APP_ORIGIN,
            Cookie: user.cookie,
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
            'Content-Length': String(200_000),
          },
        });
        req.on('error', () => {
          resolve();
        });
        req.on('close', () => {
          resolve();
        });
        req.write(
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.pdf"\r\n` +
            'Content-Type: application/pdf\r\n\r\n',
        );
        req.write(pdfBytes(50_000));
        // Give the server time to create and start writing the staging file, then vanish.
        setTimeout(() => req.destroy(), 300);
      });
      // Let the server notice the abort and run its cleanup.
      for (let i = 0; i < 50 && (await listStaging(storage)).length > 0; i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
    });
    await expectNoStaging();
    expect(await listObjectKeys(storage)).toEqual(objectsBefore);
    expect(await countRows(user.id)).toEqual({ d: 0, v: 0 });
  });
});

describe('quotas (PLAN.md §9)', () => {
  it('document limit: the (N+1)th document is refused with 409 and its file removed', async () => {
    const small = makeDocumentsApp(pool, storage, jobs, {
      uploads: {
        maxFileBytes: MAX_FILE,
        maxDocumentsPerUser: 2,
        maxStorageBytesPerUser: 10 * MAX_FILE,
        uploadRateLimitPerHour: 1000,
        transactionTimeoutMs: 60_000,
      },
    });
    const user = await signup(small);
    expect((await upload(user, pdfBytes(), { app: small })).status).toBe(201);
    expect((await upload(user, pdfBytes(), { app: small })).status).toBe(201);
    const objectsBefore = await listObjectKeys(storage);

    const res = await upload(user, pdfBytes(), { app: small });
    expect(res.status).toBe(409);
    expect((res.body as { error: { code: string } }).error.code).toBe('document_limit_reached');
    expect(await countRows(user.id)).toEqual({ d: 2, v: 2 });
    expect(await listObjectKeys(storage)).toEqual(objectsBefore); // promoted file deleted on rollback
    await expectNoStaging();
  });

  it('storage quota is logical: queued, processing and ready count; failed, cancelled and superseded do not', async () => {
    const quotaApp = makeDocumentsApp(pool, storage, jobs, {
      uploads: {
        maxFileBytes: MAX_FILE,
        maxDocumentsPerUser: 50,
        maxStorageBytesPerUser: 3000,
        uploadRateLimitPerHour: 1000,
        transactionTimeoutMs: 60_000,
      },
    });
    const user = await signup(quotaApp);
    const a = (await upload(user, pdfBytes(2000), { app: quotaApp })).body as UploadResponse;

    const objectsBefore = await listObjectKeys(storage);
    const refused = await upload(user, pdfBytes(1001), { app: quotaApp });
    expect(refused.status).toBe(409);
    expect((refused.body as { error: { code: string } }).error.code).toBe('storage_quota_exceeded');
    expect(await listObjectKeys(storage)).toEqual(objectsBefore);
    expect(await countRows(user.id)).toEqual({ d: 1, v: 1 }); // the new document row rolled back

    // Exactly at the limit is allowed.
    expect((await upload(user, pdfBytes(1000), { app: quotaApp })).status).toBe(201);

    // Once the first version stops counting (failed), its bytes are available again.
    await withUser(pool, user.id, ({ client }) =>
      client.query(
        "UPDATE document_versions SET status = 'failed', storage_key = NULL WHERE id = $1",
        [a.version.id],
      ),
    );
    expect((await upload(user, pdfBytes(2000), { app: quotaApp })).status).toBe(201);

    const listed = (await list(user, quotaApp)).body as DocumentListResponse;
    expect(listed.usage).toEqual({
      documentCount: 3,
      maxDocuments: 50,
      storageBytes: 3000,
      maxStorageBytes: 3000,
    });
  });

  it('concurrent uploads cannot both pass the same quota check (per-user advisory lock)', async () => {
    // Holds each upload transaction after its quota check until all four have arrived (or 300 ms
    // pass). Without the lock, all four would be here at once, each having passed the check.
    const N = 4;
    let arrived = 0;
    const waiting: (() => void)[] = [];
    class BarrierJobs extends JobSender {
      override async sendIngest(tx: UserTx, payload: IngestPayload): Promise<string | null> {
        arrived++;
        await new Promise<void>((resolve) => {
          waiting.push(resolve);
          if (arrived >= N) for (const w of waiting) w();
          else setTimeout(resolve, 300);
        });
        return super.sendIngest(tx, payload);
      }
    }
    const quotaApp = makeDocumentsApp(pool, storage, new BarrierJobs(boss), {
      uploads: {
        maxFileBytes: MAX_FILE,
        maxDocumentsPerUser: 50,
        maxStorageBytesPerUser: 5000,
        uploadRateLimitPerHour: 1000,
        transactionTimeoutMs: 60_000,
      },
    });
    const user = await signup(quotaApp);
    const results = await Promise.all(
      Array.from({ length: N }, () => upload(user, pdfBytes(3000), { app: quotaApp })),
    );
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([201, 409, 409, 409]);
    expect(arrived).toBe(1); // only one transaction ever got past the quota check
    expect(await countRows(user.id)).toEqual({ d: 1, v: 1 });
    await expectNoStaging();
  });
});

describe('POST /api/documents/:id/versions (replacement upload)', () => {
  it('adds version n+1, cancels older pending versions, releases their keys and queues their deletion atomically', async () => {
    const user = await signup(app);
    const v1 = (await upload(user, pdfBytes(1000))).body as UploadResponse;
    const key1 = (await versionRow(user.id, v1.version.id))?.storage_key ?? '';
    expect(key1).not.toBe('');

    const res = await upload(user, pdfBytes(1200), {
      documentId: v1.document.id,
      filename: 'v2.pdf',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const v2 = res.body as UploadResponse;
    expect(v2.version).toMatchObject({ versionNo: 2, status: 'queued', filename: 'v2.pdf' });
    expect(v2.document).toMatchObject({ id: v1.document.id, title: v1.document.title });
    expect(v2.document.latestVersion?.id).toBe(v2.version.id);

    expect(await versionRow(user.id, v1.version.id)).toMatchObject({
      status: 'cancelled',
      storage_key: null,
    });
    const del = await jobsWhere(pool, 'storageKey', key1);
    expect(del).toHaveLength(1);
    expect(del[0]).toMatchObject({ name: QUEUE.deleteFile, data: { storageKey: key1 } });
    expect(await jobsWhere(pool, 'versionId', v2.version.id)).toHaveLength(1);
    // The file of v1 is removed by the worker, not by the request.
    expect(await storage.exists(key1)).toBe(true);
  });

  it('a ready version is not cancelled by a new upload (activation replaces it later, M3)', async () => {
    const user = await signup(app);
    const v1 = (await upload(user, pdfBytes())).body as UploadResponse;
    await withUser(pool, user.id, async ({ client }) => {
      await client.query("UPDATE document_versions SET status = 'ready' WHERE id = $1", [
        v1.version.id,
      ]);
      await client.query('UPDATE documents SET current_version_id = $1 WHERE id = $2', [
        v1.version.id,
        v1.document.id,
      ]);
    });
    const v2 = (await upload(user, pdfBytes(), { documentId: v1.document.id }))
      .body as UploadResponse;
    expect(await versionRow(user.id, v1.version.id)).toMatchObject({ status: 'ready' });
    expect(v2.document.currentVersion?.id).toBe(v1.version.id);
    expect(v2.document.latestVersion?.id).toBe(v2.version.id);
  });

  it("404 for another user's document: nothing stored, the other user's data untouched", async () => {
    const alice = await signup(app);
    const bob = await signup(app);
    const doc = (await upload(alice, pdfBytes())).body as UploadResponse;
    const objectsBefore = await listObjectKeys(storage);

    const res = await upload(bob, pdfBytes(), { documentId: doc.document.id });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: { code: 'not_found', message: 'Not found.' } });
    expect(await listObjectKeys(storage)).toEqual(objectsBefore);
    expect(await versionRow(alice.id, doc.version.id)).toMatchObject({ status: 'queued' });
    expect(await countRows(alice.id)).toEqual({ d: 1, v: 1 });
    expect(await countRows(bob.id)).toEqual({ d: 0, v: 0 });
    await expectNoStaging();
  });

  it('404 for a malformed or unknown document id', async () => {
    const user = await signup(app);
    expect((await upload(user, pdfBytes(), { documentId: 'not-a-uuid' })).status).toBe(404);
    expect((await upload(user, pdfBytes(), { documentId: randomUUID() })).status).toBe(404);
    await expectNoStaging();
  });
});

describe('rollback cleanup (PLAN.md §8 step 5)', () => {
  /** Sends the real job, then fails: the transaction must roll back the job, the rows and the file. */
  class FailingJobs extends JobSender {
    override async sendIngest(tx: UserTx, payload: IngestPayload): Promise<string | null> {
      const id = await super.sendIngest(tx, payload);
      lastVersionId = payload.versionId;
      expect(id).toBeTruthy();
      throw new Error('simulated failure after enqueue');
    }
  }
  let lastVersionId = '';

  it('a failure after promotion deletes the promoted file and leaves no row, no job and no staging file', async () => {
    const failing = makeDocumentsApp(pool, storage, new FailingJobs(boss));
    const user = await signup(failing);
    const objectsBefore = await listObjectKeys(storage);

    const res = await upload(user, pdfBytes(), { app: failing });
    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      error: { code: 'internal_error', message: 'Something went wrong.' },
    });

    expect(lastVersionId).not.toBe('');
    expect(await jobsWhere(pool, 'versionId', lastVersionId)).toEqual([]);
    expect(await countRows(user.id)).toEqual({ d: 0, v: 0 });
    expect(await listObjectKeys(storage)).toEqual(objectsBefore);
    await expectNoStaging();
  });

  it('a replacement that fails after cancelling v1 rolls the cancellation and its delete-file job back too', async () => {
    const user = await signup(app);
    const v1 = (await upload(user, pdfBytes())).body as UploadResponse;
    const key1 = (await versionRow(user.id, v1.version.id))?.storage_key ?? '';

    const failing = makeDocumentsApp(pool, storage, new FailingJobs(boss));
    const res = await upload(user, pdfBytes(), { app: failing, documentId: v1.document.id });
    expect(res.status).toBe(500);

    expect(await versionRow(user.id, v1.version.id)).toMatchObject({
      status: 'queued',
      storage_key: key1,
    });
    expect(await jobsWhere(pool, 'storageKey', key1)).toEqual([]);
    expect(await storage.exists(key1)).toBe(true);
    expect(await countRows(user.id)).toEqual({ d: 1, v: 1 });
  });
});

describe('GET /api/documents', () => {
  it('401 without a session', async () => {
    expect((await request(app).get('/api/documents')).status).toBe(401);
  });

  it('lists only the caller’s documents, newest first, with current and latest versions and usage', async () => {
    const alice = await signup(app);
    const bob = await signup(app);
    const a1 = (await upload(alice, pdfBytes(100), { title: 'First' })).body as UploadResponse;
    const a2 = (await upload(alice, pdfBytes(300), { title: 'Second' })).body as UploadResponse;
    await upload(bob, pdfBytes(100), { title: 'Bob private' });

    const res = await list(alice);
    expect(res.status).toBe(200);
    const body = res.body as DocumentListResponse;
    expect(body.documents.map((d) => d.id)).toEqual([a2.document.id, a1.document.id]);
    expect(body.documents[0]).toMatchObject({
      title: 'Second',
      currentVersion: null,
      latestVersion: { status: 'queued', sizeBytes: 300 },
    });
    expect(body.usage).toEqual({
      documentCount: 2,
      maxDocuments: 50,
      storageBytes: 400,
      maxStorageBytes: 10 * 1024 * 1024,
    });
    expect(JSON.stringify(body)).not.toContain('Bob private');
    expect(JSON.stringify(body)).not.toMatch(/objects\/|storage_?key|user_?id/i);
  });

  it('an empty list for a new user', async () => {
    const user = await signup(app);
    const body = (await list(user)).body as DocumentListResponse;
    expect(body.documents).toEqual([]);
    expect(body.usage.documentCount).toBe(0);
    expect(body.usage.storageBytes).toBe(0);
  });
});

describe('upload rate limit', () => {
  it('is per user: 429 once one user exceeds it, other users unaffected', async () => {
    const limited = makeDocumentsApp(pool, storage, jobs, {
      uploads: {
        maxFileBytes: MAX_FILE,
        maxDocumentsPerUser: 50,
        maxStorageBytesPerUser: 10 * MAX_FILE,
        uploadRateLimitPerHour: 2,
        transactionTimeoutMs: 60_000,
      },
    });
    const a = await signup(limited);
    const b = await signup(limited);
    expect((await upload(a, pdfBytes(), { app: limited })).status).toBe(201);
    expect((await upload(a, pdfBytes(), { app: limited })).status).toBe(201);
    const third = await upload(a, pdfBytes(), { app: limited });
    expect(third.status).toBe(429);
    expect((third.body as { error: { code: string } }).error.code).toBe('rate_limited');
    expect((await upload(b, pdfBytes(), { app: limited })).status).toBe(201);
    await expectNoStaging();
  });
});

describe('pg-boss', () => {
  it('emitted no errors', () => {
    expect(bossErrors).toEqual([]);
  });
});
