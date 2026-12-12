-- 0005: maintenance functions (PLAN.md §6). Owned by NOLOGIN app_maint, same hardening as auth_*.
-- app_maint can read only (id, user_id, status, updated_at, storage_key) of document_versions.

-- Versions stuck in queued/processing. Returns ids only; the caller re-enqueues inside withUser.
CREATE FUNCTION public.maint_stale_versions(p_older_than interval)
RETURNS TABLE (user_id uuid, version_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT v.user_id, v.id
  FROM public.document_versions v
  WHERE v.status IN ('queued', 'processing')
    AND v.updated_at < pg_catalog.now() - p_older_than
  ORDER BY v.updated_at
$$;

-- The subset of the given keys that some version still references. Keys only, no user data.
CREATE FUNCTION public.maint_referenced_storage_keys(p_keys text[])
RETURNS SETOF text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT DISTINCT v.storage_key
  FROM public.document_versions v
  WHERE v.storage_key = ANY (p_keys)
$$;


REVOKE EXECUTE ON FUNCTION
  public.maint_stale_versions(interval),
  public.maint_referenced_storage_keys(text[])
FROM PUBLIC;

GRANT EXECUTE ON FUNCTION
  public.maint_stale_versions(interval),
  public.maint_referenced_storage_keys(text[])
TO app_runtime;

-- Transfer ownership last: once app_auth/app_maint own the functions, app_owner (SET but no
-- INHERIT on those roles) can no longer change their privileges. ALTER OWNER carries the ACL over.
GRANT CREATE ON SCHEMA public TO app_maint;
ALTER FUNCTION public.maint_stale_versions(interval)         OWNER TO app_maint;
ALTER FUNCTION public.maint_referenced_storage_keys(text[])  OWNER TO app_maint;
REVOKE CREATE ON SCHEMA public FROM app_maint;
