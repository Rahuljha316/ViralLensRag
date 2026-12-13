import {
  uploadFieldsSchema,
  type DeleteDocumentResponse,
  type DocumentListResponse,
  type UploadResponse,
} from '@app/shared';
import {
  Router,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import { rateLimit } from 'express-rate-limit';
import multer, { MulterError } from 'multer';
import type { Pool } from 'pg';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { AppConfig } from '../../config/appConfig.js';
import { HttpError, sendError } from '../../http/errors.js';
import { safeError } from '../../logging/safeError.js';
import { newStorageKey } from '../../storage/keys.js';
import type { StorageAdapter } from '../../storage/StorageAdapter.js';
import { getAuth, requireAuth } from '../auth/middleware.js';
import type { JobSender } from '../jobs/boss.js';
import { deleteDocument } from './deletion.js';
import {
  cancelPendingVersions,
  documentExists,
  getDocument,
  getUsage,
  getVersion,
  insertDocument,
  insertVersion,
  listDocuments,
  lockDocument,
  lockUserUploads,
  usageDto,
} from './repository.js';
import { StagingEngine, type StagedFile } from './staging.js';

export interface DocumentsRouterDeps {
  pool: Pool;
  config: AppConfig;
  storage: StorageAdapter;
  jobs: JobSender;
  logger: Logger;
}

/** Room for multipart boundaries and part headers on top of the file itself. */
export const MULTIPART_OVERHEAD_BYTES = 64 * 1024;
const PDF_MAGIC = Buffer.from('%PDF-', 'latin1');

const documentIdSchema = z.uuid();

const badUpload = (message: string): HttpError => new HttpError(400, 'bad_request', message);
const invalidFile = (): HttpError => new HttpError(400, 'invalid_file', 'The file is not a PDF.');
const tooLarge = (): HttpError =>
  new HttpError(413, 'payload_too_large', 'The file is larger than the upload limit.');

// C0 and C1 control characters; matching them is the point.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;

/** Stored filename: last path segment, no control characters, at most 255 characters. */
export function sanitizeFilename(original: string): string {
  const base = original.split(/[/\\]/).pop() ?? '';
  const cleaned = base.normalize('NFC').replace(CONTROL_CHARS, '').trim();
  const chars = Array.from(cleaned);
  return chars.length === 0 ? 'document.pdf' : chars.slice(0, 255).join('');
}

/** Default title: the filename without a .pdf extension. */
export function titleFromFilename(filename: string): string {
  const title = filename.replace(/\.pdf$/i, '').trim();
  return Array.from(title.length ? title : 'Untitled document')
    .slice(0, 500)
    .join('');
}

const uploadTimeout = (): HttpError =>
  new HttpError(503, 'upload_timeout', 'Saving the upload took too long. Please try again.');

/** statement_timeout / lock_timeout inside the upload transaction surface as upload_timeout. */
function toTimeoutIfCancelled(err: unknown): unknown {
  const code = (err as { code?: unknown } | null)?.code;
  return code === '57014' || code === '55P03' ? uploadTimeout() : err;
}

/** Maps multer/busboy failures to client errors with fixed messages. */
function uploadError(err: unknown): HttpError {
  if (err instanceof MulterError) {
    switch (err.code) {
      case 'LIMIT_FILE_SIZE':
        return tooLarge();
      case 'LIMIT_FILE_COUNT':
        return badUpload('Upload exactly one file.');
      case 'LIMIT_UNEXPECTED_FILE':
        return badUpload('The file must be sent in the "file" field.');
      default:
        return badUpload('The upload form is invalid.');
    }
  }
  return badUpload('The upload could not be read.');
}

export function documentsRouter({
  pool,
  config,
  storage,
  jobs,
  logger,
}: DocumentsRouterDeps): Router {
  const router = Router();
  const limits = config.uploads;
  const engine = new StagingEngine(storage);
  /** Hard cap on the whole request body, with or without Content-Length. */
  const maxBodyBytes = limits.maxFileBytes + MULTIPART_OVERHEAD_BYTES;
  const responses = new WeakMap<Request, Response>();
  const oversized = new WeakSet<Request>();

  /**
   * Stops reading a request whose body passes `maxBodyBytes`: answers 413 with
   * `Connection: close`, then destroys the socket so nothing more is read. (Multer would
   * otherwise drain the rest of the body before reporting an error, and a chunked body has no
   * declared end.) Multer sees the closed request and aborts; the route cleans up staging.
   */
  function rejectOversized(req: Request): void {
    if (oversized.has(req)) return;
    oversized.add(req);
    // Destroy the request, not just its socket: once the 413 has finished, Node's HTTP server
    // detaches the request (resOnFinish -> _dump), so a socket close would no longer reach it as
    // 'close'/'aborted', and multer, which waits for those, would never call back. Destroying the
    // request emits 'close' on it and destroys the socket too.
    const kill = (): void => {
      req.destroy();
    };
    const res = responses.get(req);
    if (!res || res.headersSent) {
      kill();
      return;
    }
    res.once('finish', kill);
    // If the response cannot be flushed (client not reading), do not wait for it.
    setTimeout(kill, 1000).unref();
    res.set('Connection', 'close');
    const e = tooLarge();
    sendError(res, e.status, e.code, e.message);
  }

  // `streamHandler` is part of multer 2.x (lib/make-middleware.js) but not of @types/multer.
  const multerOptions: multer.Options & {
    streamHandler: (req: Request, busboy: NodeJS.WritableStream) => void;
  } = {
    storage: engine,
    // Meter the body as it is fed to busboy. The listener and the pipe are attached together, so
    // every byte is counted; after the limit the request is paused and unpiped at once.
    streamHandler: (req: Request, busboy: NodeJS.WritableStream) => {
      let received = 0;
      const meter = (chunk: Buffer): void => {
        received += chunk.length;
        if (received <= maxBodyBytes) return;
        req.off('data', meter);
        req.unpipe(busboy);
        req.pause();
        rejectOversized(req);
      };
      req.on('data', meter);
      req.pipe(busboy);
    },
    // Decode non-ASCII filenames as UTF-8 (browsers send them that way).
    defParamCharset: 'utf8',
    limits: {
      fileSize: limits.maxFileBytes,
      files: 1,
      fields: 2,
      fieldSize: 4 * 1024,
      fieldNameSize: 100,
      parts: 3,
      headerPairs: 20,
    },
  };
  const receive = multer(multerOptions).single('file');

  const auth = requireAuth(pool, config);

  const uploadLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: limits.uploadRateLimitPerHour,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    // Behind requireAuth: counted per user, not per IP.
    keyGenerator: (req) => getAuth(req).userId,
    handler: (_req, res) => {
      sendError(res, 429, 'rate_limited', 'Too many uploads. Please try again later.');
    },
  });

  /** Rejects before reading the body: wrong content type, or a declared length over the limit. */
  const precheck: RequestHandler = (req, res, next) => {
    if (!req.is('multipart/form-data')) {
      res.set('Connection', 'close');
      sendError(res, 415, 'unsupported_media_type', 'Send the file as multipart/form-data.');
      return;
    }
    const declared = Number(req.get('content-length'));
    if (Number.isFinite(declared) && declared > limits.maxFileBytes + MULTIPART_OVERHEAD_BYTES) {
      // The body is not read; close the connection rather than drain it.
      res.set('Connection', 'close');
      const e = tooLarge();
      sendError(res, e.status, e.code, e.message);
      return;
    }
    next();
  };

  function runMulter(req: Request, res: Response): Promise<void> {
    responses.set(req, res);
    return new Promise((resolve, reject) => {
      receive(req, res, (err?: unknown) => {
        if (err) reject(uploadError(err));
        else resolve();
      });
    });
  }

  /**
   * Upload (PLAN.md §8): stage → validate → promote → one withUser transaction (quota, version,
   * cancellations, jobs) → commit. Staging files are always removed.
   *
   * Cleanup of the promoted file depends on how far the transaction got:
   * - failed before COMMIT was sent: definitely rolled back, so the file is deleted at once;
   * - failed once COMMIT had been sent: the outcome is unknown (a lost connection can hide a
   *   successful commit), so the file is left alone. If it is unreferenced, the orphan sweeper
   *   removes it after its grace period; if the commit went through, the version owns it.
   *
   * The transaction must commit within `transactionTimeoutMs` of the promoted file's mtime, which
   * is the time the orphan sweeper ages the file by. The grace period is at least ten times
   * longer (env.ts), so a file is never swept while a transaction that references it can still
   * commit.
   */
  async function upload(req: Request, res: Response, existingDocumentId?: string): Promise<void> {
    const ctx = getAuth(req);
    let promotedKey: string | undefined;
    // An object, so the flag set inside the transaction callback is visible to control-flow analysis.
    const progress = { commitAttempted: false };
    try {
      if (existingDocumentId !== undefined) {
        // Early 404 so a body is not stored for a document the user does not have. The
        // transaction below re-checks under a row lock.
        const exists = await ctx.withUser((tx) => documentExists(tx, existingDocumentId));
        if (!exists) throw new HttpError(404, 'not_found', 'Not found.');
      }

      await runMulter(req, res);
      const file = req.file as (Express.Multer.File & StagedFile) | undefined;
      if (!file) throw badUpload('The file must be sent in the "file" field.');

      const fields = uploadFieldsSchema.safeParse({ ...(req.body as object) });
      if (!fields.success) {
        throw new HttpError(
          400,
          'validation_failed',
          'The request is invalid.',
          fields.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        );
      }
      if (file.size > limits.maxFileBytes) throw tooLarge();
      if (file.size === 0 || !file.head.subarray(0, PDF_MAGIC.length).equals(PDF_MAGIC)) {
        throw invalidFile();
      }

      const filename = sanitizeFilename(file.originalname);
      const title = fields.data.title ?? titleFromFilename(filename);
      const storageKey = newStorageKey();

      const { mtimeMs } = await storage.promote(file.path, storageKey);
      promotedKey = storageKey;
      const deadline = mtimeMs + limits.transactionTimeoutMs;

      const result = await ctx.withUser(async (tx) => {
        // No statement (lock waits included) may run past the deadline.
        const remaining = Math.floor(deadline - Date.now());
        if (remaining <= 0) throw uploadTimeout();
        await tx.client.query(
          `SELECT pg_catalog.set_config('statement_timeout', $1, true),
                  pg_catalog.set_config('lock_timeout', $1, true)`,
          [`${remaining}ms`],
        );
        await lockUserUploads(tx);

        let documentId: string;
        let releasedKeys: string[] = [];
        if (existingDocumentId === undefined) {
          const usage = await getUsage(tx);
          if (usage.documentCount >= limits.maxDocumentsPerUser) {
            throw new HttpError(
              409,
              'document_limit_reached',
              'You have reached the maximum number of documents.',
            );
          }
          documentId = await insertDocument(tx, title);
        } else {
          if (!(await lockDocument(tx, existingDocumentId))) {
            throw new HttpError(404, 'not_found', 'Not found.');
          }
          documentId = existingDocumentId;
          // A newer upload cancels older pending versions; cancelled versions stop counting
          // towards the quota at once, so this happens before the check.
          releasedKeys = await cancelPendingVersions(tx, documentId);
        }

        const usage = await getUsage(tx);
        if (usage.storageBytes + file.size > limits.maxStorageBytesPerUser) {
          throw new HttpError(
            409,
            'storage_quota_exceeded',
            'This upload would exceed your storage limit.',
          );
        }

        const versionId = await insertVersion(tx, {
          documentId,
          storageKey,
          filename,
          sizeBytes: file.size,
        });
        for (const key of releasedKeys) await jobs.sendDeleteFile(tx, { storageKey: key });
        await jobs.sendIngest(tx, { userId: tx.userId, versionId });

        const document = await getDocument(tx, documentId);
        const version = await getVersion(tx, versionId);
        if (!document || !version) throw new Error('uploaded version not visible');

        // Last check before COMMIT: past the deadline the sweeper may already consider the file
        // an orphan, so roll back instead of committing a reference to it.
        if (Date.now() >= deadline) throw uploadTimeout();
        // Nothing may follow this line inside the callback: withUser sends COMMIT next.
        progress.commitAttempted = true;
        return { document, version };
      });
      // Committed: the file now belongs to the version.
      promotedKey = undefined;

      const body: UploadResponse = result;
      res.status(201).json(body);
    } catch (err) {
      if (promotedKey !== undefined && !progress.commitAttempted) {
        // Failed before COMMIT: definitely rolled back.
        await storage.delete(promotedKey).catch((deleteErr: unknown) => {
          // The orphan sweeper removes it later.
          logger.error(
            { err: safeError(deleteErr) },
            'failed to delete promoted file after rollback',
          );
        });
      } else if (promotedKey !== undefined) {
        logger.error(
          { err: safeError(err) },
          'upload commit outcome unknown; promoted file kept (the orphan sweeper removes it if unreferenced)',
        );
      }
      if (oversized.has(req) && res.headersSent) {
        // 413 already sent and the connection closed; nothing more to report.
        return;
      }
      throw toTimeoutIfCancelled(err);
    } finally {
      const failed = await engine.cleanup(req);
      if (failed > 0) logger.warn({ failed }, 'staging files could not be removed');
    }
  }

  router.get('/', auth, async (req: Request, res: Response) => {
    const body: DocumentListResponse = await getAuth(req).withUser(async (tx) => ({
      documents: await listDocuments(tx),
      usage: usageDto(await getUsage(tx), limits),
    }));
    res.status(200).json(body);
  });

  router.post('/', auth, uploadLimiter, precheck, async (req: Request, res: Response) => {
    await upload(req, res);
  });

  router.post(
    '/:documentId/versions',
    auth,
    uploadLimiter,
    precheck,
    async (req: Request, res: Response) => {
      const id = documentIdSchema.safeParse(req.params.documentId);
      // A malformed id names no document the user has: 404, same as someone else's.
      if (!id.success) throw new HttpError(404, 'not_found', 'Not found.');
      await upload(req, res, id.data);
    },
  );

  /**
   * Deletion (M6, PLAN.md §11): one transaction removes the document, every version, chunk,
   * embedding and block, redacts dependent answers (and questions quoting the document), and
   * queues its files for deletion. Someone else's document, or a malformed id, is 404.
   */
  router.delete('/:documentId', auth, async (req: Request, res: Response) => {
    const id = documentIdSchema.safeParse(req.params.documentId);
    if (!id.success) throw new HttpError(404, 'not_found', 'Not found.');
    const result = await getAuth(req).withUser((tx) => deleteDocument(tx, jobs, id.data));
    if (!result) throw new HttpError(404, 'not_found', 'Not found.');
    logger.info(
      {
        redactedAnswers: result.redactedAnswers,
        redactedQuestions: result.redactedQuestions,
        filesQueued: result.filesQueued,
      },
      'document deleted',
    );
    const body: DeleteDocumentResponse = {
      redactedAnswers: result.redactedAnswers,
      redactedQuestions: result.redactedQuestions,
    };
    res.status(200).json(body);
  });

  // Errors raised before the body was read leave it unread: close instead of draining.
  router.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (err instanceof HttpError && err.status !== 500 && !res.headersSent) {
      res.set('Connection', 'close');
    }
    next(err);
  });

  return router;
}
