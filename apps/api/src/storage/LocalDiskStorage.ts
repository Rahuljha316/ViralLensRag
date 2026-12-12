import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, opendir, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { isStorageKey, keyId } from './keys.js';
import type { StagedEntry, StagingFile, StorageAdapter, StoredObject } from './StorageAdapter.js';

const STAGING_NAME = /^[0-9a-f-]{36}\.part$/;

function isErrno(err: unknown, ...codes: string[]): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && codes.includes(code);
}

/**
 * Local-disk storage (PLAN.md §8):
 *
 *   STORAGE_DIR/staging/<uuid>.part          uploads in progress
 *   STORAGE_DIR/objects/<2 chars>/<uuid>.pdf  object for key `objects/<uuid>.pdf`
 *
 * Staging and objects live under one root so promotion is a same-filesystem operation.
 */
export class LocalDiskStorage implements StorageAdapter {
  readonly root: string;
  readonly stagingDir: string;
  readonly objectsDir: string;

  constructor(root: string) {
    this.root = resolve(root);
    this.stagingDir = join(this.root, 'staging');
    this.objectsDir = join(this.root, 'objects');
  }

  async init(): Promise<void> {
    await mkdir(this.stagingDir, { recursive: true });
    await mkdir(this.objectsDir, { recursive: true });
  }

  /** Absolute path of the object for `key`. Validates the key. */
  pathFor(key: string): string {
    const id = keyId(key);
    return join(this.objectsDir, id.slice(0, 2), `${id}.pdf`);
  }

  newStagingFile(): StagingFile {
    const id = randomUUID();
    return { id, path: join(this.stagingDir, `${id}.part`) };
  }

  /** Throws unless `path` is a staging file name directly inside the staging area. */
  private assertStagingPath(path: string): string {
    const abs = resolve(path);
    if (dirname(abs) !== this.stagingDir || !STAGING_NAME.test(basename(abs))) {
      throw new Error('not a staging path');
    }
    return abs;
  }

  async removeStaged(path: string): Promise<void> {
    const abs = this.assertStagingPath(path);
    try {
      await unlink(abs);
    } catch (err) {
      if (!isErrno(err, 'ENOENT')) throw err;
    }
  }

  async promote(stagingPath: string, key: string): Promise<void> {
    const from = this.assertStagingPath(stagingPath);
    const to = this.pathFor(key);
    await mkdir(dirname(to), { recursive: true });
    try {
      // A hard link is atomic and, unlike rename, never replaces an existing file, so an object
      // can never be overwritten (keys are immutable). The staging name is then removed.
      await link(from, to);
    } catch (err) {
      if (!isErrno(err, 'EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS')) throw err;
      // Filesystems without hard links: rename after an existence check. The check is not atomic
      // with the rename, but the key is a fresh random UUID.
      if (await this.exists(key))
        throw Object.assign(new Error('object exists'), { code: 'EEXIST' });
      await rename(from, to);
      return;
    }
    await this.removeStaged(from);
  }

  async delete(key: string): Promise<void> {
    const path = this.pathFor(key);
    try {
      await unlink(path);
    } catch (err) {
      // Missing counts as success: retries and duplicate jobs are harmless (PLAN.md §8).
      if (!isErrno(err, 'ENOENT')) throw err;
    }
  }

  async exists(key: string): Promise<boolean> {
    try {
      return (await lstat(this.pathFor(key))).isFile();
    } catch (err) {
      if (isErrno(err, 'ENOENT')) return false;
      throw err;
    }
  }

  async *listStaging(beforeMs: number): AsyncIterable<StagedEntry> {
    for await (const name of readNames(this.stagingDir)) {
      if (!STAGING_NAME.test(name)) continue;
      const path = join(this.stagingDir, name);
      const st = await lstatOrNull(path);
      if (st?.isFile() && st.mtimeMs < beforeMs) yield { path, mtimeMs: st.mtimeMs };
    }
  }

  async *listObjects(beforeMs: number): AsyncIterable<StoredObject> {
    for await (const shard of readNames(this.objectsDir)) {
      const shardDir = join(this.objectsDir, shard);
      if (!(await lstatOrNull(shardDir))?.isDirectory()) continue;
      for await (const name of readNames(shardDir)) {
        const key = `objects/${name}`;
        // Only files whose name is a key and that sit in their key's shard; anything else is
        // not ours to judge and is left alone.
        if (!isStorageKey(key) || name.slice(0, 2) !== shard) continue;
        const st = await lstatOrNull(join(shardDir, name));
        if (st?.isFile() && st.mtimeMs < beforeMs) yield { key, mtimeMs: st.mtimeMs };
      }
    }
  }

  /** For tests and diagnostics: does `path` lie inside the storage root? */
  contains(path: string): boolean {
    return resolve(path).startsWith(this.root + sep);
  }
}

async function* readNames(dir: string): AsyncIterable<string> {
  let handle;
  try {
    handle = await opendir(dir);
  } catch (err) {
    if (isErrno(err, 'ENOENT')) return;
    throw err;
  }
  for await (const entry of handle) yield entry.name;
}

async function lstatOrNull(path: string) {
  try {
    return await lstat(path);
  } catch (err) {
    if (isErrno(err, 'ENOENT')) return null;
    throw err;
  }
}
