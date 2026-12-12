-- 0004: authentication functions (PLAN.md §6, D5).
-- SECURITY DEFINER, owned by the NOLOGIN role app_auth, pinned search_path with pg_temp last,
-- schema-qualified bodies, EXECUTE revoked from PUBLIC and granted to app_runtime only.
-- The runtime role never touches sessions or users.password_hash directly.

CREATE FUNCTION public.auth_create_user(p_email citext, p_password_hash text)
RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_id uuid;
BEGIN
  IF p_email IS NULL OR p_password_hash IS NULL OR pg_catalog.length(p_password_hash) = 0 THEN
    RAISE EXCEPTION 'email and password hash are required' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- A duplicate email raises unique_violation (23505), which the API maps to a generic error.
  INSERT INTO public.users (email, password_hash)
  VALUES (p_email, p_password_hash)
  RETURNING id INTO v_id;
  RETURN v_id;
END
$$;

-- Exact citext equality only: no LIKE, so % and _ in the input are ordinary characters.
CREATE FUNCTION public.auth_get_credentials(p_email citext)
RETURNS TABLE (user_id uuid, password_hash text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT u.id, u.password_hash
  FROM public.users u
  WHERE u.email OPERATOR(public.=) p_email
$$;

CREATE FUNCTION public.auth_create_session(p_token_hash bytea, p_user_id uuid, p_expires_at timestamptz)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF p_expires_at IS NULL OR p_expires_at <= pg_catalog.now() THEN
    RAISE EXCEPTION 'session expiry must be in the future' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  INSERT INTO public.sessions (token_hash, user_id, expires_at)
  VALUES (p_token_hash, p_user_id, p_expires_at);
END
$$;

-- Returns the session's user id, or NULL when the session is unknown or expired.
-- A valid session slides forward to now() + p_ttl (never shortened). Expired sessions are deleted.
CREATE FUNCTION public.auth_resolve_session(p_token_hash bytea, p_ttl interval)
RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_user_id uuid;
BEGIN
  IF p_ttl IS NULL OR p_ttl < interval '1 minute' OR p_ttl > interval '30 days' THEN
    RAISE EXCEPTION 'session ttl must be between 1 minute and 30 days'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  UPDATE public.sessions s
  SET expires_at = GREATEST(s.expires_at, pg_catalog.now() + p_ttl)
  WHERE s.token_hash = p_token_hash
    AND s.expires_at > pg_catalog.now()
  RETURNING s.user_id INTO v_user_id;

  IF v_user_id IS NULL THEN
    DELETE FROM public.sessions s
    WHERE s.token_hash = p_token_hash AND s.expires_at <= pg_catalog.now();
  END IF;

  RETURN v_user_id;
END
$$;

CREATE FUNCTION public.auth_delete_session(p_token_hash bytea)
RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  DELETE FROM public.sessions WHERE token_hash = p_token_hash
$$;

CREATE FUNCTION public.auth_purge_expired_sessions()
RETURNS integer
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  WITH d AS (
    DELETE FROM public.sessions WHERE expires_at <= pg_catalog.now() RETURNING 1
  )
  SELECT pg_catalog.count(*)::integer FROM d
$$;

-- ---------------------------------------------------------------------------------------------
-- Privileges. ALTER ... OWNER TO (at the end) needs the new owner to have CREATE on the schema;
-- grant it only for the duration of the ownership transfer.
-- ---------------------------------------------------------------------------------------------

REVOKE EXECUTE ON FUNCTION
  public.auth_create_user(citext, text),
  public.auth_get_credentials(citext),
  public.auth_create_session(bytea, uuid, timestamptz),
  public.auth_resolve_session(bytea, interval),
  public.auth_delete_session(bytea),
  public.auth_purge_expired_sessions()
FROM PUBLIC;

GRANT EXECUTE ON FUNCTION
  public.auth_create_user(citext, text),
  public.auth_get_credentials(citext),
  public.auth_create_session(bytea, uuid, timestamptz),
  public.auth_resolve_session(bytea, interval),
  public.auth_delete_session(bytea),
  public.auth_purge_expired_sessions()
TO app_runtime;

-- Transfer ownership last: once app_auth/app_maint own the functions, app_owner (SET but no
-- INHERIT on those roles) can no longer change their privileges. ALTER OWNER carries the ACL over.
GRANT CREATE ON SCHEMA public TO app_auth;

ALTER FUNCTION public.auth_create_user(citext, text)                         OWNER TO app_auth;
ALTER FUNCTION public.auth_get_credentials(citext)                           OWNER TO app_auth;
ALTER FUNCTION public.auth_create_session(bytea, uuid, timestamptz)          OWNER TO app_auth;
ALTER FUNCTION public.auth_resolve_session(bytea, interval)                  OWNER TO app_auth;
ALTER FUNCTION public.auth_delete_session(bytea)                             OWNER TO app_auth;
ALTER FUNCTION public.auth_purge_expired_sessions()                          OWNER TO app_auth;

REVOKE CREATE ON SCHEMA public FROM app_auth;
