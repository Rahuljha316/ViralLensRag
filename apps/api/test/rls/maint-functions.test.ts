// M0 test 7: maintenance functions expose keys/ids only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createUser,
  newStorageKey,
  runtimePool,
  seedGraph,
  type SeededGraph,
} from '../helpers/db.js';

const pool = runtimePool();
let a: SeededGraph;
let b: SeededGraph;

beforeAll(async () => {
  a = await seedGraph(pool, await createUser(pool), { withCitation: false });
  b = await seedGraph(pool, await createUser(pool), { withCitation: false });
});
afterAll(() => pool.end());

describe('maint_referenced_storage_keys', () => {
  it('returns only the referenced keys, across users, and no other columns', async () => {
    const unreferenced = newStorageKey();
    const result = await pool.query('SELECT * FROM maint_referenced_storage_keys($1::text[])', [
      [a.storageKey, b.storageKey, unreferenced, 'objects/../../etc/passwd', ''],
    ]);
    expect(result.fields.map((f) => f.name)).toEqual(['maint_referenced_storage_keys']);
    const keys = result.rows
      .map((r: Record<string, string>) => r.maint_referenced_storage_keys)
      .sort();
    expect(keys).toEqual([a.storageKey, b.storageKey].sort());
  });

  it('returns nothing for an empty or unknown key list', async () => {
    const empty = await pool.query('SELECT * FROM maint_referenced_storage_keys($1::text[])', [[]]);
    expect(empty.rows).toEqual([]);
    const unknown = await pool.query('SELECT * FROM maint_referenced_storage_keys($1::text[])', [
      [newStorageKey()],
    ]);
    expect(unknown.rows).toEqual([]);
  });

  it('app_maint can read only the granted document_versions columns', async () => {
    const { rows } = await pool.query<{ column_name: string; ok: boolean }>(`
      SELECT a.attname AS column_name,
             has_column_privilege('app_maint', 'public.document_versions', a.attname, 'SELECT') AS ok
      FROM pg_attribute a
      WHERE a.attrelid = 'public.document_versions'::regclass AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY a.attname`);
    const readable = rows.filter((r) => r.ok).map((r) => r.column_name);
    expect(readable).toEqual([
      'document_id',
      'id',
      'status',
      'storage_key',
      'updated_at',
      'user_id',
    ]);
    // Column grants only (M6 adds chunks (user_id, version_id)); never the table or its content.
    const other = await pool.query<{ whole: boolean; content: boolean }>(
      `SELECT has_table_privilege('app_maint', 'public.chunks', 'SELECT') AS whole,
              has_column_privilege('app_maint', 'public.chunks', 'content', 'SELECT') AS content`,
    );
    expect(other.rows[0]).toEqual({ whole: false, content: false });
  });
});

describe('maint_stale_versions', () => {
  it('returns (user_id, version_id) only, for queued/processing versions older than the threshold', async () => {
    const result = await pool.query("SELECT * FROM maint_stale_versions(interval '-1 minute')");
    expect(result.fields.map((f) => f.name)).toEqual(['user_id', 'version_id']);
    const pairs = result.rows as { user_id: string; version_id: string }[];
    expect(pairs).toContainEqual({ user_id: a.userId, version_id: a.versionId });
    expect(pairs).toContainEqual({ user_id: b.userId, version_id: b.versionId });

    const fresh = await pool.query<{ version_id: string }>(
      "SELECT version_id FROM maint_stale_versions(interval '1 hour')",
    );
    expect(fresh.rows.map((r) => r.version_id)).not.toContain(a.versionId);
  });
});
