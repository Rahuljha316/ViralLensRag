// The Drizzle schema mirrors the migrated database column-for-column.
import { getTableConfig } from 'drizzle-orm/pg-core';
import { afterAll, describe, expect, it } from 'vitest';
import { allTables } from '../../src/db/schema.js';
import { ALL_TABLES, ownerPool } from '../helpers/db.js';

const pool = ownerPool(1);
afterAll(() => pool.end());

describe('drizzle schema', () => {
  it('covers every application table', () => {
    expect(Object.keys(allTables).sort()).toEqual([...ALL_TABLES].sort());
  });

  it.each(Object.entries(allTables))('%s matches the database columns', async (name, table) => {
    const { rows } = await pool.query<{ column_name: string; nullable: boolean }>(
      `SELECT column_name, is_nullable = 'YES' AS nullable FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = $1 ORDER BY column_name`,
      [name],
    );
    const db = rows.map((r) => `${r.column_name}${r.nullable ? '?' : ''}`).sort();
    const drizzle = getTableConfig(table)
      .columns.map((c) => `${c.name}${c.notNull ? '' : '?'}`)
      .sort();
    expect(drizzle).toEqual(db);
  });
});
