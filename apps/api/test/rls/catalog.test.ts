// M0 test 1: catalog-level security properties.
import { afterAll, describe, expect, it } from 'vitest';
import { ALL_TABLES, PERMISSION_DENIED, expectSqlState, runtimePool } from '../helpers/db.js';

const pool = runtimePool();
afterAll(() => pool.end());

const AUTH_FUNCTIONS = [
  'auth_create_user',
  'auth_get_credentials',
  'auth_create_session',
  'auth_resolve_session',
  'auth_delete_session',
  'auth_purge_expired_sessions',
];
const MAINT_FUNCTIONS = [
  'maint_stale_versions',
  'maint_referenced_storage_keys',
  'maint_unsearchable_chunk_versions',
  'maint_embedding_rate_reserve',
  'maint_embedding_rate_settle',
  'maint_embedding_rate_block',
];

describe('catalog', () => {
  it('public contains exactly the application tables, each with RLS enabled and forced', async () => {
    const { rows } = await pool.query<{ relname: string; rls: boolean; forced: boolean }>(`
      SELECT c.relname, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
      ORDER BY c.relname`);
    expect(rows.map((r) => r.relname)).toEqual([...ALL_TABLES].sort());
    for (const r of rows) {
      expect({ table: r.relname, rls: r.rls, forced: r.forced }).toEqual({
        table: r.relname,
        rls: true,
        forced: true,
      });
    }
  });

  it('no table in public grants anything to PUBLIC', async () => {
    const { rows } = await pool.query(`
      SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      CROSS JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND a.grantee = 0`);
    expect(rows).toEqual([]);
  });

  it('app_runtime is not superuser, cannot bypass RLS, and owns nothing', async () => {
    const { rows } = await pool.query<Record<string, unknown>>(`
      SELECT r.rolsuper, r.rolbypassrls, r.rolcreaterole, r.rolcreatedb, r.rolcanlogin,
        (SELECT count(*)::int FROM pg_class    WHERE relowner = r.oid) AS relations,
        (SELECT count(*)::int FROM pg_proc     WHERE proowner = r.oid) AS functions,
        (SELECT count(*)::int FROM pg_namespace WHERE nspowner = r.oid) AS schemas,
        (SELECT count(*)::int FROM pg_type     WHERE typowner = r.oid) AS types,
        (SELECT count(*)::int FROM pg_auth_members WHERE member = r.oid) AS memberships
      FROM pg_roles r WHERE r.rolname = 'app_runtime'`);
    expect(rows[0]).toEqual({
      rolsuper: false,
      rolbypassrls: false,
      rolcreaterole: false,
      rolcreatedb: false,
      rolcanlogin: true,
      relations: 0,
      functions: 0,
      schemas: 0,
      types: 0,
      memberships: 0,
    });
  });

  it('app_runtime cannot SET ROLE to any privileged role', async () => {
    for (const role of ['app_owner', 'app_auth', 'app_maint', 'postgres']) {
      await expectSqlState(pool.query(`SET ROLE ${role}`), PERMISSION_DENIED);
    }
  });

  it('app_auth and app_maint cannot log in and cannot bypass RLS', async () => {
    const { rows } = await pool.query(`
      SELECT rolname, rolcanlogin, rolsuper, rolbypassrls FROM pg_roles
      WHERE rolname IN ('app_auth', 'app_maint') ORDER BY rolname`);
    expect(rows).toEqual([
      { rolname: 'app_auth', rolcanlogin: false, rolsuper: false, rolbypassrls: false },
      { rolname: 'app_maint', rolcanlogin: false, rolsuper: false, rolbypassrls: false },
    ]);
  });

  it('auth_* and maint_* are SECURITY DEFINER, owned by NOLOGIN roles, with pinned search_path and no PUBLIC execute', async () => {
    const { rows } = await pool.query<{
      proname: string;
      owner: string;
      prosecdef: boolean;
      proconfig: string[] | null;
      public_execute: boolean;
      runtime_execute: boolean;
    }>(`
      SELECT p.proname, pg_get_userbyid(p.proowner) AS owner, p.prosecdef, p.proconfig,
        EXISTS (
          SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
          WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'
        ) AS public_execute,
        has_function_privilege('app_runtime', p.oid, 'EXECUTE') AS runtime_execute
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND (p.proname LIKE 'auth\\_%' OR p.proname LIKE 'maint\\_%')
      ORDER BY p.proname`);

    expect(rows.map((r) => r.proname).sort()).toEqual(
      [...AUTH_FUNCTIONS, ...MAINT_FUNCTIONS].sort(),
    );
    for (const r of rows) {
      const expectedOwner = r.proname.startsWith('auth_') ? 'app_auth' : 'app_maint';
      expect({
        fn: r.proname,
        owner: r.owner,
        secdef: r.prosecdef,
        config: r.proconfig,
        publicExecute: r.public_execute,
        runtimeExecute: r.runtime_execute,
      }).toEqual({
        fn: r.proname,
        owner: expectedOwner,
        secdef: true,
        config: ['search_path=pg_catalog, public, pg_temp'],
        publicExecute: false,
        runtimeExecute: true,
      });
    }
  });

  it('app_current_user() is not SECURITY DEFINER and not executable by PUBLIC', async () => {
    const { rows } = await pool.query(`
      SELECT p.prosecdef, pg_get_userbyid(p.proowner) AS owner,
        EXISTS (
          SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
          WHERE a.grantee = 0
        ) AS public_execute
      FROM pg_proc p WHERE p.oid = 'public.app_current_user()'::regprocedure`);
    expect(rows[0]).toEqual({ prosecdef: false, owner: 'app_owner', public_execute: false });
  });

  it('app_runtime cannot create objects in public, in pgboss, or temporary objects', async () => {
    const { rows } = await pool.query(`
      SELECT has_schema_privilege('public', 'CREATE') AS public_create,
             has_schema_privilege('pgboss', 'CREATE') AS pgboss_create,
             has_database_privilege(current_database(), 'TEMPORARY') AS temp`);
    expect(rows[0]).toEqual({ public_create: false, pgboss_create: false, temp: false });
  });

  it('V4: table and column grants are exactly as designed', async () => {
    // has_*_privilege reads the real ACLs; information_schema hides grants to roles the
    // current user is not a member of.
    const { rows } = await pool.query<{
      role: string;
      tbl: string;
      cols: string[];
      table_privs: string[];
    }>(`
      SELECT r.role, t.tbl,
        ARRAY(
          SELECT a.attname::text FROM pg_attribute a
          WHERE a.attrelid = format('public.%I', t.tbl)::regclass
            AND a.attnum > 0 AND NOT a.attisdropped
            AND has_column_privilege(r.role, format('public.%I', t.tbl), a.attname, 'SELECT')
          ORDER BY 1
        ) AS cols,
        ARRAY(
          SELECT p FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE',
                                     'REFERENCES', 'TRIGGER']) AS p
          WHERE has_table_privilege(r.role, format('public.%I', t.tbl), p)
        ) AS table_privs
      FROM unnest(ARRAY['app_runtime', 'app_auth', 'app_maint']) AS r(role)
      CROSS JOIN unnest(ARRAY['users', 'sessions', 'document_versions', 'documents', 'chunks',
                              'chunk_blocks', 'messages', 'citations', 'conversations',
                              'embedding_rate_limits', 'embedding_rate_usage']) AS t(tbl)`);
    const g = Object.fromEntries(
      rows.map((r) => [`${r.role}.${r.tbl}`, { cols: r.cols, table: r.table_privs }]),
    );
    const DML = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'];
    const none = { cols: [], table: [] };

    expect(g['app_runtime.users']).toEqual({ cols: ['created_at', 'email', 'id'], table: [] });
    expect(g['app_runtime.sessions']).toEqual(none);
    expect(g['app_runtime.document_versions']?.table).toEqual(DML);

    expect(g['app_auth.users']?.table).toEqual(DML);
    expect(g['app_auth.sessions']?.table).toEqual(DML);
    expect(g['app_auth.document_versions']).toEqual(none);

    expect(g['app_maint.users']).toEqual(none);
    expect(g['app_maint.sessions']).toEqual(none);
    // M6: reconciliation reads which versions hold chunks and which version is current; ids only.
    expect(g['app_maint.document_versions']).toEqual({
      cols: ['document_id', 'id', 'status', 'storage_key', 'updated_at', 'user_id'],
      table: [],
    });
    expect(g['app_maint.documents']).toEqual({ cols: ['current_version_id', 'id'], table: [] });
    expect(g['app_maint.chunks']).toEqual({ cols: ['user_id', 'version_id'], table: [] });
    // No content-bearing column anywhere: no titles, chunk text, blocks, messages or citations.
    for (const t of ['chunk_blocks', 'messages', 'citations', 'conversations']) {
      expect(g[`app_maint.${t}`]).toEqual(none);
    }
    // 0009: the embedding rate limiter's tables belong to app_maint's functions alone; the
    // runtime reaches them only through maint_embedding_rate_*.
    for (const t of ['embedding_rate_limits', 'embedding_rate_usage']) {
      expect(g[`app_runtime.${t}`]).toEqual(none);
      expect(g[`app_auth.${t}`]).toEqual(none);
      expect(g[`app_maint.${t}`]?.table).toEqual(DML);
    }
  });

  it('V12: pgvector >= 0.8 with hnsw.iterative_scan available to the runtime role', async () => {
    const { rows } = await pool.query<{ extversion: string }>(
      "SELECT extversion FROM pg_extension WHERE extname = 'vector'",
    );
    const [major = 0, minor = 0] = (rows[0]?.extversion ?? '0.0').split('.').map(Number);
    expect(major > 0 || minor >= 8).toBe(true);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL hnsw.iterative_scan = relaxed_order');
      const r = await client.query('SHOW hnsw.iterative_scan');
      expect(r.rows[0]).toEqual({ 'hnsw.iterative_scan': 'relaxed_order' });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('V6: PostgreSQL major version is 17 (pg-boss 12 needs >= 13)', async () => {
    const { rows } = await pool.query<{ v: number }>(
      "SELECT current_setting('server_version_num')::int AS v",
    );
    expect(Math.floor((rows[0]?.v ?? 0) / 10000)).toBe(17);
  });
});
