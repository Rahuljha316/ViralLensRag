// M2: storage keys and the local-disk adapter (PLAN.md §8, D12, V14).
import { randomUUID } from 'node:crypto';
import { readFile, stat, utimes, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  InvalidStorageKeyError,
  assertStorageKey,
  isStorageKey,
  newStorageKey,
} from '../../src/storage/keys.js';
import type { LocalDiskStorage } from '../../src/storage/LocalDiskStorage.js';
import { listObjectKeys, listStaging, removeStorage, tempStorage } from '../helpers/documents.js';

let storage: LocalDiskStorage;
beforeAll(async () => {
  storage = await tempStorage();
});
afterAll(() => removeStorage(storage));

async function stage(content = 'hello'): Promise<string> {
  const s = storage.newStagingFile();
  await writeFile(s.path, content);
  return s.path;
}

describe('storage keys', () => {
  it('are objects/<uuid>.pdf, unique per call', () => {
    const a = newStorageKey();
    const b = newStorageKey();
    expect(a).toMatch(
      /^objects\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.pdf$/,
    );
    expect(a).not.toBe(b);
  });

  it.each([
    '',
    'objects/../../etc/passwd',
    `objects/${randomUUID()}.PDF`,
    `objects/${randomUUID()}.pdf/`,
    `/objects/${randomUUID()}.pdf`,
    `objects\\${randomUUID()}.pdf`,
    `staging/${randomUUID()}.part`,
    `objects/${randomUUID()}.pdf\n`,
    `objects/${'a'.repeat(35)}.pdf`,
    `objects/..${randomUUID().slice(2)}.pdf`,
  ])('rejects %j', (key) => {
    expect(isStorageKey(key)).toBe(false);
    expect(() => {
      assertStorageKey(key);
    }).toThrow(InvalidStorageKeyError);
  });

  it('the error never echoes the key', () => {
    try {
      assertStorageKey('objects/../secret');
    } catch (err) {
      expect((err as Error).message).not.toContain('secret');
    }
  });
});

describe('LocalDiskStorage', () => {
  it('maps a key into objects/<first 2 chars>/<uuid>.pdf under the root', () => {
    const key = newStorageKey();
    const id = key.slice(8, -4);
    expect(storage.pathFor(key)).toBe(join(storage.objectsDir, id.slice(0, 2), `${id}.pdf`));
    expect(storage.contains(storage.pathFor(key))).toBe(true);
  });

  it('every key-taking method rejects a traversal key before touching the disk', async () => {
    const bad = 'objects/../../../outside.pdf';
    await expect(storage.delete(bad)).rejects.toThrow(InvalidStorageKeyError);
    await expect(storage.exists(bad)).rejects.toThrow(InvalidStorageKeyError);
    await expect(storage.promote(await stage(), bad)).rejects.toThrow(InvalidStorageKeyError);
    expect(() => storage.pathFor(bad)).toThrow(InvalidStorageKeyError);
  });

  it('promotes a staged file atomically to its key, keeping content and mtime (V14)', async () => {
    const path = await stage('pdf-content');
    const old = new Date(Date.now() - 3 * 3600 * 1000);
    await utimes(path, old, old);
    const key = newStorageKey();

    await storage.promote(path, key);

    expect(await storage.exists(key)).toBe(true);
    expect(await readFile(storage.pathFor(key), 'utf8')).toBe('pdf-content');
    expect(Math.abs((await stat(storage.pathFor(key))).mtimeMs - old.getTime())).toBeLessThan(2000);
    expect(await listStaging(storage)).not.toContain(path.split(/[\\/]/).pop());
  });

  it('never overwrites an existing object (keys are immutable)', async () => {
    const key = newStorageKey();
    await storage.promote(await stage('first'), key);
    const second = await stage('second');
    await expect(storage.promote(second, key)).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await readFile(storage.pathFor(key), 'utf8')).toBe('first');
    await storage.removeStaged(second);
  });

  it('only accepts staging paths inside the staging area', async () => {
    const key = newStorageKey();
    await expect(storage.promote(join(storage.root, 'x.part'), key)).rejects.toThrow(
      'not a staging path',
    );
    await expect(storage.removeStaged(storage.pathFor(newStorageKey()))).rejects.toThrow(
      'not a staging path',
    );
    await expect(
      storage.removeStaged(join(storage.stagingDir, '..', 'objects', 'a.part')),
    ).rejects.toThrow('not a staging path');
  });

  it('delete is idempotent: a missing file counts as success', async () => {
    const key = newStorageKey();
    await storage.promote(await stage(), key);
    await storage.delete(key);
    expect(await storage.exists(key)).toBe(false);
    await expect(storage.delete(key)).resolves.toBeUndefined();
    await expect(storage.delete(newStorageKey())).resolves.toBeUndefined();
  });

  it('lists only well-formed objects in their own shard, older than the cutoff', async () => {
    const before = new Set(await listObjectKeys(storage));
    const oldKey = newStorageKey();
    const newKey = newStorageKey();
    await storage.promote(await stage(), oldKey);
    await storage.promote(await stage(), newKey);
    const old = new Date(Date.now() - 2 * 3600 * 1000);
    await utimes(storage.pathFor(oldKey), old, old);

    // Foreign files: wrong name, and a valid name in the wrong shard.
    const stray = randomUUID();
    const wrongShard = stray.slice(0, 2) === 'zz' ? 'yy' : 'zz';
    await mkdir(join(storage.objectsDir, wrongShard), { recursive: true });
    await writeFile(join(storage.objectsDir, wrongShard, `${stray}.pdf`), 'x');
    await writeFile(join(storage.objectsDir, 'notes.txt'), 'x');
    for (const f of [
      join(storage.objectsDir, wrongShard, `${stray}.pdf`),
      join(storage.objectsDir, 'notes.txt'),
    ]) {
      await utimes(f, old, old);
    }

    const listed: string[] = [];
    for await (const o of storage.listObjects(Date.now() - 3600 * 1000)) {
      if (!before.has(o.key)) listed.push(o.key);
    }
    expect(listed).toEqual([oldKey]);
  });
});
