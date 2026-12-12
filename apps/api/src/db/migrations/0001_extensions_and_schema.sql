-- 0001: extensions, schema privileges, role sanity checks.
-- Runs as app_owner (database owner). Roles are created by docker/db/init/01-bootstrap.sh
-- because creating roles needs CREATEROLE, which app_owner deliberately does not have.

DO $$
DECLARE
  missing text;
BEGIN
  SELECT string_agg(r, ', ') INTO missing
  FROM unnest(ARRAY['app_owner', 'app_runtime', 'app_auth', 'app_maint']) AS r
  WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = r);
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'required roles are missing: % (run the database bootstrap script)', missing;
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
    WHERE rolname IN ('app_auth', 'app_maint') AND rolcanlogin
  ) THEN
    RAISE EXCEPTION 'app_auth and app_maint must be NOLOGIN';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
    WHERE rolname IN ('app_owner', 'app_runtime', 'app_auth', 'app_maint')
      AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'application roles must be NOSUPERUSER and NOBYPASSRLS';
  END IF;
END
$$;

CREATE EXTENSION IF NOT EXISTS citext   WITH SCHEMA public;
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;
-- vector is not a trusted extension, so the bootstrap script creates it as superuser.
-- This statement is then a no-op; on a database without it, it fails with a clear error.
CREATE EXTENSION IF NOT EXISTS vector   WITH SCHEMA public;

-- Nobody but the owner creates objects in public; the three application roles may only use it.
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO app_runtime, app_auth, app_maint;

-- No temporary objects for anyone but the owner: closes the pg_temp search_path trick entirely.
DO $$
BEGIN
  EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', current_database());
END
$$;

-- Functions created by app_owner are not executable by PUBLIC unless granted explicitly.
ALTER DEFAULT PRIVILEGES FOR ROLE app_owner REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
