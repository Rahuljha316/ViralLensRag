/** A file being received in the staging area. */
export interface StagingFile {
  /** Opaque id of the staging file (a UUID). */
  readonly id: string;
  /** Absolute path the upload is written to. */
  readonly path: string;
}

export interface StoredObject {
  key: string;
  /** Last modification time, ms since epoch. Promotion (rename) preserves it. */
  mtimeMs: number;
}

export interface StagedEntry {
  path: string;
  mtimeMs: number;
}

/**
 * File storage for uploaded PDFs (PLAN.md §8). Uploads are written to a staging area first, then
 * promoted to an immutable key. Every method that takes a key validates it, so a key from a job
 * payload or the database can never address a path outside the object area.
 */
export interface StorageAdapter {
  /** Creates the staging and object areas if missing. */
  init(): Promise<void>;
  /** Reserves a new staging path. The file itself is created by the writer. */
  newStagingFile(): StagingFile;
  /** Removes a staging file. Missing files are ignored. Only paths inside the staging area. */
  removeStaged(path: string): Promise<void>;
  /**
   * Moves a staged file to `key`. Never replaces an existing object (fails with EEXIST): keys are
   * immutable. Returns the object's mtime, by which the orphan sweeper ages it.
   */
  promote(stagingPath: string, key: string): Promise<{ mtimeMs: number }>;
  /** Deletes the object at `key`. Idempotent: a missing file counts as success. */
  delete(key: string): Promise<void>;
  exists(key: string): Promise<boolean>;
  /**
   * Reads the object at `key`. Fails with the filesystem error (ENOENT when missing), or with
   * `ObjectTooLargeError` when it is larger than `maxBytes` (it is never read in that case).
   */
  read(key: string, maxBytes: number): Promise<Buffer>;
  /** Staging files last modified before `beforeMs`. */
  listStaging(beforeMs: number): AsyncIterable<StagedEntry>;
  /** Objects with a well-formed key last modified before `beforeMs`. */
  listObjects(beforeMs: number): AsyncIterable<StoredObject>;
}

export class ObjectTooLargeError extends Error {
  override readonly name = 'ObjectTooLargeError';
  constructor() {
    super('stored object is larger than allowed');
  }
}
