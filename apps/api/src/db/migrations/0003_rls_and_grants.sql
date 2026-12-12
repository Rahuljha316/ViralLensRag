-- 0003: user context, row-level security and table privileges (PLAN.md §6).

-- Transaction-local user context. Missing or empty setting gives NULL, which matches no rows.
CREATE FUNCTION public.app_current_user() RETURNS uuid
LANGUAGE sql STABLE PARALLEL SAFE
AS $$ SELECT pg_catalog.nullif(pg_catalog.current_setting('app.user_id', true), '')::uuid $$;

REVOKE EXECUTE ON FUNCTION public.app_current_user() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_current_user() TO app_runtime;

-- ---------------------------------------------------------------------------------------------
-- RLS: ENABLE and FORCE on every table in public (D4)
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  t record;
BEGIN
  FOR t IN
    SELECT c.relname
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t.relname);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t.relname);
  END LOOP;
END
$$;

-- Nothing is granted to PUBLIC on any table.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- users: auth functions see all rows; runtime sees only its own id/email/created_at
-- ---------------------------------------------------------------------------------------------
GRANT SELECT, INSERT, UPDATE, DELETE ON public.users TO app_auth;
GRANT SELECT (id, email, created_at) ON public.users TO app_runtime;

CREATE POLICY users_auth_all ON public.users
  FOR ALL TO app_auth USING (true) WITH CHECK (true);
CREATE POLICY users_runtime_self ON public.users
  FOR SELECT TO app_runtime USING (id = public.app_current_user());

-- ---------------------------------------------------------------------------------------------
-- sessions: auth functions only. No grant and no policy for app_runtime.
-- ---------------------------------------------------------------------------------------------
GRANT SELECT, INSERT, UPDATE, DELETE ON public.sessions TO app_auth;

CREATE POLICY sessions_auth_all ON public.sessions
  FOR ALL TO app_auth USING (true) WITH CHECK (true);

-- ---------------------------------------------------------------------------------------------
-- user-owned tables: runtime can touch only rows of the user in the transaction context
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'documents', 'document_versions', 'chunks', 'chunk_blocks',
    'conversations', 'messages', 'citations'
  ]
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO app_runtime', t);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR ALL TO app_runtime '
      'USING (user_id = public.app_current_user()) '
      'WITH CHECK (user_id = public.app_current_user())',
      t || '_user_isolation', t
    );
  END LOOP;
END
$$;

-- ---------------------------------------------------------------------------------------------
-- document_versions: maintenance functions read a fixed set of columns across all users
-- ---------------------------------------------------------------------------------------------
GRANT SELECT (id, user_id, status, updated_at, storage_key) ON public.document_versions TO app_maint;

CREATE POLICY document_versions_maint_read ON public.document_versions
  FOR SELECT TO app_maint USING (true);
