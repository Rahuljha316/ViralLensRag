-- 0009: a rate limiter for the embedding provider, shared by the API (query embeddings) and the
-- worker (document embeddings), which use the same Voyage key. Voyage usage tier 0 allows
-- 3 requests and 10,000 tokens per minute across every caller of a key, so each process counting
-- on its own would overrun the limit.
--
-- The state lives here, and the database clock is the only clock, so every process sees one
-- sliding window. Rows hold a provider name, timestamps and token counts: no user data, no text.
-- app_runtime has no privilege on either table; it reserves, settles and blocks through the
-- maint_embedding_rate_* functions below, owned by NOLOGIN app_maint (same hardening as 0005).

CREATE TABLE public.embedding_rate_limits (
  provider      text        PRIMARY KEY CHECK (provider ~ '^[a-z0-9_-]{1,40}$'),
  -- Set after an HTTP 429: nobody sends before this time (Retry-After or backoff).
  blocked_until timestamptz NOT NULL DEFAULT '-infinity'
);

CREATE TABLE public.embedding_rate_usage (
  id       bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  provider text        NOT NULL REFERENCES public.embedding_rate_limits (provider) ON DELETE CASCADE,
  used_at  timestamptz NOT NULL,
  -- Estimated at reservation; replaced by the provider's reported usage once the reply arrives.
  tokens   integer     NOT NULL CHECK (tokens >= 0)
);
CREATE INDEX embedding_rate_usage_provider_used_at_idx
  ON public.embedding_rate_usage (provider, used_at);

ALTER TABLE public.embedding_rate_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.embedding_rate_limits FORCE ROW LEVEL SECURITY;
ALTER TABLE public.embedding_rate_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.embedding_rate_usage FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.embedding_rate_limits, public.embedding_rate_usage FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE
  ON public.embedding_rate_limits, public.embedding_rate_usage TO app_maint;

CREATE POLICY embedding_rate_limits_maint_all ON public.embedding_rate_limits
  FOR ALL TO app_maint USING (true) WITH CHECK (true);
CREATE POLICY embedding_rate_usage_maint_all ON public.embedding_rate_usage
  FOR ALL TO app_maint USING (true) WITH CHECK (true);

-- ---------------------------------------------------------------------------------------------
-- maint_embedding_rate_reserve: reserves one request of p_tokens if the last p_window_ms holds
-- fewer than p_rpm requests and at most p_tpm - p_tokens tokens, and the provider is not blocked.
-- Returns (reservation_id, 0) when granted, else (NULL, milliseconds until it could be granted).
-- The provider row is locked for the duration, so concurrent callers are serialised.
-- A request larger than p_tpm on its own is granted once the window is empty, so it cannot wait
-- forever (batching keeps requests far below that).
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION public.maint_embedding_rate_reserve(
  p_provider text, p_rpm integer, p_tpm integer, p_tokens integer, p_window_ms integer)
RETURNS TABLE (reservation_id bigint, wait_ms integer)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_now      timestamptz := pg_catalog.clock_timestamp();
  v_window   interval;
  v_blocked  timestamptz;
  v_count    integer;
  v_tokens   bigint;
  v_freed_n  integer := 0;
  v_freed_t  bigint := 0;
  v_until    timestamptz;
  v_id       bigint;
  r          record;
BEGIN
  IF p_rpm IS NULL OR p_rpm < 1 OR p_tpm IS NULL OR p_tpm < 1 OR p_tokens IS NULL
     OR p_tokens < 0 OR p_window_ms IS NULL OR p_window_ms < 1 THEN
    RAISE EXCEPTION 'invalid rate limit arguments' USING ERRCODE = '22023';
  END IF;
  v_window := pg_catalog.make_interval(secs => p_window_ms / 1000.0);

  INSERT INTO public.embedding_rate_limits (provider) VALUES (p_provider)
    ON CONFLICT (provider) DO NOTHING;
  SELECT l.blocked_until INTO v_blocked
    FROM public.embedding_rate_limits l WHERE l.provider = p_provider FOR UPDATE;

  DELETE FROM public.embedding_rate_usage u
   WHERE u.provider = p_provider AND u.used_at <= v_now - v_window;

  IF v_blocked > v_now THEN
    RETURN QUERY SELECT NULL::bigint,
      GREATEST(1, CEIL(EXTRACT(EPOCH FROM v_blocked - v_now) * 1000))::integer;
    RETURN;
  END IF;

  SELECT count(*)::integer, COALESCE(sum(u.tokens), 0)
    INTO v_count, v_tokens
    FROM public.embedding_rate_usage u WHERE u.provider = p_provider;

  IF v_count < p_rpm AND (v_tokens + p_tokens <= p_tpm OR v_count = 0) THEN
    INSERT INTO public.embedding_rate_usage (provider, used_at, tokens)
      VALUES (p_provider, v_now, p_tokens)
      RETURNING id INTO v_id;
    RETURN QUERY SELECT v_id, 0;
    RETURN;
  END IF;

  -- Not yet: the earliest time at which enough of the window has expired. The loop always
  -- finishes, because once every reservation has expired the window is empty.
  FOR r IN
    SELECT u.used_at, u.tokens FROM public.embedding_rate_usage u
     WHERE u.provider = p_provider ORDER BY u.used_at, u.id
  LOOP
    v_freed_n := v_freed_n + 1;
    v_freed_t := v_freed_t + r.tokens;
    IF v_count - v_freed_n < p_rpm
       AND (v_tokens - v_freed_t + p_tokens <= p_tpm OR v_count = v_freed_n) THEN
      v_until := r.used_at + v_window;
      EXIT;
    END IF;
  END LOOP;
  RETURN QUERY SELECT NULL::bigint,
    GREATEST(1, CEIL(EXTRACT(EPOCH FROM v_until - v_now) * 1000))::integer;
END
$$;

-- Replaces a reservation's estimated tokens with the provider's reported usage.
CREATE FUNCTION public.maint_embedding_rate_settle(p_reservation_id bigint, p_tokens integer)
RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  UPDATE public.embedding_rate_usage SET tokens = GREATEST(p_tokens, 0)
   WHERE id = p_reservation_id
$$;

-- After an HTTP 429: no reservation is granted for p_ms (capped at one hour). Never shortens an
-- existing block.
CREATE FUNCTION public.maint_embedding_rate_block(p_provider text, p_ms integer)
RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  INSERT INTO public.embedding_rate_limits AS l (provider, blocked_until)
  VALUES (p_provider,
          pg_catalog.clock_timestamp()
            + pg_catalog.make_interval(secs => LEAST(GREATEST(p_ms, 0), 3600000) / 1000.0))
  ON CONFLICT (provider) DO UPDATE
    SET blocked_until = GREATEST(l.blocked_until, EXCLUDED.blocked_until)
$$;

REVOKE EXECUTE ON FUNCTION
  public.maint_embedding_rate_reserve(text, integer, integer, integer, integer),
  public.maint_embedding_rate_settle(bigint, integer),
  public.maint_embedding_rate_block(text, integer)
FROM PUBLIC;

GRANT EXECUTE ON FUNCTION
  public.maint_embedding_rate_reserve(text, integer, integer, integer, integer),
  public.maint_embedding_rate_settle(bigint, integer),
  public.maint_embedding_rate_block(text, integer)
TO app_runtime;

GRANT CREATE ON SCHEMA public TO app_maint;
ALTER FUNCTION public.maint_embedding_rate_reserve(text, integer, integer, integer, integer)
  OWNER TO app_maint;
ALTER FUNCTION public.maint_embedding_rate_settle(bigint, integer) OWNER TO app_maint;
ALTER FUNCTION public.maint_embedding_rate_block(text, integer) OWNER TO app_maint;
REVOKE CREATE ON SCHEMA public FROM app_maint;
