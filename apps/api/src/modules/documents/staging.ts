import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Request } from 'express';
import type { StorageEngine } from 'multer';
import type { StorageAdapter } from '../../storage/StorageAdapter.js';

/** What the staging engine records about a received file. */
export interface StagedFile {
  path: string;
  size: number;
  sha256: string;
  /** The first bytes of the file, for the magic-number check. */
  head: Buffer;
}

const HEAD_BYTES = 8;

interface Tracked {
  path: string;
  stream: Readable;
  /** Settles (never rejects) when the write has finished or failed. */
  settled: Promise<void>;
}

/**
 * A multer storage engine that streams each file into `STORAGE_DIR/staging/<uuid>.part`
 * (PLAN.md §8 step 1), computing its size, sha256 and first bytes on the way.
 *
 * Every staging file is registered on the request the moment it is created, so the route can
 * always remove it in `finally`, whatever happened: size limit, malformed multipart, client
 * abort, validation failure, or success (after promotion the staging name is gone anyway).
 */
export class StagingEngine implements StorageEngine {
  private readonly tracked = new WeakMap<Request, Tracked[]>();

  constructor(private readonly storage: StorageAdapter) {}

  _handleFile(
    req: Request,
    file: Express.Multer.File,
    cb: (error?: unknown, info?: Partial<Express.Multer.File> & Partial<StagedFile>) => void,
  ): void {
    const staging = this.storage.newStagingFile();
    const hash = createHash('sha256');
    let size = 0;
    const head: Buffer[] = [];
    let headLength = 0;

    const meter = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        hash.update(chunk);
        size += chunk.length;
        if (headLength < HEAD_BYTES) {
          const part = chunk.subarray(0, HEAD_BYTES - headLength);
          head.push(part);
          headLength += part.length;
        }
        done(null, chunk);
      },
    });

    const written = pipeline(file.stream, meter, createWriteStream(staging.path, { flags: 'wx' }));
    const list = this.tracked.get(req) ?? [];
    list.push({
      path: staging.path,
      stream: file.stream,
      settled: written.then(
        () => undefined,
        () => undefined,
      ),
    });
    this.tracked.set(req, list);

    written.then(
      () => {
        cb(null, {
          path: staging.path,
          size,
          sha256: hash.digest('hex'),
          head: Buffer.concat(head),
        });
      },
      (err: unknown) => {
        cb(err);
      },
    );
  }

  _removeFile(_req: Request, file: Express.Multer.File, cb: (error: Error | null) => void): void {
    this.storage.removeStaged(file.path).then(
      () => {
        cb(null);
      },
      (err: unknown) => {
        cb(err instanceof Error ? err : new Error(String(err)));
      },
    );
  }

  /**
   * Stops any write still in progress for this request and removes all of its staging files.
   * Never throws; failures are left to the orphan sweeper.
   */
  async cleanup(req: Request): Promise<number> {
    const list = this.tracked.get(req) ?? [];
    this.tracked.delete(req);
    let failed = 0;
    for (const t of list) {
      if (!t.stream.readableEnded) t.stream.destroy();
      await t.settled;
      await this.storage.removeStaged(t.path).catch(() => {
        failed++;
      });
    }
    return failed;
  }
}
