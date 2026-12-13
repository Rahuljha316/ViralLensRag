import type { Pool, PoolClient } from 'pg';

export interface RoleCheckResult {
  ok: boolean;
  role: string;
  problems: string[];
}

interface RoleRow {
  role: string;
  rolsuper: boolean;
  rolbypassrls: boolean;
  rolcreaterole: boolean;
  rolcreatedb: boolean;
  rolreplication: boolean;
  member_of: string[];
  owned_relations: string[];
  owned_functions: string[];
  owned_schemas: string[];
  owns_database: boolean;
  can_create_in_public: boolean;
  can_create_temp: boolean;
  tables_without_forced_rls: string[];
}

const ROLE_CHECK_SQL = `
  WITH me AS (SELECT * FROM pg_catalog.pg_roles WHERE rolname = current_user)
  SELECT
    me.rolname AS role,
    me.rolsuper, me.rolbypassrls, me.rolcreaterole, me.rolcreatedb, me.rolreplication,
    ARRAY(
      SELECT r.rolname::text FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.roleid
      WHERE m.member = me.oid ORDER BY 1
    ) AS member_of,
    ARRAY(
      SELECT n.nspname || '.' || c.relname FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relowner = me.oid AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f') ORDER BY 1
    ) AS owned_relations,
    ARRAY(
      SELECT n.nspname || '.' || p.proname FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      WHERE p.proowner = me.oid ORDER BY 1
    ) AS owned_functions,
    ARRAY(
      SELECT nspname::text FROM pg_catalog.pg_namespace WHERE nspowner = me.oid ORDER BY 1
    ) AS owned_schemas,
    EXISTS (
      SELECT 1 FROM pg_catalog.pg_database
      WHERE datname = current_database() AND datdba = me.oid
    ) AS owns_database,
    pg_catalog.has_schema_privilege('public', 'CREATE') AS can_create_in_public,
    pg_catalog.has_database_privilege(current_database(), 'TEMPORARY') AS can_create_temp,
    ARRAY(
      SELECT c.relname::text FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
        AND NOT (c.relrowsecurity AND c.relforcerowsecurity)
      ORDER BY 1
    ) AS tables_without_forced_rls
  FROM me
`;

/**
 * Checks that the connected role is safe to run the API or worker as (PLAN.md §6):
 * not superuser, cannot bypass RLS or create roles/databases, is a member of no role (so it
 * cannot SET ROLE into a privileged one), owns nothing, cannot create objects in public or temp
 * objects, and every table in public has RLS enabled and forced.
 */
export async function roleCheck(db: Pool | PoolClient): Promise<RoleCheckResult> {
  const { rows } = await db.query<RoleRow>(ROLE_CHECK_SQL);
  const r = rows[0];
  if (!r) return { ok: false, role: '(unknown)', problems: ['current role not found'] };

  const problems: string[] = [];
  if (r.rolsuper) problems.push('role is a superuser');
  if (r.rolbypassrls) problems.push('role can bypass row-level security');
  if (r.rolcreaterole) problems.push('role can create roles');
  if (r.rolcreatedb) problems.push('role can create databases');
  if (r.rolreplication) problems.push('role has replication rights');
  if (r.member_of.length) problems.push(`role is a member of: ${r.member_of.join(', ')}`);
  if (r.owns_database) problems.push('role owns the database');
  if (r.owned_schemas.length) problems.push(`role owns schemas: ${r.owned_schemas.join(', ')}`);
  if (r.owned_relations.length) {
    problems.push(`role owns relations: ${r.owned_relations.join(', ')}`);
  }
  if (r.owned_functions.length) {
    problems.push(`role owns functions: ${r.owned_functions.join(', ')}`);
  }
  if (r.can_create_in_public) problems.push('role can create objects in schema public');
  if (r.can_create_temp) problems.push('role can create temporary objects');
  if (r.tables_without_forced_rls.length) {
    problems.push(
      `tables without RLS enabled and forced: ${r.tables_without_forced_rls.join(', ')}`,
    );
  }
  return { ok: problems.length === 0, role: r.role, problems };
}

/** The runtime role failed the startup check. The message names roles and catalog objects only. */
export class UnsafeRuntimeRoleError extends Error {
  override readonly name = 'UnsafeRuntimeRoleError';
}

/** Startup guard for the API and worker: throws if the runtime role is not safe. */
export async function assertRuntimeRoleSafe(db: Pool | PoolClient): Promise<void> {
  const result = await roleCheck(db);
  if (!result.ok) {
    throw new UnsafeRuntimeRoleError(
      `Refusing to start: database role "${result.role}" is not safe for runtime use:\n` +
        result.problems.map((p) => `  - ${p}`).join('\n'),
    );
  }
}
